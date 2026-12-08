import { NextRequest, NextResponse } from "next/server";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ProxyAgent, type Dispatcher } from "undici";
import JSZip from "jszip";
import {
  NOVELAI_DEFAULT_MODEL,
  getNovelAiResolution,
  isNovelAiNoiseSchedule,
  isNovelAiResolution,
  isNovelAiSampler,
  isValidNovelAiModel,
  normalizeNovelAiNoiseSchedule,
  normalizeNovelAiSampler,
  normalizeNovelAiScale,
  normalizeNovelAiSteps,
} from "@/lib/novelai-image-config";

export const runtime = "nodejs";
export const maxDuration = 120;

type ImageGenerationRequest = {
  provider?: "openai" | "novelai";
  apiKey?: string;
  baseUrl?: string;
  novelaiProtocol?: "native" | "openai-compatible";
  model?: string;
  prompt?: string;
  size?: string;
  quality?: string;
  referenceImageDataUrl?: string;
  // NovelAI 专属参数
  negativePrompt?: string;
  steps?: number;
  scale?: number;
  sampler?: string;
  noiseSchedule?: string;
  qualityToggle?: boolean;
  smea?: boolean;
  smeaDyn?: boolean;
};

type ExtractedImage =
  | { kind: "b64"; b64: string; mimeType?: string; revisedPrompt?: string }
  | { kind: "url"; url: string; revisedPrompt?: string };

function getProxyDispatcher(): Dispatcher | undefined {
  const proxyUrl = process.env.https_proxy || process.env.HTTPS_PROXY
    || process.env.http_proxy || process.env.HTTP_PROXY;
  return proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/images\/(?:generations|edits)$/i, "")
    .replace(/\/images$/i, "");
}

function isNonPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const parts = address.split(".").map(Number);
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 0 || b === 168))
      || (a === 198 && (b === 18 || b === 19))
      || a >= 224;
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized.startsWith("::ffff:")) {
      const mapped = normalized.slice(7);
      if (isIP(mapped) === 4) return isNonPublicAddress(mapped);
    }
    const firstHextet = Number.parseInt(normalized.split(":")[0] || "0", 16);
    return firstHextet < 0x2000 || firstHextet > 0x3fff;
  }
  return true;
}

async function assertPublicHttpsHost(hostname: string): Promise<void> {
  const bareHost = hostname.replace(/^\[|\]$/g, "");
  if (isIP(bareHost)) {
    if (isNonPublicAddress(bareHost)) throw new Error("不允许访问本机或内网地址");
    return;
  }
  const addresses = await lookup(bareHost, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((entry) => isNonPublicAddress(entry.address))) {
    throw new Error("代理域名必须解析到公开 IP 地址");
  }
}

function buildImageUrl(baseUrl: string, mode: "generations" | "edits"): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/images\/(?:generations|edits)$/i.test(trimmed)) {
    return trimmed.replace(/\/images\/(?:generations|edits)$/i, `/images/${mode}`);
  }
  if (/\/images$/i.test(trimmed)) return `${trimmed}/${mode}`;
  return `${normalizeBaseUrl(trimmed)}/images/${mode}`;
}

const MAX_REFERENCE_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_REQUEST_BYTES = 32 * 1024 * 1024;

async function readBoundedRequestBody(request: Request, maxBytes: number): Promise<string> {
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new RangeError("请求内容超过大小限制");
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new RangeError("请求内容超过大小限制");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

function dataUrlToBlob(dataUrl: string): { blob: Blob; mimeType: string } | null {
  if (dataUrl.length > 28 * 1024 * 1024) return null;
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) return null;
  const mimeType = match[1];
  const base64 = match[2];
  if (base64.length % 4 !== 0) return null;
  const buffer = Buffer.from(base64, "base64");
  if (!buffer.byteLength || buffer.byteLength > MAX_REFERENCE_IMAGE_BYTES) return null;
  return { blob: new Blob([buffer], { type: mimeType }), mimeType };
}
function cleanBase64(value: string): { b64: string; mimeType?: string } {
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(value.trim());
  if (match) return { mimeType: match[1], b64: match[2] };
  return { b64: value.trim() };
}

function extractFromObject(data: unknown): ExtractedImage | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  const revisedPrompt = typeof record.revised_prompt === "string" ? record.revised_prompt : undefined;

  for (const key of ["b64_json", "base64", "b64", "image", "result"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      if (/^https?:\/\//i.test(value.trim())) return { kind: "url", url: value.trim(), revisedPrompt };
      const cleaned = cleanBase64(value);
      return { kind: "b64", ...cleaned, revisedPrompt };
    }
  }

  for (const key of ["url", "image_url"]) {
    const value = record[key];
    if (typeof value === "string" && /^https?:\/\//i.test(value.trim())) {
      return { kind: "url", url: value.trim(), revisedPrompt };
    }
    if (value && typeof value === "object") {
      const nested = (value as Record<string, unknown>).url;
      if (typeof nested === "string" && /^https?:\/\//i.test(nested.trim())) {
        return { kind: "url", url: nested.trim(), revisedPrompt };
      }
    }
  }

  for (const key of ["data", "images", "output", "content"]) {
    const value = record[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) {
          if (/^https?:\/\//i.test(item.trim())) return { kind: "url", url: item.trim(), revisedPrompt };
          const cleaned = cleanBase64(item);
          return { kind: "b64", ...cleaned, revisedPrompt };
        }
        const nested = extractFromObject(item);
        if (nested) return { ...nested, revisedPrompt: nested.revisedPrompt || revisedPrompt };
      }
    }
  }

  return null;
}

async function externalFetch(url: string, init: RequestInit): Promise<Response> {
  const dispatcher = getProxyDispatcher();
  return dispatcher
    ? fetch(url, { ...init, dispatcher, redirect: "error" } as RequestInit & { dispatcher: Dispatcher })
    : fetch(url, { ...init, redirect: "error" });
}



async function withExternalFetchTimeout<T>(
  url: string,
  init: RequestInit,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await externalFetch(url, { ...init, signal: controller.signal });
    // Keep the timeout active while consuming the body, not just until headers arrive.
    return await consume(response);
  } finally {
    clearTimeout(timeout);
  }
}

const MAX_UPSTREAM_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_UPSTREAM_JSON_BYTES = 36 * 1024 * 1024;

async function readBoundedResponseBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel();
    throw new Error("上游返回内容超过大小限制");
  }
  if (!response.body) throw new Error("上游没有返回内容");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error("上游返回内容超过大小限制");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

async function readBoundedResponseJson(response: Response): Promise<unknown> {
  const buffer = await readBoundedResponseBuffer(response, MAX_UPSTREAM_JSON_BYTES);
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("上游返回的 JSON 格式无效");
  }
}

const MAX_PROXY_IMAGE_BYTES = 25 * 1024 * 1024;

async function fetchImageUrl(url: string): Promise<{ b64: string; mimeType: string }> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") throw new Error("代理返回的图片链接必须使用 HTTPS");
  await assertPublicHttpsHost(parsed.hostname);
  return withExternalFetchTimeout(parsed.toString(), { method: "GET" }, async (res) => {
    if (!res.ok) {
      const err = await res.text().catch(() => "");
      throw new Error(`图片 URL 下载失败 ${res.status}: ${err.slice(0, 160)}`);
    }
    const declaredLength = Number(res.headers.get("content-length") || 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_IMAGE_BYTES) {
      throw new Error("代理返回的图片超过 25 MB 限制");
    }
    const responseType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (responseType && !responseType.startsWith("image/") && responseType !== "application/octet-stream") {
      throw new Error(`代理返回的不是图片文件（${responseType}）`);
    }
    if (!res.body) throw new Error("代理没有返回图片内容");
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_PROXY_IMAGE_BYTES) {
          await reader.cancel();
          throw new Error("代理返回的图片超过 25 MB 限制");
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    const buffer = Buffer.concat(chunks, totalBytes);
    return {
      b64: buffer.toString("base64"),
      mimeType: responseType.startsWith("image/") ? responseType : "image/png",
    };
  });
}

async function runNovelAiGeneration(input: ImageGenerationRequest): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    if (input.apiKey !== undefined && typeof input.apiKey !== "string") {
      return { status: 400, body: { error: "NovelAI API Token 格式无效" } };
    }
    if (input.model !== undefined && typeof input.model !== "string") {
      return { status: 400, body: { error: "NovelAI 模型名格式无效" } };
    }
    if (input.prompt !== undefined && typeof input.prompt !== "string") {
      return { status: 400, body: { error: "NovelAI 提示词格式无效" } };
    }
    if (input.size !== undefined && typeof input.size !== "string") {
      return { status: 400, body: { error: "NovelAI 分辨率格式无效" } };
    }
    if (input.negativePrompt !== undefined && typeof input.negativePrompt !== "string") {
      return { status: 400, body: { error: "NovelAI 负面提示词格式无效" } };
    }
    if (input.steps !== undefined && typeof input.steps !== "number") {
      return { status: 400, body: { error: "NovelAI Steps 格式无效" } };
    }
    if (input.scale !== undefined && typeof input.scale !== "number") {
      return { status: 400, body: { error: "NovelAI CFG Scale 格式无效" } };
    }
    if (input.sampler !== undefined && typeof input.sampler !== "string") {
      return { status: 400, body: { error: "NovelAI 采样器格式无效" } };
    }
    if (input.noiseSchedule !== undefined && typeof input.noiseSchedule !== "string") {
      return { status: 400, body: { error: "NovelAI 调度器格式无效" } };
    }
    for (const [label, value] of [
      ["Quality Toggle", input.qualityToggle],
      ["SMEA", input.smea],
      ["SMEA DYN", input.smeaDyn],
    ] as const) {
      if (value !== undefined && typeof value !== "boolean") {
        return { status: 400, body: { error: `NovelAI ${label} 格式无效` } };
      }
    }

    const apiKey = input.apiKey?.trim();
    const model = input.model?.trim() || NOVELAI_DEFAULT_MODEL;
    const prompt = input.prompt?.trim();

    if (!apiKey) return { status: 400, body: { error: "缺少 NovelAI API Token" } };
    if (!prompt) return { status: 400, body: { error: "缺少提示词" } };
    const containsCjk = /[\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\u3040-\\u30ff\\uac00-\\ud7af]/;
    if (containsCjk.test(prompt) || containsCjk.test(input.negativePrompt || "")) {
      return {
        status: 400,
        body: { error: "NAI 只接收英文提示词：正向或负向提示词仍含有中日韩文字，已拦截请求，未发送给上游。" },
      };
    }
    if (prompt.length > 60_000) return { status: 400, body: { error: "NovelAI 提示词过长" } };
    if (model.length > 128 || /[\s\u0000-\u001f]/.test(model)
      || (input.novelaiProtocol !== "openai-compatible" && !isValidNovelAiModel(model))) {
      return { status: 400, body: { error: "NovelAI / 代理模型名格式无效" } };
    }
    if (input.negativePrompt && input.negativePrompt.length > 60_000) {
      return { status: 400, body: { error: "NovelAI 负面提示词过长" } };
    }
    if (input.size && !isNovelAiResolution(input.size)) {
      return { status: 400, body: { error: "不支持的 NovelAI 分辨率" } };
    }
    if (input.steps !== undefined && (!Number.isFinite(input.steps) || input.steps < 1 || input.steps > 50)) {
      return { status: 400, body: { error: "NovelAI Steps 必须在 1 到 50 之间" } };
    }
    if (input.scale !== undefined && (!Number.isFinite(input.scale) || input.scale < 1 || input.scale > 30)) {
      return { status: 400, body: { error: "NovelAI CFG Scale 必须在 1 到 30 之间" } };
    }
    if (input.sampler && !isNovelAiSampler(input.sampler)) {
      return { status: 400, body: { error: "不支持的 NovelAI 采样器" } };
    }
    if (input.noiseSchedule && !isNovelAiNoiseSchedule(input.noiseSchedule)) {
      return { status: 400, body: { error: "不支持的 NovelAI 调度器" } };
    }

    const baseUrl = input.baseUrl?.trim() || "https://image.novelai.net";
    let parsedBaseUrl: URL;
    try {
      parsedBaseUrl = new URL(baseUrl);
    } catch {
      return { status: 400, body: { error: "NovelAI API Base URL 格式无效" } };
    }
    if (parsedBaseUrl.protocol !== "https:" || parsedBaseUrl.username || parsedBaseUrl.password) {
      return { status: 400, body: { error: "代理地址必须是公开的 HTTPS 地址" } };
    }
    try {
      await assertPublicHttpsHost(parsedBaseUrl.hostname);
    } catch {
      return { status: 400, body: { error: "代理地址不能指向本机、内网或非公开 IP" } };
    }

    if (input.referenceImageDataUrl && input.novelaiProtocol !== "openai-compatible") {
      return { status: 400, body: { error: "参考图编辑请切换到 OpenAI 兼容协议；NAI 原生协议当前仅支持文生图" } };
    }

    if (input.novelaiProtocol === "openai-compatible") {
      const hasReferenceImage = typeof input.referenceImageDataUrl === "string" && input.referenceImageDataUrl.length > 0;
      const url = buildImageUrl(baseUrl, hasReferenceImage ? "edits" : "generations");
      const compatiblePrompt = input.negativePrompt
        ? `${prompt}\n\nAvoid: ${input.negativePrompt}`
        : prompt;
      const compatibleSize = input.size === "832x1216" ? "1024x1536"
        : input.size === "1216x832" ? "1536x1024"
        : input.size || "1024x1024";
      const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
      let requestBody: BodyInit;
      if (hasReferenceImage) {
        const reference = dataUrlToBlob(input.referenceImageDataUrl!);
        if (!reference) return { status: 400, body: { error: "参考图格式无效，请重新上传图片" } };
        const form = new FormData();
        form.append("model", model);
        form.append("prompt", compatiblePrompt);
        form.append("size", compatibleSize);
        form.append("n", "1");
        form.append("image", reference.blob, `reference.${reference.mimeType.split("/")[1] || "png"}`);
        requestBody = form;
      } else {
        headers["Content-Type"] = "application/json";
        requestBody = JSON.stringify({ model, prompt: compatiblePrompt, size: compatibleSize, n: 1 });
      }
      return await withExternalFetchTimeout(url, {
        method: "POST",
        headers,
        body: requestBody,
      }, async (res) => {
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          return { status: 502, body: { error: `OpenAI 兼容生图代理失败 ${res.status}: ${detail.slice(0, 600)}` } };
        }
        const contentType = (res.headers.get("content-type") || "").toLowerCase();
        if (contentType.startsWith("image/")) {
          const buffer = await readBoundedResponseBuffer(res, MAX_UPSTREAM_IMAGE_BYTES);
          return { status: 200, body: { b64: buffer.toString("base64"), mimeType: contentType } };
        }
        const json = await readBoundedResponseJson(res).catch(() => null);
        const extracted = extractFromObject(json);
        if (!extracted) {
          return { status: 502, body: { error: "代理响应中没有识别到图片，请确认接口返回 OpenAI 图片格式（data[].b64_json 或 url）" } };
        }
        if (extracted.kind === "url") {
          const image = await fetchImageUrl(extracted.url);
          return { status: 200, body: { b64: image.b64, mimeType: image.mimeType, revisedPrompt: extracted.revisedPrompt } };
        }
        return { status: 200, body: { b64: extracted.b64, mimeType: extracted.mimeType || "image/png", revisedPrompt: extracted.revisedPrompt } };
      });
    }

    const { width, height } = getNovelAiResolution(input.size);

    const url = `${baseUrl.replace(/\/+$/, "")}/ai/generate-image`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Origin: "https://novelai.net",
      Referer: "https://novelai.net/",
    };

    const parameters: Record<string, unknown> = {
      width,
      height,
      scale: normalizeNovelAiScale(input.scale),
      sampler: normalizeNovelAiSampler(input.sampler),
      steps: normalizeNovelAiSteps(input.steps),
      n_samples: 1,
      ucPreset: 0,
      qualityToggle: input.qualityToggle !== false,
      sm: input.smea === true,
      sm_dyn: input.smeaDyn === true,
      dynamic_thresholding: false,
      controlnet_strength: 1,
      legacy: false,
      add_original_image: false,
      uncond_scale: 1,
      cfg_rescale: 0,
      noise_schedule: normalizeNovelAiNoiseSchedule(input.noiseSchedule),
      negative_prompt: input.negativePrompt || "",
    };

    const body = JSON.stringify({
      input: prompt,
      model,
      action: "generate",
      parameters,
    });

    return await withExternalFetchTimeout(url, { method: "POST", headers, body }, async (res) => {
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        return { status: 502, body: { error: `NovelAI 生图失败 ${res.status}: ${errText.slice(0, 600)}` } };
      }

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      const buffer = await readBoundedResponseBuffer(res, MAX_UPSTREAM_IMAGE_BYTES);

      // NovelAI 原生返回的是 zip 压缩包（内含 png）
      if (contentType.includes("zip") || buffer.slice(0, 4).toString("hex") === "504b0304") {
        const zip = await JSZip.loadAsync(buffer);
        const imageEntries = Object.entries(zip.files).filter(([name, entry]) =>
          !entry.dir && name.toLowerCase().endsWith(".png") && !name.startsWith("/") && !name.split("/").includes("..")
        );
        const pngFilename = imageEntries[0]?.[0];
        if (!pngFilename) {
          return { status: 502, body: { error: "NovelAI 返回的 ZIP 压缩包内未找到有效 PNG 图片" } };
        }
        const zipEntry = zip.files[pngFilename] as typeof zip.files[string] & { _data?: { uncompressedSize?: number } };
        const uncompressedSize = zipEntry._data?.uncompressedSize;
        if (typeof uncompressedSize === "number" && uncompressedSize > MAX_UPSTREAM_IMAGE_BYTES) {
          return { status: 502, body: { error: "NovelAI 解压后的图片超过 25 MB 限制" } };
        }
        const imageBuffer = await zipEntry.async("nodebuffer");
        if (imageBuffer.byteLength > MAX_UPSTREAM_IMAGE_BYTES) {
          return { status: 502, body: { error: "NovelAI 解压后的图片超过 25 MB 限制" } };
        }
        return {
          status: 200,
          body: {
            b64: imageBuffer.toString("base64"),
            mimeType: "image/png",
          },
        };
      }

      if (contentType.startsWith("image/")) {
        return { status: 200, body: { b64: buffer.toString("base64"), mimeType: contentType } };
      }

      return { status: 502, body: { error: `NovelAI 返回了未知格式的响应 (${contentType || "unknown"})` } };
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = message.toLowerCase().includes("abort") ? 504 : 502;
    return { status, body: { error: message } };
  }
}

async function runImageGeneration(input: ImageGenerationRequest): Promise<{ status: number; body: Record<string, unknown> }> {
  if (input.provider === "novelai") {
    return runNovelAiGeneration(input);
  }

  try {
    const apiKey = input.apiKey?.trim();
    const baseUrl = input.baseUrl?.trim();
    const model = input.model?.trim();
    const prompt = input.prompt?.trim();
    const hasReference = Boolean(input.referenceImageDataUrl?.trim());

    if (!apiKey) return { status: 400, body: { error: "缺少 API Key" } };
    if (!baseUrl) return { status: 400, body: { error: "缺少 Base URL" } };
    if (!model) return { status: 400, body: { error: "缺少模型名" } };
    if (!prompt) return { status: 400, body: { error: "缺少提示词" } };

    const url = buildImageUrl(baseUrl, hasReference ? "edits" : "generations");
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
    let body: BodyInit;

    if (hasReference) {
      const converted = dataUrlToBlob(input.referenceImageDataUrl || "");
      if (!converted) return { status: 400, body: { error: "参考图格式无效" } };
      const form = new FormData();
      form.set("model", model);
      form.set("prompt", prompt);
      if (input.size && input.size !== "auto") form.set("size", input.size);
      if (input.quality && input.quality !== "auto") form.set("quality", input.quality);
      form.append("image", converted.blob, `reference.${converted.mimeType.split("/")[1] || "png"}`);
      body = form;
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify({
        model,
        prompt,
        ...(input.size && input.size !== "auto" ? { size: input.size } : {}),
        ...(input.quality && input.quality !== "auto" ? { quality: input.quality } : {}),
      });
    }

    return await withExternalFetchTimeout(url, { method: "POST", headers, body }, async (res) => {
      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        return { status: 502, body: { error: `生图 API 错误 ${res.status}: ${errText.slice(0, 600)}` } };
      }

      if (contentType.startsWith("image/")) {
        const buffer = await readBoundedResponseBuffer(res, MAX_UPSTREAM_IMAGE_BYTES);
        return { status: 200, body: { b64: buffer.toString("base64"), mimeType: contentType } };
      }

      const json = await readBoundedResponseJson(res);
      const extracted = extractFromObject(json);
      if (!extracted) {
        return { status: 502, body: { error: `生图 API 返回中没有找到图片字段：${JSON.stringify(Object.keys(json || {})).slice(0, 200)}` } };
      }

      if (extracted.kind === "url") {
        const downloaded = await fetchImageUrl(extracted.url);
        return { status: 200, body: { ...downloaded, revisedPrompt: extracted.revisedPrompt } };
      }

      return {
        status: 200,
        body: {
          b64: extracted.b64,
          mimeType: extracted.mimeType || "image/png",
          revisedPrompt: extracted.revisedPrompt,
        },
      };
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = message.toLowerCase().includes("abort") ? 504 : 502;
    return { status, body: { error: message } };
  }
}

const IMAGE_STREAM_RESULT_MARKER = "@@RESULT@@";

export async function POST(req: NextRequest) {
  let input: ImageGenerationRequest;
  try {
    const raw = await readBoundedRequestBody(req, MAX_IMAGE_REQUEST_BYTES);
    input = JSON.parse(raw) as ImageGenerationRequest;
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return NextResponse.json({ error: "请求体格式无效" }, { status: 400 });
    }
  } catch (error) {
    if (error instanceof RangeError) {
      return NextResponse.json({ error: error.message }, { status: 413 });
    }
    return NextResponse.json({ error: "请求体不是有效 JSON" }, { status: 400 });
  }

  // 心跳流式模式:立刻开始返回响应并周期性发送心跳字节,把真正的结果附在流末尾。
  // 这样托管平台(Netlify 等)按"流式响应"计时,不会因为上游生图慢(30~120s)
  // 而在缓冲模式的 10~26s 上限处直接 504。旧客户端不带该头时行为不变。
  if (req.headers.get("x-stream-heartbeat") === "1") {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let finished = false;
        const heartbeat = setInterval(() => {
          if (!finished) {
            try { controller.enqueue(encoder.encode(" ")); } catch { /* 流已关闭 */ }
          }
        }, 3000);
        runImageGeneration(input)
          .then(({ status, body }) => {
            controller.enqueue(encoder.encode("\n" + IMAGE_STREAM_RESULT_MARKER + JSON.stringify({ httpStatus: status, ...body })));
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            try {
              controller.enqueue(encoder.encode("\n" + IMAGE_STREAM_RESULT_MARKER + JSON.stringify({ httpStatus: 502, error: message })));
            } catch { /* 流已关闭 */ }
          })
          .finally(() => {
            finished = true;
            clearInterval(heartbeat);
            try { controller.close(); } catch { /* 已关闭 */ }
          });
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  }

  const { status, body } = await runImageGeneration(input);
  return NextResponse.json(body, { status });
}
