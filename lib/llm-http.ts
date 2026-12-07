// lib/llm-http.ts
// LLM 请求的统一 fetch 出口。所有走 buildProviderRequest 的调用点统一经它发请求：
//  - 普通 provider：浏览器直连（现状不变）；
//  - serverProxy 标记（OpenCode 网关）：改发本站 /api/llm-proxy，由服务端转发，
//    绕过 opencode.ai 未开放浏览器 CORS 的问题。

import type { LlmRequestPayload } from "./llm-provider-adapter";
import { nativeOpenCodeFetch } from "./native-opencode-http";

/**
 * The APK UI is served locally, but OpenCode Go needs a server-side relay because
 * its inference gateway does not expose browser CORS. Keep only this API relay
 * remote; the Float interface and its assets remain packaged inside the APK.
 */
export function getOpenCodeProxyUrl(): string {
    const configuredOrigin = (process.env.NEXT_PUBLIC_OPENCODE_PROXY_ORIGIN || "https://float-personal-git-feature-novelai-proxy-adapters-and-e99d.vercel.app").trim().replace(/\/+$/, "");
    return `${configuredOrigin}/api/llm-proxy`;
}

export type FetchLlmPayloadOptions = {
    signal?: AbortSignal;
};

export function fetchLlmPayload(
    payload: LlmRequestPayload,
    options: FetchLlmPayloadOptions = {},
): Promise<Response> {
    const bodyText = JSON.stringify(payload.body);
    if (payload.serverProxy) {
        // The APK uses OkHttp directly on-device. Web builds retain the Vercel
        // relay because a normal browser fetch is subject to upstream CORS.
        const nativeResponse = nativeOpenCodeFetch(payload.url, {
            method: "POST",
            headers: payload.headers,
            body: bodyText,
            signal: options.signal,
        });
        if (nativeResponse) return nativeResponse;

        return fetch(getOpenCodeProxyUrl(), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                url: payload.url,
                headers: payload.headers,
                body: bodyText,
            }),
            signal: options.signal,
        });
    }
    return fetch(payload.url, {
        method: "POST",
        headers: payload.headers,
        body: bodyText,
        signal: options.signal,
    });
}
