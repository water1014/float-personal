/**
 * Float Android phone bridge.
 *
 * Available only inside the official Float Android shell. The accessibility
 * service itself remains opt-in in Android Settings. Never assume a browser
 * has these capabilities.
 */
export type FloatScreenNode = {
  className: string;
  text: string;
  description: string;
  viewId: string;
  packageName: string;
  clickable: boolean;
  editable: boolean;
  scrollable: boolean;
  bounds: [number, number, number, number];
  depth: number;
};

export type FloatScreenSnapshot =
  | { available: false; reason: string }
  | { available: true; packageName: string; window: string; nodes: FloatScreenNode[] };

export type AndroidShellBridge = {
  getVersion?: () => string;
  getPushServerUrl?: () => string;
  configurePersonalPush?: (supabaseUrl: string, anonKey: string, serviceKey: string, userId: string) => boolean;
  clearPersonalPushConfig?: () => boolean;
  getPersonalPushStatus?: () => string;
  requestOpenCodeHttp?: (requestId: string, method: string, url: string, headersJson: string, body: string) => boolean;
  cancelNativeHttp?: (requestId: string) => void;
  getBatteryInfo?: () => string;
  getDeviceInfo?: () => string;
  getInstalledApps?: () => string;
  getNetworkInfo?: () => string;
  getSoundState?: () => string;
  setSoundState?: (mode: string, dnd: string, stream: string, level: number) => string;
  listSchedules?: (startMs: number, endMs: number) => string;
  addSchedule?: (title: string, description: string, startMs: number, endMs: number, location: string) => string;
  changeSchedule?: (eventId: number, title: string, description: string, startMs: number, endMs: number, location: string) => string;
  deleteSchedule?: (eventId: number) => string;
  listAlarms?: () => string;
  addAlarm?: (label: string, hour: number, minute: number, repeatDaysJson: string) => string;
  changeAlarm?: (id: string, label: string, hour: number, minute: number, repeatDaysJson: string, enabled: boolean) => string;
  deleteAlarm?: (id: string) => string;
  requestExactAlarmPermission?: () => boolean;
  getPhoneLocation?: () => string;
  readSensor?: (kind: string) => string;
  hasUsageAccess?: () => boolean;
  requestUsageAccess?: () => boolean;
  getAppUsageStats?: (days: number) => string;
  captureScreenOnce?: (requestId: string) => boolean;
  isAccessibilityEnabled?: () => boolean;
  openAccessibilitySettings?: () => void;
  getScreenSnapshot?: () => string;
  tap?: (x: number, y: number) => boolean;
  swipe?: (x1: number, y1: number, x2: number, y2: number, durationMs: number) => boolean;
  typeText?: (value: string) => boolean;
  globalAction?: (action: string) => boolean;
  launchApp?: (packageName: string) => boolean;
  openFolderPicker?: () => void;
  clearSelectedFolder?: () => void;
  getSelectedFolderId?: () => string;
  getSelectedFolderName?: () => string;
  listFolder?: (documentId: string) => string;
  readDocumentBase64?: (documentId: string) => string;
  createDocument?: (parentId: string, name: string, mimeType: string, base64Data: string) => boolean;
  overwriteDocument?: (documentId: string, base64Data: string) => boolean;
  createFolder?: (parentId: string, name: string) => boolean;
};

declare global {
  interface Window {
    AndroidShell?: AndroidShellBridge;
  }
}

export const isFloatAndroidShell = (): boolean =>
  typeof window !== "undefined" && typeof window.AndroidShell?.getVersion === "function";

export type FloatBatteryInfo = {
  available: boolean;
  level?: number;
  scale?: number;
  percent?: number;
  charging?: boolean;
  status?: number;
  plugged?: number;
  temperatureC?: number;
  voltageMv?: number;
};

export const getPhoneBatteryInfo = (): FloatBatteryInfo => {
  const raw = window.AndroidShell?.getBatteryInfo?.();
  if (!raw) return { available: false };
  try { return JSON.parse(raw) as FloatBatteryInfo; }
  catch { return { available: false }; }
};

export const hasPhoneUsageAccess = (): boolean =>
  window.AndroidShell?.hasUsageAccess?.() ?? false;

export const openPhoneUsageAccessSettings = (): boolean =>
  window.AndroidShell?.requestUsageAccess?.() ?? false;

export type FloatAppUsageStats = {
  ok: boolean;
  error?: string;
  days?: number;
  from?: number;
  to?: number;
  apps?: Array<{ packageName: string; foregroundTimeMs: number; lastUsedAt: number }>;
};

export const getPhoneAppUsageStats = (days = 1): FloatAppUsageStats => {
  const raw = window.AndroidShell?.getAppUsageStats?.(Math.max(1, Math.min(30, Math.floor(days))));
  if (!raw) return { ok: false, error: "not_android_shell" };
  try { return JSON.parse(raw) as FloatAppUsageStats; }
  catch { return { ok: false, error: "invalid_response" }; }
};

/** Request one screenshot. Android shows a native confirmation dialog for every capture. */
export const capturePhoneScreen = (): Promise<string> => new Promise((resolve, reject) => {
  const bridge = window.AndroidShell;
  if (!bridge?.captureScreenOnce) {
    reject(new Error("当前设备不支持屏幕截图"));
    return;
  }
  const requestId = `screen-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const timeout = window.setTimeout(() => {
    window.removeEventListener("float:native-screen-capture", onResult as EventListener);
    reject(new Error("等待屏幕截图确认超时"));
  }, 45000);
  const onResult = (event: Event) => {
    const detail = (event as CustomEvent<{
      requestId: string; dataBase64?: string | null; error?: string | null;
    }>).detail;
    if (!detail || detail.requestId !== requestId) return;
    window.clearTimeout(timeout);
    window.removeEventListener("float:native-screen-capture", onResult as EventListener);
    if (detail.error || !detail.dataBase64) reject(new Error(detail.error || "截图失败"));
    else resolve(detail.dataBase64);
  };
  window.addEventListener("float:native-screen-capture", onResult as EventListener);
  if (!bridge.captureScreenOnce(requestId)) {
    window.clearTimeout(timeout);
    window.removeEventListener("float:native-screen-capture", onResult as EventListener);
    reject(new Error("无法发起屏幕截图"));
  }
});

export const isPhoneControlEnabled = (): boolean =>
  typeof window !== "undefined" && Boolean(window.AndroidShell?.isAccessibilityEnabled?.());

export const openPhoneControlSettings = (): boolean => {
  const bridge = window.AndroidShell;
  if (!bridge?.openAccessibilitySettings) return false;
  bridge.openAccessibilitySettings();
  return true;
};

export const readPhoneScreen = (): FloatScreenSnapshot => {
  const raw = window.AndroidShell?.getScreenSnapshot?.();
  if (!raw) return { available: false, reason: "not_android_shell" };
  try {
    return JSON.parse(raw) as FloatScreenSnapshot;
  } catch {
    return { available: false, reason: "invalid_snapshot" };
  }
};

export const tapPhoneScreen = (x: number, y: number): boolean =>
  window.AndroidShell?.tap?.(Math.round(x), Math.round(y)) ?? false;

export const swipePhoneScreen = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs = 300,
): boolean => window.AndroidShell?.swipe?.(
  Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2),
  Math.max(80, Math.min(1500, Math.round(durationMs))),
) ?? false;

export const typeIntoPhone = (value: string): boolean =>
  window.AndroidShell?.typeText?.(value.slice(0, 4000)) ?? false;

export type PhoneGlobalAction = "back" | "home" | "recents" | "notifications" | "quick_settings" | "lock_screen";

export const performPhoneAction = (action: PhoneGlobalAction): boolean =>
  window.AndroidShell?.globalAction?.(action) ?? false;

export const openPhoneApp = (packageName: string): boolean => {
  if (!/^[A-Za-z0-9_.]+$/.test(packageName)) return false;
  return window.AndroidShell?.launchApp?.(packageName) ?? false;
};


export type FloatPhoneFile = {
  id: string;
  name: string;
  mimeType: string;
  isDirectory: boolean;
  size: number | null;
  modified: number | null;
};

export type FloatPhoneFolderListing =
  | { ok: true; parentId: string; items: FloatPhoneFile[] }
  | { ok: false; error: string };

export const choosePhoneFolder = (): boolean => {
  if (!window.AndroidShell?.openFolderPicker) return false;
  window.AndroidShell.openFolderPicker();
  return true;
};

export const getPhoneFolder = (): { id: string; name: string } | null => {
  const bridge = window.AndroidShell;
  const id = bridge?.getSelectedFolderId?.() || "";
  if (!id) return null;
  return { id, name: bridge?.getSelectedFolderName?.() || "已授权文件夹" };
};

export const listPhoneFolder = (documentId: string): FloatPhoneFolderListing => {
  const raw = window.AndroidShell?.listFolder?.(documentId);
  if (!raw) return { ok: false, error: "not_available" };
  try { return JSON.parse(raw) as FloatPhoneFolderListing; }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const readPhoneFileBase64 = (documentId: string): string =>
  window.AndroidShell?.readDocumentBase64?.(documentId) || "";

export const writePhoneFile = (
  parentId: string, name: string, mimeType: string, base64Data: string,
): boolean => window.AndroidShell?.createDocument?.(parentId, name, mimeType, base64Data) ?? false;

export const createPhoneFolder = (parentId: string, name: string): boolean =>
  window.AndroidShell?.createFolder?.(parentId, name) ?? false;

export const revokePhoneFolder = (): boolean => {
  if (!window.AndroidShell?.clearSelectedFolder) return false;
  window.AndroidShell.clearSelectedFolder();
  return true;
};

export const overwritePhoneFile = (documentId: string, base64Data: string): boolean =>
  window.AndroidShell?.overwriteDocument?.(documentId, base64Data) ?? false;


type PhoneBridgeResult = Record<string, unknown> & { ok?: boolean; error?: unknown };

export const listPhoneSchedules = (startMs = 0, endMs = 0): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.listSchedules?.(startMs, endMs) || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const addPhoneSchedule = (title: string, description: string, startMs: number, endMs: number, location = ""): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.addSchedule?.(title, description, startMs, endMs, location) || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const changePhoneSchedule = (eventId: number, title: string, description: string, startMs: number, endMs: number, location = ""): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.changeSchedule?.(eventId, title, description, startMs, endMs, location) || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const deletePhoneSchedule = (eventId: number): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.deleteSchedule?.(eventId) || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};
 
export const readPhoneSensor = (kind: "light" | "proximity" | "motion" | "direction" | "steps" | "list"): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.readSensor?.(kind) || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const getPhoneLocation = (): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.getPhoneLocation?.() || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const listPhoneAlarms = (): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.listAlarms?.() || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const addPhoneAlarm = (label: string, hour: number, minute: number, repeatDays: number[] = []): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.addAlarm?.(label, hour, minute, JSON.stringify(repeatDays)) || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const changePhoneAlarm = (id: string, label: string, hour: number, minute: number, repeatDays: number[] = [], enabled = true): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.changeAlarm?.(id, label, hour, minute, JSON.stringify(repeatDays), enabled) || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const deletePhoneAlarm = (id: string): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.deleteAlarm?.(id) || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const requestPhoneExactAlarmPermission = (): boolean =>
  window.AndroidShell?.requestExactAlarmPermission?.() ?? false;



export const getPhoneDeviceInfo = (): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.getDeviceInfo?.() || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const getPhoneInstalledApps = (): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.getInstalledApps?.() || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const getPhoneNetworkInfo = (): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.getNetworkInfo?.() || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const getPhoneSoundState = (): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.getSoundState?.() || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

export const setPhoneSoundState = (mode = "", dnd = "", stream = "", level = -1): PhoneBridgeResult => {
  try { return JSON.parse(window.AndroidShell?.setSoundState?.(mode, dnd, stream, level) || "{}"); }
  catch { return { ok: false, error: "invalid_response" }; }
};

/** Server endpoint configured into the native APK; empty in a normal browser. */
export const getFloatPushServerUrl = (): string => {
  if (typeof window === "undefined") return "";
  const value = window.AndroidShell?.getPushServerUrl?.() || "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.origin : "";
  } catch { return ""; }
};
