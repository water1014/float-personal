"use client";

import { useCallback, useState } from "react";
import { Accessibility, Activity, ArrowLeft, Bell, ChevronRight, Home, List, RefreshCw, Settings2, ShieldCheck, Smartphone } from "lucide-react";
import {
  isFloatAndroidShell,
  isPhoneControlEnabled,
  openPhoneControlSettings,
  readPhoneScreen,
  performPhoneAction,
  type FloatScreenSnapshot,
} from "@/lib/android-device";

export function PhoneControlSettings() {
  const inShell = isFloatAndroidShell();
  const [enabled, setEnabled] = useState(() => isPhoneControlEnabled());
  const [snapshot, setSnapshot] = useState<FloatScreenSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  const refreshStatus = useCallback(() => {
    const next = isPhoneControlEnabled();
    setEnabled(next);
    if (!next) setSnapshot(null);
    return next;
  }, []);

  const refreshScreen = useCallback(() => {
    if (!refreshStatus()) return;
    setBusy(true);
    try {
      setSnapshot(readPhoneScreen());
    } finally {
      setBusy(false);
    }
  }, [refreshStatus]);

  const runAction = (action: "back" | "home" | "recents" | "notifications" | "quick_settings") => {
    if (!refreshStatus()) return;
    performPhoneAction(action);
    window.setTimeout(() => setSnapshot(readPhoneScreen()), 350);
  };

  if (!inShell) {
    return (
      <section className="flex flex-col gap-4 p-4">
        <div className="rounded-2xl border p-4" style={{ borderColor: "var(--c-border)", background: "var(--c-card)" }}>
          <Smartphone size={25} className="mb-3 opacity-70" />
          <h3 className="text-base font-semibold">手机本体连接</h3>
          <p className="mt-2 text-sm opacity-70">这部分能力需要安装 Float Android APK。普通浏览器无法读取或操作手机其他应用。</p>
        </div>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-4 p-4">
      <div className="rounded-2xl border p-4" style={{ borderColor: "var(--c-border)", background: "var(--c-card)" }}>
        <div className="flex items-center gap-3">
          <div className="rounded-xl p-3" style={{ background: "var(--c-bg-secondary)" }}><Accessibility size={22} /></div>
          <div className="min-w-0 flex-1">
            <h3 className="font-semibold">屏幕读取与操作</h3>
            <p className="mt-1 text-xs opacity-65">{enabled ? "系统无障碍服务已开启" : "等待你在系统设置中授权"}</p>
          </div>
          <span className="rounded-full px-2.5 py-1 text-xs" style={{ background: enabled ? "rgba(34,160,100,.12)" : "var(--c-bg-secondary)" }}>
            {enabled ? "已连接" : "未连接"}
          </span>
        </div>
        <p className="mt-4 text-sm leading-6 opacity-75">
          开启后，Float 可以读取当前应用中可访问的文字和控件，并执行点击、滑动、输入及系统导航。密码字段会被跳过。无障碍权限由 Android 管理，你可以随时关闭。
        </p>
        <button type="button" className="ui-btn ui-btn-primary mt-4 w-full" onClick={() => openPhoneControlSettings()}>
          <Settings2 size={16} /> {enabled ? "管理系统授权" : "前往开启无障碍服务"}
        </button>
        <button type="button" className="ui-btn ui-btn-outline mt-2 w-full" onClick={refreshStatus}>
          <RefreshCw size={15} /> 刷新连接状态
        </button>
      </div>

      <div className="rounded-2xl border p-4" style={{ borderColor: "var(--c-border)", background: "var(--c-card)" }}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="font-semibold">手机快捷操作</h3>
            <p className="mt-1 text-xs opacity-65">只在你点击时执行</p>
          </div>
          <ShieldCheck size={19} className="opacity-60" />
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2">
          {([
            ["back", "返回", ArrowLeft],
            ["home", "主页", Home],
            ["recents", "多任务", List],
            ["notifications", "通知栏", Bell],
            ["quick_settings", "快捷设置", Activity],
          ] as const).map(([action, label, Icon]) => (
            <button key={action} type="button" disabled={!enabled} className="ui-btn ui-btn-outline flex flex-col items-center gap-2 py-3"
              onClick={() => runAction(action)}>
              <Icon size={18} /><span className="text-xs">{label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-2xl border p-4" style={{ borderColor: "var(--c-border)", background: "var(--c-card)" }}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="font-semibold">读取当前屏幕</h3>
            <p className="mt-1 text-xs opacity-65">读取可访问文字与控件，不是屏幕截图</p>
          </div>
          <button type="button" disabled={!enabled || busy} className="ui-btn ui-btn-outline" onClick={refreshScreen}>
            <RefreshCw size={15} className={busy ? "animate-spin" : ""} /> 读取
          </button>
        </div>
        {snapshot ? (
          snapshot.available ? (
            <div className="mt-3 flex flex-col gap-2">
              <p className="break-all text-xs opacity-60">当前应用：{snapshot.packageName || "未知"}</p>
              {snapshot.nodes.filter(node => node.text || node.description).slice(0, 60).map((node, index) => (
                <div key={index} className="rounded-xl px-3 py-2 text-sm" style={{ background: "var(--c-bg-secondary)" }}>
                  {node.text || node.description}
                  {node.clickable ? <span className="ml-2 text-[10px] opacity-50">可点击</span> : null}
                </div>
              ))}
              {snapshot.nodes.length === 0 ? <p className="text-sm opacity-60">当前页面没有可读取的文字控件。</p> : null}
            </div>
          ) : <p className="mt-3 text-sm opacity-60">暂时无法读取：{snapshot.reason}</p>
        ) : <p className="mt-3 text-sm opacity-60">点击“读取”后，这里会显示当前页面可访问的文字。</p>}
      </div>

      <p className="px-1 text-xs leading-5 opacity-55">
        提醒：读取屏幕可能包含私人消息或其他敏感内容。Float 只在你主动读取或发起操作时使用这些信息；不要在公共场合展示读取结果。
      </p>
    </section>
  );
}
