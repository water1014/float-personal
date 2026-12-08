import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const clean = (value: unknown, max: number) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const hashToken = (token: string) =>
  createHash("sha256").update(token, "utf8").digest("hex");

function bearer(request: Request): string {
  const value = request.headers.get("authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}

async function authorize(request: Request, deviceId: string): Promise<boolean> {
  const token = bearer(request);
  if (!/^[a-f0-9-]{36}$/i.test(deviceId) || !/^[A-Za-z0-9_-]{40,100}$/.test(token)) return false;
  const result = await supabaseRestFetch<{ token_hash: string }[]>(
    `push_shell_devices?device_id=eq.${encodeURIComponent(deviceId)}&select=token_hash&limit=1`,
  );
  if (!result.ok || !result.data[0]?.token_hash) return false;
  const actual = Buffer.from(hashToken(token), "hex");
  const expected = Buffer.from(result.data[0].token_hash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** First-install registration. A random per-install token is generated and retained by Android Keystore. */
export async function POST(request: Request) {
  try {
    if (!getSupabaseServerConfig()) return NextResponse.json({ ok: false, error: "push_service_unavailable" }, { status: 503 });
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const deviceId = clean(body.deviceId, 36);
    const token = clean(body.token, 100);
    if (!/^[a-f0-9-]{36}$/i.test(deviceId) || !/^[A-Za-z0-9_-]{40,100}$/.test(token)) {
      return NextResponse.json({ ok: false, error: "invalid_device_credentials" }, { status: 400 });
    }
    const known = await supabaseRestFetch<{ token_hash: string }[]>(
      `push_shell_devices?device_id=eq.${encodeURIComponent(deviceId)}&select=token_hash&limit=1`,
    );
    if (!known.ok) return NextResponse.json({ ok: false, error: "device_registration_failed" }, { status: 503 });
    const presentedHash = Buffer.from(hashToken(token), "hex");
    if (known.data[0]) {
      const storedHash = Buffer.from(known.data[0].token_hash, "hex");
      if (storedHash.length !== presentedHash.length || !timingSafeEqual(storedHash, presentedHash)) {
        return NextResponse.json({ ok: false, error: "device_auth_failed" }, { status: 401 });
      }
      await supabaseRestFetch(`push_shell_devices?device_id=eq.${encodeURIComponent(deviceId)}`, {
        method: "PATCH",
        body: JSON.stringify({ last_seen_at: new Date().toISOString() }),
      });
    } else {
      const result = await supabaseRestFetch("push_shell_devices", {
        method: "POST",
        body: JSON.stringify([{
          device_id: deviceId,
          token_hash: hashToken(token),
          last_seen_at: new Date().toISOString(),
        }]),
      });
      if (!result.ok) {
        // A concurrent first registration may have inserted the same UUID.
        const raced = await supabaseRestFetch<{ token_hash: string }[]>(
          `push_shell_devices?device_id=eq.${encodeURIComponent(deviceId)}&select=token_hash&limit=1`,
        );
        const racedHash = raced.ok ? raced.data[0]?.token_hash : null;
        const bytes = racedHash ? Buffer.from(racedHash, "hex") : Buffer.alloc(0);
        if (bytes.length !== presentedHash.length || !timingSafeEqual(bytes, presentedHash)) {
          return NextResponse.json({ ok: false, error: "device_registration_failed" }, { status: 503 });
        }
      }
    }
    const subscription = await supabaseRestFetch("push_subscriptions", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify([{
        endpoint: `shell:${deviceId}`,
        user_id: `shell-device:${deviceId}`,
        p256dh: "shell",
        auth: "shell",
        user_agent: clean(request.headers.get("user-agent"), 300) || "FloatShell Android",
        fail_count: 0,
      }]),
    });
    if (!subscription.ok) return NextResponse.json({ ok: false, error: "device_subscription_failed" }, { status: 503 });
    return NextResponse.json({ ok: true, deviceId }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ ok: false, error: "device_registration_failed" }, { status: 500 });
  }
}

/** Authenticated device configuration. Only the public Supabase anon key is returned. */
export async function GET(request: Request) {
  try {
    const deviceId = clean(new URL(request.url).searchParams.get("deviceId"), 36);
    if (!getSupabaseServerConfig()) return NextResponse.json({ ok: false, error: "push_service_unavailable" }, { status: 503 });
    if (!(await authorize(request, deviceId))) return NextResponse.json({ ok: false, error: "device_auth_failed" }, { status: 401 });
    const config = getSupabaseServerConfig();
    const anonKey = (process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();
    if (!config || !anonKey) return NextResponse.json({ ok: false, error: "realtime_not_configured" }, { status: 503 });
    await supabaseRestFetch(`push_shell_devices?device_id=eq.${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ last_seen_at: new Date().toISOString() }),
    });
    return NextResponse.json({ ok: true, configured: true, deviceId, supabaseUrl: config.url, anonKey }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return NextResponse.json({ ok: false, error: "push_config_failed" }, { status: 500 });
  }
}
