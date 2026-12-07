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

type AndroidShellBridge = {
  getVersion?: () => string;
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
