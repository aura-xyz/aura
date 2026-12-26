/**
 * 系统原生通知（v0.10.0 第 4 批）。
 *
 * 开关与「仅窗口不在前台时通知」策略在前端决策，真正发送交给 Rust 侧
 * `notify_native`（复用已初始化的 tauri-plugin-notification，Windows / Linux 同一路径）。
 * 发送失败只返回 false，不影响对话主流程。
 */
import { invoke } from "@tauri-apps/api/core";

export interface NotificationSettings {
  /** 任务完成时通知 */
  taskDone: boolean;
  /** 任务失败时通知 */
  taskFailed: boolean;
  /** 仅窗口不在前台时通知，避免当前操作被打断 */
  backgroundOnly: boolean;
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  taskDone: true,
  taskFailed: true,
  backgroundOnly: true,
};

const STORAGE_KEY = "aura.notifications.v1";

export type NotificationKind = "done" | "failed";

export function loadNotificationSettings(): NotificationSettings {
  if (typeof localStorage === "undefined") {
    return { ...DEFAULT_NOTIFICATION_SETTINGS };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_NOTIFICATION_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<NotificationSettings>;
    return {
      taskDone:
        typeof parsed.taskDone === "boolean"
          ? parsed.taskDone
          : DEFAULT_NOTIFICATION_SETTINGS.taskDone,
      taskFailed:
        typeof parsed.taskFailed === "boolean"
          ? parsed.taskFailed
          : DEFAULT_NOTIFICATION_SETTINGS.taskFailed,
      backgroundOnly:
        typeof parsed.backgroundOnly === "boolean"
          ? parsed.backgroundOnly
          : DEFAULT_NOTIFICATION_SETTINGS.backgroundOnly,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATION_SETTINGS };
  }
}

export function saveNotificationSettings(settings: NotificationSettings): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        taskDone: !!settings.taskDone,
        taskFailed: !!settings.taskFailed,
        backgroundOnly: !!settings.backgroundOnly,
      }),
    );
  } catch {
    // 写入失败只影响下次启动，不打断当前操作
  }
}

/** 纯判定：对应类型开关是否开启，以及「仅后台」是否抑制前台通知。 */
export function shouldNotifyTask(
  settings: NotificationSettings,
  kind: NotificationKind,
  foreground: boolean,
): boolean {
  const enabled = kind === "done" ? settings.taskDone : settings.taskFailed;
  if (!enabled) return false;
  if (settings.backgroundOnly && foreground) return false;
  return true;
}

/** 窗口是否处于前台可见状态。 */
export function isWindowForeground(): boolean {
  if (typeof document === "undefined") return true;
  if (
    typeof document.visibilityState === "string" &&
    document.visibilityState !== "visible"
  ) {
    return false;
  }
  if (typeof document.hasFocus === "function") return document.hasFocus();
  return true;
}

/** 调用 Rust 侧原生通知；测试可直接 mock @tauri-apps/api/core。 */
export async function sendNativeNotification(
  title: string,
  body: string,
): Promise<void> {
  await invoke("notify_native", { title, body });
}

export interface TaskNotificationInput {
  kind: NotificationKind;
  title: string;
  body: string;
  /** 可注入用于测试；缺省读取真实窗口状态 */
  foreground?: boolean;
  /** 可注入用于测试；缺省读取本地设置 */
  settings?: NotificationSettings;
}

/** 按开关/前台策略发送任务通知，返回是否真正发送。 */
export async function notifyTaskEvent(
  input: TaskNotificationInput,
): Promise<boolean> {
  const settings = input.settings ?? loadNotificationSettings();
  const foreground = input.foreground ?? isWindowForeground();
  if (!shouldNotifyTask(settings, input.kind, foreground)) return false;
  try {
    await sendNativeNotification(input.title, input.body);
    return true;
  } catch {
    return false;
  }
}
