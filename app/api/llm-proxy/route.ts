import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const OPEN_CODE_HOST = "opencode.ai";
const ALLOWED_ORIGINS = new Set([
    "https://appassets.androidplatform.net",
    "https://float-personal-git-feature-novelai-proxy-adapters-and-e99d.vercel.app",
    "https://float-personal-and-e99d.vercel.app",
]);

function corsHeaders(request: Request): Headers {
    const headers = new Headers({ "Vary": "Origin" });
    const origin = request.headers.get("origin") || "";
    if (ALLOWED_ORIGINS.has(origin)) {
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
        headers.set("Access-Control-Max-Age", "86400");
        headers.set("Access-Control-Expose-Headers", "Content-Type");
    }
    return headers;
}

function jsonError(request: Request, body: Record<string, unknown>, status: number): Response {
    return NextResponse.json(body, { status, headers: corsHeaders(request) });
}

function relayResponse(request: Request, upstream: Response): Response {
    const headers = corsHeaders(request);
    const contentType = upstream.headers.get("content-type");
    if (contentType) headers.set("Content-Type", contentType);
    headers.set("Cache-Control", "no-store");
    return new Response(upstream.body, { status: upstream.status, headers });
}

/** Cross-origin access is limited to the packaged Android UI and this preview app. */
export async function OPTIONS(request: Request) {
    const headers = corsHeaders(request);
    if (!headers.has("Access-Control-Allow-Origin")) {
        return new Response(null, { status: 403, headers });
    }
    return new Response(null, { status: 204, headers });
}

export async function POST(request: Request) {
    try {
        const declaredLength = Number(request.headers.get("content-length") || 0);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
            return jsonError(request, { error: "请求内容过大" }, 413);
        }

        const raw = await request.text();
        // String.length counts UTF-16 code units, not UTF-8 bytes. Prompts can
        // contain CJK text, so enforce the actual wire-size limit as well.
        if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
            return jsonError(request, { error: "请求内容过大" }, 413);
        }

        const payload = JSON.parse(raw) as {
            url?: unknown;
            headers?: unknown;
            body?: unknown;
        };
        if (typeof payload.url !== "string" || typeof payload.body !== "string") {
            return jsonError(request, { error: "代理请求格式无效" }, 400);
        }

        let target: URL;
        try {
            target = new URL(payload.url);
        } catch {
            return jsonError(request, { error: "上游地址无效" }, 400);
        }

        // This endpoint exists only for OpenCode Go. Do not turn it into a general
        // purpose proxy: constrain both hostname and route to prevent SSRF.
        if (
            target.protocol !== "https:"
            || target.hostname.toLowerCase() !== OPEN_CODE_HOST
            || target.port
            || !target.pathname.startsWith("/inference/go/")
            || target.username
            || target.password
        ) {
            return jsonError(request, { error: "仅允许转发至 OpenCode Go API" }, 403);
        }

        const incomingHeaders = payload.headers && typeof payload.headers === "object"
            ? payload.headers as Record<string, unknown>
            : {};
        const authorization = typeof incomingHeaders.Authorization === "string"
            ? incomingHeaders.Authorization.trim()
            : "";
        if (!authorization.startsWith("Bearer ") || authorization.length > 2055) {
            return jsonError(request, { error: "缺少有效的 OpenCode Go API Key" }, 401);
        }

        const headers = new Headers({
            "Content-Type": "application/json",
            "User-Agent": "Float-AI-Virtual-Phone/1.0",
            "Authorization": authorization,
        });
        if (typeof incomingHeaders["x-opencode-session"] === "string") {
            const sessionId = incomingHeaders["x-opencode-session"].trim();
            if (sessionId && sessionId.length <= 200 && !/[\r\n]/.test(sessionId)) {
                headers.set("x-opencode-session", sessionId);
            }
        }

        const upstream = await fetch(target.toString(), {
            method: "POST",
            headers,
            body: payload.body,
            signal: request.signal,
            cache: "no-store",
        });

        return relayResponse(request, upstream);
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
            return jsonError(request, { error: "上游请求已取消" }, 499);
        }
        const detail = error instanceof Error ? error.message : String(error);
        return jsonError(request, { error: `OpenCode Go 转发失败：${detail.slice(0, 400)}` }, 502);
    }
}

export async function GET(request: Request) {
    try {
        const token = request.headers.get("authorization") || "";
        if (!token.startsWith("Bearer ") || token.length > 2055) {
            return jsonError(request, { error: "缺少 OpenCode Go API Key" }, 401);
        }
        const target = new URL("https://opencode.ai/inference/go/v1/models");
        const upstream = await fetch(target, {
            method: "GET",
            headers: {
                Authorization: token,
                "User-Agent": "Float-AI-Virtual-Phone/1.0",
            },
            signal: request.signal,
            cache: "no-store",
        });
        return relayResponse(request, upstream);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return jsonError(request, { error: `OpenCode Go 模型列表获取失败：${detail.slice(0, 400)}` }, 502);
    }
}
