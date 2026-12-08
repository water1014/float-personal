/**
 * Convert Chinese image descriptions into NovelAI-friendly English tags.
 * Uses the user's existing character-bound API, then the configured auxiliary
 * reasoning-translation API / global default. English prompts pass through.
 */
import type { ApiConfig } from "./settings-types";
import { simpleLLMCall } from "./api-helpers";
import {
  loadApiConfigs,
  loadBindingConfig,
  resolveBinding,
  resolveAuxiliaryApiConfig,
} from "./settings-storage";

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const cache = new Map<string, string>();
const CACHE_LIMIT = 100;

function resolvePromptTranslationApi(characterId?: string): ApiConfig | null {
  if (characterId) {
    const binding = resolveBinding(loadBindingConfig(), characterId);
    if (binding.apiConfigId) {
      const bound = loadApiConfigs().find(config => config.id === binding.apiConfigId);
      if (bound?.apiKey && bound.defaultModel) return bound;
    }
  }
  return resolveAuxiliaryApiConfig("reasoningTranslateApiConfigId");
}

function cleanTranslatedPrompt(value: string): string {
  return value
    .replace(/^```(?:text|txt|plaintext)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .replace(/^\s*(?:english\s+prompt|prompt|positive\s+prompt)\s*:\s*/i, "")
    .replace(/[\r\n]+/g, ", ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/(?:,\s*){2,}/g, ", ")
    .replace(/^\s*[,;]+|[,;]+\s*$/g, "")
    .trim();
}

/**
 * NAI responds best to concise English tags / visual phrases. The translation
 * is deliberately scene-first and must not invent a person or portrait framing.
 */
export async function translateNovelAiPrompt(
  text: string,
  options: { characterId?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const source = text.trim();
  if (!source || !CJK_RE.test(source)) return source;

  const cacheKey = source;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const apiConfig = resolvePromptTranslationApi(options.characterId);
  if (!apiConfig) {
    throw new Error(
      "NAI 提示词包含中文，但没有可用的翻译 API。请在设置中配置角色绑定 API，或设置「辅助 API → 思维链翻译 API」（也可使用全局默认 API），再重新生图。",
    );
  }

  const instruction = [
    "Translate the Chinese image prompt into a NovelAI-compatible English prompt.",
    "Output only concise English visual tags and short phrases, separated by commas. Do not explain or add headings.",
    "Preserve every concrete detail from the source: objects, location, lighting, direction, atmosphere, colors, spatial relationships, camera angle, framing, and subject placement.",
    "Translate faithfully. Do not invent characters, faces, people, actions, props, styles, or camera angles that are not stated.",
    "Composition is critical: describe the environment and scene before minor details. If the source describes only a room, object, or environment and does not mention a person, keep it an environment-focused scene. Do not turn it into a person portrait, front-facing photo, close-up, or character illustration.",
    "Use natural English tags / phrases understood by NovelAI. Keep existing English tags unchanged where possible.",
    "Return English only. Never return Chinese, pinyin, markdown, quotation marks, or commentary.",
    "",
    "Example source: 窗帘缝里漏进来的一道白光落在灰暗的房间里",
    "Example output: dimly lit room interior, a narrow beam of white sunlight filtering through a gap in the curtains, sunlight falling across the dark room, visible light rays, strong light and shadow contrast, quiet atmosphere, environment-focused composition, wide interior shot, no people",
    "",
    "Source prompt:",
    source,
  ].join("\n");

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 60_000);
  let result: Awaited<ReturnType<typeof simpleLLMCall>>;
  try {
    result = await simpleLLMCall(apiConfig, [
      { role: "user", content: instruction },
    ], {
      temperature: 0.1,
      max_tokens: 1200,
      signal: controller.signal,
      label: "NovelAI 提示词英文化",
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
  }

  if (controller.signal.aborted && !options.signal?.aborted) {
    throw new Error("NAI 提示词英文化超时（60 秒），图片尚未发送给 NAI，请检查翻译 API 后重试。");
  }
  if (!result.content?.trim()) {
    throw new Error(result.error || "NAI 提示词翻译失败，请检查当前 API 后重试。");
  }

  const translated = cleanTranslatedPrompt(result.content);
  if (!translated || CJK_RE.test(translated)) {
    throw new Error("NAI 提示词翻译结果仍包含中文或为空，请重试，暂未发送原始中文提示词。");
  }

  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(cacheKey, translated);
  return translated;
}
