"use client";

import { useCallback, useEffect, useState } from "react";
import { Accessibility, Activity, ArrowLeft, BatteryCharging, Bell, Clock, FileText, Folder, FolderPlus, Home, List, RefreshCw, Settings2, ShieldCheck, Smartphone } from "lucide-react";
import {
  isFloatAndroidShell,
  isPhoneControlEnabled,
  getPhoneBatteryInfo,
  hasPhoneUsageAccess,
  openPhoneUsageAccessSettings,
  type FloatBatteryInfo,
  openPhoneControlSettings,
  readPhoneScreen,
  performPhoneAction,
  choosePhoneFolder,
  getPhoneFolder,
  listPhoneFolder,
  readPhoneFileBase64,
  writePhoneFile,
  overwritePhoneFile,
  createPhoneFolder,
  revokePhoneFolder,
  type FloatPhoneFile,
  type FloatScreenSnapshot,
  getPhoneDeviceInfo,
  getPhoneInstalledApps,
  getPhoneNetworkInfo,
  getPhoneSoundState,
  readPhoneSensor,
  getPhoneLocation,
  getPhoneAppUsageStats,
  openPhoneApp,
} from "@/lib/android-device";

export function PhoneControlSettings() {
  const inShell = isFloatAndroidShell();
  const [enabled, setEnabled] = useState(() => isPhoneControlEnabled());
  const [snapshot, setSnapshot] = useState<FloatScreenSnapshot | null>(null);
  const [batteryInfo, setBatteryInfo] = useState<FloatBatteryInfo>({ available: false });
  const [usageAccess, setUsageAccess] = useState(false);
  const [busy, setBusy] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [folderId, setFolderId] = useState("");
  const [folderStack, setFolderStack] = useState<string[]>([]);
  const [files, setFiles] = useState<FloatPhoneFile[]>([]);
  const [fileError, setFileError] = useState("");
  const [newItemName, setNewItemName] = useState("");
  const [newItemContent, setNewItemContent] = useState("");
  const [filePreview, setFilePreview] = useState<{ id: string; name: string; text: string } | null>(null);
  const [deviceInfo, setDeviceInfo] = useState<Record<string, unknown> | null>(null);
  const [installedApps, setInstalledApps] = useState<Array<Record<string, unknown>>>([]);
  const [networkInfo, setNetworkInfo] = useState<Record<string, unknown> | null>(null);
  const [soundInfo, setSoundInfo] = useState<Record<string, unknown> | null>(null);
  const [sensorInfo, setSensorInfo] = useState<Record<string, unknown> | null>(null);
  const [locationInfo, setLocationInfo] = useState<Record<string, unknown> | null>(null);
  const [usageStats, setUsageStats] = useState<{ apps?: Array<{ packageName: string; foregroundTimeMs: number; lastUsedAt: number }>; error?: string } | null>(null);
  const [devicePanelError, setDevicePanelError] = useState("");

  const refreshStatus = useCallback(() => {
    const next = isPhoneControlEnabled();
    setEnabled(next);
    setBatteryInfo(getPhoneBatteryInfo());
    setUsageAccess(hasPhoneUsageAccess());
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

  const refreshFolder = useCallback((targetId?: string) => {
    const root = getPhoneFolder();
    if (!root) {
      setFolderName("");
      setFolderId("");
      setFiles([]);
      return;
    }
    setFolderName(root.name);
    const id = targetId || root.id;
    const result = listPhoneFolder(id);
    if (!result.ok) {
      setFileError(result.error);
      setFiles([]);
      return;
    }
    setFileError("");
    setFolderId(id);
    setFiles(result.items);
  }, []);

  useEffect(() => {
    if (!inShell) return;
    const onResume = () => { setFolderStack([]); refreshFolder(); refreshStatus(); };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);
    refreshFolder();
    return () => {
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [inShell, refreshFolder, refreshStatus]);

  const openFolder = (item: FloatPhoneFile) => {
    if (!item.isDirectory) return;
    setFolderStack(stack => [...stack, folderId]);
    refreshFolder(item.id);
  };

  const goFolderBack = () => {
    const parent = folderStack[folderStack.length - 1];
    if (!parent) {
      const root = getPhoneFolder();
      if (root) refreshFolder(root.id);
      return;
    }
    setFolderStack(stack => stack.slice(0, -1));
    refreshFolder(parent);
  };

  const makeFolder = () => {
    if (!folderId || !newItemName.trim()) return;
    if (!createPhoneFolder(folderId, newItemName.trim())) {
      setFileError("创建文件夹失败");
      return;
    }
    setNewItemName("");
    refreshFolder(folderId);
  };

  const makeTextFile = () => {
    if (!folderId || !newItemName.trim()) return;
    const bytes = new TextEncoder().encode(newItemContent);
    let binary = "";
    bytes.forEach(byte => { binary += String.fromCharCode(byte); });
    if (!writePhoneFile(folderId, newItemName.trim(), "text/plain", btoa(binary))) {
      setFileError("写入文件失败，可能超过 20 MB 或文件夹不允许写入");
      return;
    }
    setNewItemName("");
    setNewItemContent("");
    refreshFolder(folderId);
  };

  const savePreviewFile = () => {
    if (!filePreview) return;
    const bytes = new TextEncoder().encode(filePreview.text);
    let binary = "";
    bytes.forEach(byte => { binary += String.fromCharCode(byte); });
    if (!overwritePhoneFile(filePreview.id, btoa(binary))) {
      setFileError("保存修改失败，文件可能只读或超过 20 MB");
      return;
    }
    setFileError("");
  };

  const previewFile = (item: FloatPhoneFile) => {
    const base64 = readPhoneFileBase64(item.id);
    if (!base64) {
      setFileError("无法读取该文件，或文件超过 20 MB");
      return;
    }
    try {
      const binary = atob(base64);
      const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      if (item.mimeType.startsWith("text/") || /\.(txt|md|json|csv|xml|html|css|js|log)$/i.test(item.name)) {
        setFilePreview({ id: item.id, name: item.name, text });
      } else {
        setFileError("文件已读取到 Float，但当前预览器只显示文本文件");
      }
    } catch {
      setFileError("文件解码失败");
    }
  };

  const refreshDevicePanels = () => {
    setDevicePanelError("");
    try {
      const device = getPhoneDeviceInfo();
      const apps = getPhoneInstalledApps();
      const network = getPhoneNetworkInfo();
      const sound = getPhoneSoundState();
      setDeviceInfo(device);
      setInstalledApps(Array.isArray(apps.apps) ? apps.apps as Array<Record<string, unknown>> : Array.isArray(apps.items) ? apps.items as Array<Record<string, unknown>> : []);
      setNetworkInfo(network);
      setSoundInfo(sound);
      if (usageAccess) setUsageStats(getPhoneAppUsageStats(7));
    } catch (error) {
      setDevicePanelError(error instanceof Error ? error.message : String(error));
    }
  };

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
        <div className="flex items-center gap-3">
          <BatteryCharging size={20} className="opacity-65" />
          <div className="min-w-0 flex-1">
            <h3 className="font-semibold">设备状态</h3>
            <p className="mt-1 text-xs opacity-65">
              {batteryInfo.available ? `电量 ${batteryInfo.percent ?? "--"}% · ${batteryInfo.charging ? "正在充电" : "未充电"}` : "电池信息暂不可用"}
            </p>
          </div>
          <button type="button" className="ui-btn ui-btn-outline" onClick={refreshStatus}>刷新</button>
        </div>
        {batteryInfo.available ? <p className="mt-2 text-xs opacity-55">电池温度 {batteryInfo.temperatureC ?? "--"}°C · 电压 {batteryInfo.voltageMv ?? "--"} mV</p> : null}
        <div className="mt-4 flex items-center gap-3">
          <Clock size={19} className="opacity-65" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">应用使用时间</p>
            <p className="mt-1 text-xs opacity-60">{usageAccess ? "已允许读取各应用前台使用时长" : "需要单独开启 Android 使用情况访问权限"}</p>
          </div>
          <span className="text-xs opacity-60">{usageAccess ? "已授权" : "未授权"}</span>
        </div>
        <button type="button" className="ui-btn ui-btn-outline mt-3 w-full" onClick={() => openPhoneUsageAccessSettings()}>
          <Settings2 size={15} /> {usageAccess ? "管理使用情况权限" : "授权应用使用时间"}
        </button>
        <p className="mt-2 text-xs leading-5 opacity-50">应用使用时间只统计前台时长。读取截图时还会逐次弹出确认，不会后台持续截屏。</p>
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

      <div className="rounded-2xl border p-4" style={{ borderColor: "var(--c-border)", background: "var(--c-card)" }}>
        <div className="flex items-center justify-between gap-3">
          <div><h3 className="font-semibold">设备信息与应用</h3><p className="mt-1 text-xs opacity-65">读取设备型号、系统版本、已安装应用和网络状态</p></div>
          <button type="button" className="ui-btn ui-btn-outline" onClick={refreshDevicePanels}><RefreshCw size={15}/>刷新</button>
        </div>
        {devicePanelError ? <p className="mt-2 text-xs text-red-500">{devicePanelError}</p> : null}
        {deviceInfo ? <pre className="mt-3 whitespace-pre-wrap break-all rounded-xl p-3 text-xs" style={{ background: "var(--c-bg-secondary)" }}>{JSON.stringify(deviceInfo, null, 2)}</pre> : <p className="mt-3 text-xs opacity-55">点击刷新读取设备信息。</p>}
        {networkInfo ? <div className="mt-3 rounded-xl p-3 text-xs" style={{ background: "var(--c-bg-secondary)" }}><b>网络状态</b><pre className="mt-2 whitespace-pre-wrap break-all">{JSON.stringify(networkInfo, null, 2)}</pre></div> : null}
        {installedApps.length > 0 ? <div className="mt-3"><p className="mb-2 text-sm font-medium">可启动应用（{installedApps.length}）</p><div className="flex flex-col gap-2">{installedApps.slice(0, 40).map((app, index) => {
          const packageName = String(app.packageName ?? app.package ?? "");
          const label = String(app.label ?? app.name ?? packageName);
          return <div key={packageName || index} className="flex items-center gap-2 rounded-xl px-3 py-2" style={{ background: "var(--c-bg-secondary)" }}><span className="min-w-0 flex-1 truncate text-sm">{label}</span><button type="button" disabled={!packageName} className="ui-btn ui-btn-outline" onClick={() => openPhoneApp(packageName)}>打开</button></div>;
        })}</div></div> : null}
      </div>

      <div className="rounded-2xl border p-4" style={{ borderColor: "var(--c-border)", background: "var(--c-card)" }}>
        <div className="flex items-center justify-between gap-3"><div><h3 className="font-semibold">声音与传感器</h3><p className="mt-1 text-xs opacity-65">读取铃声模式、勿扰状态和传感器数据</p></div><button type="button" className="ui-btn ui-btn-outline" onClick={() => setSoundInfo(getPhoneSoundState())}>刷新声音</button></div>
        {soundInfo ? <pre className="mt-3 whitespace-pre-wrap break-all rounded-xl p-3 text-xs" style={{ background: "var(--c-bg-secondary)" }}>{JSON.stringify(soundInfo, null, 2)}</pre> : null}
        <div className="mt-3 grid grid-cols-3 gap-2">{(["list", "light", "proximity", "motion", "direction", "steps"] as const).map(kind => <button key={kind} type="button" className="ui-btn ui-btn-outline text-xs" onClick={() => setSensorInfo(readPhoneSensor(kind))}>{({list:"传感器清单",light:"光线",proximity:"距离",motion:"运动",direction:"方向",steps:"计步"})[kind]}</button>)}</div>
        {sensorInfo ? <pre className="mt-3 whitespace-pre-wrap break-all rounded-xl p-3 text-xs" style={{ background: "var(--c-bg-secondary)" }}>{JSON.stringify(sensorInfo, null, 2)}</pre> : null}
        <button type="button" className="ui-btn ui-btn-outline mt-3 w-full" onClick={() => setLocationInfo(getPhoneLocation())}>读取当前位置（仅点击时请求）</button>
        {locationInfo ? <pre className="mt-2 whitespace-pre-wrap break-all rounded-xl p-3 text-xs" style={{ background: "var(--c-bg-secondary)" }}>{JSON.stringify(locationInfo, null, 2)}</pre> : null}
      </div>

      <div className="rounded-2xl border p-4" style={{ borderColor: "var(--c-border)", background: "var(--c-card)" }}>
        <div className="flex items-center justify-between gap-3"><div><h3 className="font-semibold">应用使用统计</h3><p className="mt-1 text-xs opacity-65">最近 7 天的前台使用时长</p></div><button type="button" className="ui-btn ui-btn-outline" disabled={!usageAccess} onClick={() => setUsageStats(getPhoneAppUsageStats(7))}>读取</button></div>
        {usageStats?.apps?.length ? <div className="mt-3 flex flex-col gap-2">{usageStats.apps.slice(0, 20).map(app => <div key={app.packageName} className="flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-xs" style={{ background: "var(--c-bg-secondary)" }}><span className="min-w-0 flex-1 truncate">{app.packageName}</span><b>{Math.round(app.foregroundTimeMs / 60000)} 分钟</b></div>)}</div> : <p className="mt-3 text-xs opacity-55">{usageAccess ? usageStats?.error || "点击读取查看统计。" : "先授权 Android 使用情况访问权限。"}</p>}
      </div>

      <div className="rounded-2xl border p-4" style={{ borderColor: "var(--c-border)", background: "var(--c-card)" }}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-semibold">手机文件夹</h3>
            <p className="mt-1 text-xs opacity-65">通过 Android 文件选择器授权指定目录</p>
          </div>
          <Folder size={20} className="opacity-60" />
        </div>
        <button type="button" className="ui-btn ui-btn-primary mt-3 w-full" onClick={() => choosePhoneFolder()}>
          <Folder size={16} /> {folderName ? "更换授权文件夹" : "选择要授权的文件夹"}
        </button>
        {folderName ? (
          <>
            <div className="mt-3 flex items-center justify-between gap-2">
              <div className="min-w-0 text-xs opacity-70">已授权：{folderName}</div>
              <div className="flex shrink-0 gap-1"><button type="button" className="ui-btn ui-btn-outline" onClick={() => refreshFolder()}>刷新</button><button type="button" className="ui-btn ui-btn-outline" onClick={() => { revokePhoneFolder(); setFolderName(""); setFolderId(""); setFiles([]); setFolderStack([]); }}>撤销</button></div>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className="ui-btn ui-btn-outline" onClick={goFolderBack} disabled={!folderStack.length && folderId === getPhoneFolder()?.id}>
                <ArrowLeft size={14} /> 上一级
              </button>
              <div className="mt-2 flex w-full flex-col gap-2">
                <input className="ui-input w-full" value={newItemName} onChange={event => setNewItemName(event.target.value)} placeholder="新文件夹名称 / 文本文件名" />
                <textarea className="ui-input w-full" rows={3} value={newItemContent} onChange={event => setNewItemContent(event.target.value)} placeholder="文本文件内容（创建文件夹时可留空）" />
                <div className="flex gap-2">
                  <button type="button" className="ui-btn ui-btn-outline flex-1" onClick={makeFolder} disabled={!newItemName.trim()}>
                    <FolderPlus size={14} /> 新建文件夹
                  </button>
                  <button type="button" className="ui-btn ui-btn-outline flex-1" onClick={makeTextFile} disabled={!newItemName.trim()}>
                    <FileText size={14} /> 写入文本
                  </button>
                </div>
              </div>
            </div>
            <div className="mt-3 flex flex-col gap-1">
              {files.map(item => (
                <button key={item.id} type="button" className="flex items-center gap-3 rounded-xl px-3 py-3 text-left"
                  style={{ background: "var(--c-bg-secondary)" }} onClick={() => item.isDirectory ? openFolder(item) : previewFile(item)}>
                  {item.isDirectory ? <Folder size={18} className="shrink-0 opacity-65" /> : <FileText size={18} className="shrink-0 opacity-65" />}
                  <span className="min-w-0 flex-1 truncate text-sm">{item.name}</span>
                  <span className="text-[10px] opacity-45">{item.isDirectory ? "打开" : "预览"}</span>
                </button>
              ))}
              {!files.length ? <p className="py-4 text-center text-xs opacity-50">这个文件夹暂时是空的</p> : null}
            </div>
          </>
        ) : null}
        {fileError ? <p className="mt-3 text-xs" style={{ color: "var(--c-danger)" }}>{fileError}</p> : null}
        {filePreview ? (
          <div className="mt-3 rounded-xl border p-3" style={{ borderColor: "var(--c-border)" }}>
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="truncate text-sm font-medium">{filePreview.name}</span>
              <button type="button" className="ui-btn ui-btn-outline" onClick={() => setFilePreview(null)}>关闭</button>
            </div>
            <textarea className="ui-input w-full font-mono text-xs" rows={10} value={filePreview.text}
              onChange={event => setFilePreview(current => current ? { ...current, text: event.target.value } : current)} />
            <button type="button" className="ui-btn ui-btn-primary mt-2 w-full" onClick={savePreviewFile}>
              保存文件修改
            </button>
          </div>
        ) : null}
      </div>

      <p className="px-1 text-xs leading-5 opacity-55">
        提醒：读取屏幕可能包含私人消息或其他敏感内容。Float 只在你主动读取或发起操作时使用这些信息；不要在公共场合展示读取结果。
      </p>
    </section>
  );
}
