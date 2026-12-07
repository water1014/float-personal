import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const OPEN_CODE_HOST = "opencode.ai";

export async function POST(request: Request) {
    try {
        const declaredLength = Number(request.headers.get("content-length") || 0);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
            return NextResponse.json({ error: "请求内容过大" }, { status: 413 });
        }

        const raw = await request.text();
        // String.length counts UTF-16 code units, not UTF-8 bytes. Prompts can
        // contain CJK text, so enforce the actual wire-size limit as well.
        if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
            return NextResponse.json({ error: "请求内容过大" }, { status: 413 });
        }

        const payload = JSON.parse(raw) as {
            url?: unknown;
            headers?: unknown;
            body?: unknown;
        };
        if (typeof payload.url !== "string" || typeof payload.body !== "string") {
            return NextResponse.json({ error: "代理请求格式无效" }, { status: 400 });
        }

        let target: URL;
        try {
            target = new URL(payload.url);
        } catch {
            return NextResponse.json({ error: "上游地址无效" }, { status: 400 });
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
            return NextResponse.json({ error: "仅允许转发至 OpenCode Go API" }, { status: 403 });
        }

        const incomingHeaders = payload.headers && typeof payload.headers === "object"
            ? payload.headers as Record<string, unknown>
            : {};
        const headers = new Headers({
            "Content-Type": "application/json",
            "User-Agent": "Float-AI-Virtual-Phone/1.0",
        });

        if (typeof incomingHeaders.Authorization === "string" && incomingHeaders.Authorization.length <= 2048) {
            headers.set("Authorization", incomingHeaders.Authorization);
        }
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

        const responseHeaders = new Headers();
        const contentType = upstream.headers.get("content-type");
        if (contentType) responseHeaders.set("Content-Type", contentType);
        responseHeaders.set("Cache-Control", "no-store");
        return new Response(upstream.body, {
            status: upstream.status,
            headers: responseHeaders,
        });
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
            return NextResponse.json({ error: "上游请求已取消" }, { status: 499 });
        }
        const detail = error instanceof Error ? error.message : String(error);
        return NextResponse.json({ error: `OpenCode Go 转发失败：${detail.slice(0, 400)}` }, { status: 502 });
    }
}

export async function GET(request: Request) {
    try {
        const token = request.headers.get("authorization") || "";
        if (!token.startsWith("Bearer ") || token.length > 2055) {
            return NextResponse.json({ error: "缺少 OpenCode Go API Key" }, { status: 401 });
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
        const contentType = upstream.headers.get("content-type");
        return new Response(upstream.body, {
            status: upstream.status,
            headers: {
                ...(contentType ? { "Content-Type": contentType } : {}),
                "Cache-Control": "no-store",
            },
        });
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return NextResponse.json({ error: `OpenCode Go 模型列表获取失败：${detail.slice(0, 400)}` }, { status: 502 });
    }
}
