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
