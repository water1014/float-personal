/**
 * Convert image prompts into NovelAI-friendly English tags.
 * English-only prompts pass through. CJK prompts try the character API first,
 * then the auxiliary translation API and global default as fallbacks.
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
    .replace(/^\s*[-*•]+\s*/, "")
    .replace(/[\r\n]+/g, ", ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/(?:,\s*){2,}/g, ", ")
    .replace(/^\s*[,;]+|[,;]+\s*$/g, "")
    .trim();
}

function buildTranslationInstruction(source: string, strictRetry: boolean): string {
  return [
    strictRetry
      ? "CRITICAL: Your previous output was invalid. Translate every Chinese, Japanese, or Korean character and return a complete English-only prompt."
      : "Translate the following image prompt into a NovelAI-compatible English prompt.",
    "Return ONLY English visual tags and short phrases separated by commas. No explanations, headings, markdown, quotes, or surrounding text.",
    "Translate all Chinese, Japanese, and Korean words, labels, and phrases. Preserve existing English tags and technical tokens where possible.",
    "Preserve every concrete detail: subjects, objects, location, lighting, direction, atmosphere, colors, spatial relationships, camera angle, framing, and subject placement.",
    "Do not invent characters, faces, people, actions, props, styles, or camera angles that are not stated.",
    "For an environment-only prompt, keep an environment-focused composition. Do not turn it into a portrait, close-up, or character illustration.",
    "The final output MUST contain zero Chinese, Japanese, or Korean characters. If a term has no direct translation, describe its meaning in English rather than copying the original characters.",
    "",
    "Example: 窗帘缝里漏进来的一道白光落在灰暗的房间里",
    "Example output: dimly lit room interior, a narrow beam of white sunlight filtering through a gap in the curtains, sunlight falling across the dark room, visible light rays, strong light and shadow contrast, quiet atmosphere, environment-focused composition, wide interior shot, no people",
    "",
    "Source prompt:",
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
            { role: "user", content: buildTranslationInstruction(source, retry > 0) },
          ], {
            temperature: 0,
            // OpenCode Go DeepSeek models default to spending the output budget on reasoning.
            // Translation is a formatting task, so explicitly request no reasoning there.
            reasoningEffort: apiConfig.provider === "OpenCode Go" ? "none" : undefined,
            max_tokens: retry === 0 ? 1800 : 3600,
            signal: controller.signal,
            // Reasoning models may put Chinese internal reasoning in reasoning_content
            // while leaving the user-facing translation in message.content empty.
            // Never mistake that internal reasoning for the translated prompt.
            allowReasoningFallback: false,
            label: `NovelAI 提示词英文化（${apiConfig.provider} / ${apiConfig.defaultModel}，备用线路 ${apiConfigs.indexOf(apiConfig) + 1}，第 ${retry + 1} 次）`,
          });
          const translated = cleanTranslatedPrompt(result.content || "");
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
