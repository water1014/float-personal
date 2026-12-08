/**
 * Native OpenCode Go transport for the packaged Android shell.
 *
 * The API key and custom headers are sent directly from the device to opencode.ai.
 * Browser builds return null and keep using the existing server-proxy fallback.
 */
import type { AndroidShellBridge } from "./android-device";

type NativeHttpEvent = {
  requestId: string;
  type: "headers" | "chunk" | "done" | "error";
  status?: number;
  statusText?: string;
  contentType?: string;
  data?: string;
  error?: string;
};

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Returns null outside Float's Android shell. In the shell, returns a streaming
 * Fetch Response backed by OkHttp, without exposing the request to WebView CORS.
 */
export function nativeOpenCodeFetch(
  url: string,
  init: RequestInit,
): Promise<Response> | null {
  if (typeof window === "undefined" || !window.AndroidShell?.requestOpenCodeHttp) return null;

  const bridge: AndroidShellBridge | undefined = window.AndroidShell;
  const requestId = `oc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const method = (init.method || "GET").toUpperCase();
  const headers = new Headers(init.headers);
  const headersObject: Record<string, string> = {};
  headers.forEach((value, key) => { headersObject[key] = value; });
  const body = typeof init.body === "string" ? init.body : "";

  return new Promise<Response>((resolve, reject) => {
    let responseStarted = false;
    let settled = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const cleanup = () => {
      window.removeEventListener("float:native-http", onEvent as EventListener);
      init.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      bridge.cancelNativeHttp?.(requestId);
      const error = new DOMException("The operation was aborted", "AbortError");
      if (!responseStarted && !settled) {
        settled = true;
        cleanup();
        reject(error);
      } else if (!settled) {
        settled = true;
        streamController?.error(error);
        cleanup();
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { streamController = controller; },
      // If the UI stops reading a response (for example, the user cancels
      // generation or navigates away), stop the matching native OkHttp call too.
      cancel() {
        if (settled) return;
        settled = true;
        bridge.cancelNativeHttp?.(requestId);
        cleanup();
      },
    });

    const onEvent = (rawEvent: Event) => {
      const detail = (rawEvent as CustomEvent<NativeHttpEvent>).detail;
      if (!detail || detail.requestId !== requestId) return;

      if (detail.type === "headers") {
        if (responseStarted || settled) return;
        responseStarted = true;
        resolve(new Response(stream, {
          status: detail.status || 200,
          statusText: detail.statusText || "",
          headers: detail.contentType ? { "Content-Type": detail.contentType } : undefined,
        }));
        return;
      }

      if (detail.type === "chunk") {
        if (!settled) {
          try { streamController?.enqueue(decodeBase64(detail.data || "")); }
          catch (error) { streamController?.error(error); cleanup(); settled = true; }
        }
        return;
      }

      if (detail.type === "done") {
        if (!settled) {
          settled = true;
          streamController?.close();
        }
        cleanup();
        return;
      }

      if (detail.type === "error") {
        const error = new Error(detail.error || "OpenCode Go 原生网络请求失败");
        if (!responseStarted && !settled) {
          settled = true;
          cleanup();
          reject(error);
        } else if (!settled) {
          settled = true;
          streamController?.error(error);
          cleanup();
        }
      }
    };

    window.addEventListener("float:native-http", onEvent as EventListener);
    init.signal?.addEventListener("abort", onAbort, { once: true });
    if (init.signal?.aborted) {
      onAbort();
      return;
    }

    const accepted = bridge.requestOpenCodeHttp!(
      requestId,
      method,
      url,
      JSON.stringify(headersObject),
      body,
    );
    if (!accepted && !settled) {
      settled = true;
      cleanup();
      reject(new Error("Android 原生网络通道拒绝了该请求"));
    }
  });
}
