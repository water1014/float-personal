/**
 * Convert CJK image prompts into clear English for NovelAI.
 * English-only prompts pass through unchanged. CJK prompts try the character
 * API first, then the auxiliary translation API and global default as fallbacks.
 */
import type { ApiConfig } from "./settings-types";
import { simpleLLMCall } from "./api-helpers";
import {
  loadApiConfigs,
  loadBindingConfig,
  resolveBinding,
  resolveAuxiliaryApiConfig,
} from "./settings-storage";

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const cache = new Map<string, string>();
const CACHE_LIMIT = 100;

function resolvePromptTranslationApis(characterId?: string): ApiConfig[] {
  const all = loadApiConfigs();
  const candidates: ApiConfig[] = [];
  if (characterId) {
    const binding = resolveBinding(loadBindingConfig(), characterId);
    if (binding.apiConfigId) {
      const bound = all.find(config => config.id === binding.apiConfigId);
      if (bound) candidates.push(bound);
    }
  }
  const auxiliary = resolveAuxiliaryApiConfig("reasoningTranslateApiConfigId");
  if (auxiliary) candidates.push(auxiliary);
  const bindingConfig = loadBindingConfig();
  if (bindingConfig.globalDefaults.apiConfigId) {
    const global = all.find(config => config.id === bindingConfig.globalDefaults.apiConfigId);
    if (global) candidates.push(global);
  }
  const seen = new Set<string>();
  return candidates.filter(config => {
    if (!config.id || seen.has(config.id) || !config.apiKey?.trim() || !config.defaultModel?.trim()) return false;
    seen.add(config.id);
    return true;
  });
}

function cleanTranslatedPrompt(value: string): string {
  return value
    .replace(/^\s*```[^\n]*\n?/, "")
    .replace(/\n?```\s*$/, "")
    .replace(/^\s*(?:english\s+prompt|translated\s+prompt|prompt|positive\s+prompt|negative\s+prompt|translation)\s*[:：]\s*/i, "")
    .replace(/^\s*["']|["']\s*$/g, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line => line.replace(/[\t ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function buildTranslationInstruction(
  source: string,
  strictRetry: boolean,
  promptKind: "positive" | "negative",
): string {
  const common = [
    "Translate Chinese, Japanese, and Korean text into fluent, faithful English suitable for NovelAI image generation.",
    "Return only the translated prompt. Do not add explanations, headings, markdown, or quotation marks.",
    "Keep existing English words, phrases, and tags unchanged whenever possible; translate only the CJK portions.",
    "Do not force natural-language sentences into comma-separated tags, and do not turn an existing tag list into prose. Preserve the source format.",
    "Preserve the complete meaning, subject count, identity, actions, objects, environment, lighting, colors, camera angle, framing, and spatial relationships.",
    "Preserve tag order, commas, line breaks, weighting syntax such as (tag:1.2), braces, brackets, and other emphasis markers.",
    "Do not invent details, add quality tags, or silently remove meaningful content.",
    "The final output must contain zero Chinese, Japanese, or Korean characters.",
  ];
  const task = promptKind === "negative"
    ? [
        "Translate this NEGATIVE / undesired-content prompt into English.",
        "Keep every item negative: it must continue to describe something to exclude or avoid. Never turn exclusions into desired content.",
        "Preserve concise negative tags when the source uses tags; preserve sentence form when the source uses sentences.",
      ]
    : [
        "Translate this POSITIVE image prompt into English.",
        "Preserve the user's intended image exactly. Keep natural-language descriptions as clear English sentences and tag lists as tag lists.",
      ];
  return [
    strictRetry
      ? "Retry from the original source. Return the complete English translation only; do not omit any part or spend the response on analysis."
      : task[0],
    ...task.slice(1),
    ...common,
    "SOURCE:",
    source,
  ].join("\n");
}

export async function translateNovelAiPrompt(
  text: string,
  options: { characterId?: string; signal?: AbortSignal; promptKind?: "positive" | "negative" } = {},
): Promise<string> {
  const source = text.trim();
  if (!source || !CJK_RE.test(source)) return source;

  const kindLabel = options.promptKind === "negative" ? "负面提示词" : "正向提示词";
  const cacheKey = `${options.promptKind || "positive"}:${source}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const apiConfigs = resolvePromptTranslationApis(options.characterId);
  if (apiConfigs.length === 0) {
    throw new Error(`NAI ${kindLabel}包含中日韩文字，但没有可用的翻译 API。请检查角色绑定 API、辅助翻译 API 和全局默认 API 的密钥及模型配置。`);
  }

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 90_000);

  let lastError = "";
  let attempts = 0;
  try {
    for (const apiConfig of apiConfigs) {
      for (let retry = 0; retry < 2; retry++) {
        if (controller.signal.aborted) break;
        attempts += 1;
        try {
          const result = await simpleLLMCall(apiConfig, [
            { role: "user", content: buildTranslationInstruction(source, retry > 0, options.promptKind === "negative" ? "negative" : "positive") },
          ], {
            temperature: 0,
            // OpenCode Go DeepSeek models default to spending the output budget on reasoning.
            // Translation is a formatting task, so explicitly request no reasoning there.
            reasoningEffort: apiConfig.provider === "OpenCode Go" ? "none" : undefined,
            max_tokens: retry === 0 ? 2400 : 6000,
            signal: controller.signal,
            // Reasoning models may put Chinese internal reasoning in reasoning_content
            // while leaving the user-facing translation in message.content empty.
            // Never mistake that internal reasoning for the translated prompt.
            allowReasoningFallback: false,
            label: `NovelAI 提示词英文化（${apiConfig.provider} / ${apiConfig.defaultModel}，备用线路 ${apiConfigs.indexOf(apiConfig) + 1}，第 ${retry + 1} 次）`,
          });
          const translated = cleanTranslatedPrompt(result.content || "");
          if (result.wasTruncated) {
            lastError = "翻译输出被模型长度上限截断，已丢弃不完整结果";
            continue;
          }
          if (translated && !CJK_RE.test(translated)) {
            if (cache.size >= CACHE_LIMIT) {
              const oldest = cache.keys().next().value;
              if (oldest !== undefined) cache.delete(oldest);
            }
            cache.set(cacheKey, translated);
            return translated;
          }
          lastError = !translated
            ? (result.error || "AI 返回了空提示词")
            : "AI 返回内容仍含有中日韩文字";
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          if (controller.signal.aborted) break;
        }
      }
      if (controller.signal.aborted) break;
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
  }

  if (options.signal?.aborted) throw new Error("已取消 NAI 提示词翻译。");
  if (controller.signal.aborted) {
    throw new Error(`NAI ${kindLabel}英文化超时（90 秒），图片尚未发送给 NAI，请检查文本 API 后重试。`);
  }
  const routeSummary = apiConfigs.map(config => `${config.provider}/${config.defaultModel}`).join("、");
  throw new Error(`NAI ${kindLabel}英文化失败：已尝试 ${attempts} 次。已尝试线路：${routeSummary || "无可用线路"}。最后错误：${lastError || "翻译结果为空或仍含中日韩文字"}。原始提示词未发送给 NAI。`);
}
