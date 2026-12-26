/**
 * 启动界面偏好（v0.10.0 第 4 批）。
 *
 * `last`：恢复上次的工作区与会话（默认，延续既有行为）；
 * `new`：启动后直接打开一个空白新聊天（历史会话仍保留在侧栏，随时可切回）。
 */
export type StartupView = "last" | "new";

export const STARTUP_OPTIONS: { id: StartupView; label: string }[] = [
  { id: "last", label: "上次打开的项目" },
  { id: "new", label: "新聊天" },
];

const STORAGE_KEY = "aura.startup.view";

export function normalizeStartupView(value: unknown): StartupView {
  return value === "new" ? "new" : "last";
}

export function loadStartupView(): StartupView {
  if (typeof localStorage === "undefined") return "last";
  try {
    return normalizeStartupView(localStorage.getItem(STORAGE_KEY));
  } catch {
    return "last";
  }
}

export function saveStartupView(view: StartupView): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, normalizeStartupView(view));
  } catch {
    // 写入失败保留本次会话选择即可
  }
}
