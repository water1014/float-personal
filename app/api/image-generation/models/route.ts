import { NextRequest, NextResponse } from "next/server";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

export const runtime = "nodejs";

function isNonPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 0 || b === 168))
      || (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100))
      || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized.startsWith("::ffff:")) {
      const mapped = normalized.slice(7);
      if (isIP(mapped) === 4) return isNonPublicAddress(mapped);
    }
    const firstHextet = Number.parseInt(normalized.split(":")[0] || "0", 16);
    return firstHextet < 0x2000 || firstHextet > 0x3fff
      || normalized.startsWith("2001:db8:");
  }
  return true;
}

async function assertPublicHttpsUrl(value: string): Promise<URL> {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("代理地址必须是公开的 HTTPS 地址");
  }
  const hostname = url.hostname.replace(/^\\[|\\]$/g, "");
  if (isIP(hostname)) {
    if (isNonPublicAddress(hostname)) throw new Error("不允许访问本机或内网地址");
  } else {
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(entry => isNonPublicAddress(entry.address))) {
      throw new Error("代理域名必须解析到公开 IP 地址");
    }
  }
  return url;
}

type ModelListRequest = {
  apiKey?: string;
  baseUrl?: string;
};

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

function buildModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/models$/i.test(trimmed)) return trimmed;
  return `${normalizeBaseUrl(trimmed)}/models`;
}

function extractModels(data: unknown): string[] {
  const results: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    const normalized = value.replace(/^models\//, "").trim();
    if (normalized) results.push(normalized);
  };

  if (Array.isArray(data)) {
    data.forEach(item => {
      if (typeof item === "string") push(item);
      else if (item && typeof item === "object") {
        const row = item as Record<string, unknown>;
        push(row.id ?? row.name ?? row.model);
      }
    });
  } else if (data && typeof data === "object") {
    const row = data as Record<string, unknown>;
    for (const key of ["data", "models", "items"]) {
      const value = row[key];
      if (Array.isArray(value)) results.push(...extractModels(value));
    }
    push(row.id ?? row.name ?? row.model);
  }

  return Array.from(new Set(results));
}

async function externalFetch(url: string, init: RequestInit): Promise<Response> {
  const dispatcher = getProxyDispatcher();
  return dispatcher
    ? undiciFetch(url, { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher, redirect: "error" }) as unknown as Response
    : fetch(url, { ...init, redirect: "error" });
}

export async function POST(req: NextRequest) {
  try {
    const input = await req.json() as ModelListRequest;
    const apiKey = input.apiKey?.trim();
    const baseUrl = input.baseUrl?.trim();
    if (!apiKey) return NextResponse.json({ error: "缺少 API Key" }, { status: 400 });
    if (!baseUrl) return NextResponse.json({ error: "缺少 Base URL" }, { status: 400 });

    if (apiKey.length > 4096 || baseUrl.length > 2048) {
      return NextResponse.json({ error: "API Key 或 Base URL 过长" }, { status: 400 });
    }
    const target = await assertPublicHttpsUrl(buildModelsUrl(baseUrl));
    const res = await externalFetch(target.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
    });
    const text = await res.text();
    if (!res.ok) {
      return NextResponse.json({ error: `模型列表 API 错误 ${res.status}: ${text.slice(0, 400)}` }, { status: 502 });
    }

    const parsed = JSON.parse(text);
    return NextResponse.json({ models: extractModels(parsed) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
