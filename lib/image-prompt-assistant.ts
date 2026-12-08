import type { ApiConfig } from "./settings-types";
import { simpleLLMCall } from "./api-helpers";
import {
  loadApiConfigs,
  loadBindingConfig,
  resolveBinding,
  resolveAuxiliaryApiConfig,
} from "./settings-storage";

function resolvePromptAssistantApi(characterId?: string): ApiConfig | null {
  if (characterId) {
    const binding = resolveBinding(loadBindingConfig(), characterId);
    if (binding.apiConfigId) {
      const bound = loadApiConfigs().find(config => config.id === binding.apiConfigId);
      if (bound?.apiKey && bound.defaultModel) return bound;
    }
  }
  return resolveAuxiliaryApiConfig("reasoningTranslateApiConfigId");
}

export async function rewriteImagePromptWithAI(
  prompt: string,
  options: { characterId?: string; instruction?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const source = prompt.trim();
  if (!source) throw new Error("请先填写原始提示词。");
  const apiConfig = resolvePromptAssistantApi(options.characterId);
  if (!apiConfig) {
    throw new Error("没有可用的 AI 文本 API。请配置角色绑定 API，或在「辅助 API」中设置思维链翻译 API / 全局默认 API。");
  }

  const instruction = [
    "You are an expert visual prompt editor for AI image generation.",
    "Rewrite and improve the user's existing image prompt. Do not generate an image.",
    "Preserve the original subject, scene, objects, actions, visual details, relationships, and intended composition. Do not invent people, faces, props, actions, camera angles, or styles that the user did not request.",
    "Improve clarity, specificity, visual hierarchy, lighting, spatial relationships, and composition only when supported by the source or the user's requested changes.",
    "Keep the language of the source prompt. If the source is English tag-style text, return concise comma-separated English tags suitable for the existing image model. If the source is Chinese prose, return polished Chinese prompt text.",
    "Preserve model-specific tag syntax, tag order, emphasis markers, and numeric weights such as (tag:1.2). Do not flatten or alter weighting.",
    "Do not add explanations, headings, quotes, markdown, negative prompts, or commentary. Return only the rewritten positive prompt.",
    "",
    "User's requested changes:",
    options.instruction?.trim() || "Improve clarity and visual quality while faithfully preserving the original intent.",
    "",
    "Original prompt:",
    source,
  ].join("\n");

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 60_000);
  let result: Awaited<ReturnType<typeof simpleLLMCall>> | null = null;
  try {
    for (let retry = 0; retry < 2; retry += 1) {
      if (controller.signal.aborted) break;
      result = await simpleLLMCall(apiConfig, [{
        role: "user",
        content: retry === 0
          ? instruction
          : `${instruction}\n\nRetry: return the complete rewritten prompt now. Do not spend the response on analysis or explanation.`,
      }], {
        temperature: 0.2,
        max_tokens: retry === 0 ? 2400 : 3600,
        reasoningEffort: apiConfig.provider === "OpenCode Go" ? "none" : undefined,
        // A prompt rewrite must use the final answer, never hidden reasoning text.
        allowReasoningFallback: false,
        signal: controller.signal,
        label: `AI 图片提示词优化（第 ${retry + 1} 次）`,
      });
      if (result.content?.trim()) break;
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
  }
  if (controller.signal.aborted && !options.signal?.aborted) {
    throw new Error("AI 提示词优化超时（60 秒），请检查文本 API 后重试。");
  }
  const rewritten = (result?.content || "")
    .replace(/^\s*```[^\n]*\n?/, "")
    .replace(/\n?```\s*$/, "")
    .replace(/^\s*(?:优化后提示词|提示词|rewritten prompt|improved prompt)\s*[:：]\s*/i, "")
    .trim();
  if (!rewritten) throw new Error(result?.error || "AI 没有返回有效提示词，请重试。");
  return rewritten;
}
