/**
 * 开发者模式（v0.10.0 体验修复）。
 *
 * 默认关闭；仅当本地存储里已有**显式开启**的值（`"1"` / `"true"` / `"on"`）
 * 时才视为开启，保留旧配置里用户主动打开的状态。通过关于页版本号连续
 * 点击 7 次切换；正式版开启后允许开发者工具快捷键。
 */
import { useSyncExternalStore } from "react";

export const DEVELOPER_MODE_KEY = "aura.developer.mode";
/** 关于页版本号连点次数阈值。 */
export const DEVELOPER_UNLOCK_CLICKS = 7;

const TRUTHY = new Set(["1", "true", "on", "yes"]);

const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => fn());
}

/** 是否开启开发者模式：缺省关闭，显式开启值保留。 */
export function isDeveloperModeEnabled(): boolean {
  try {
    const raw = localStorage.getItem(DEVELOPER_MODE_KEY);
    return raw !== null && TRUTHY.has(raw.trim().toLowerCase());
  } catch {
    return false;
  }
}

export function setDeveloperModeEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(DEVELOPER_MODE_KEY, "1");
    else localStorage.removeItem(DEVELOPER_MODE_KEY);
  } catch {
    // localStorage 不可用时仅在本次调用内生效不了，保持默认关闭语义
  }
  emit();
}

export function toggleDeveloperMode(): boolean {
  const next = !isDeveloperModeEnabled();
  setDeveloperModeEnabled(next);
  return next;
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** 订阅开发者模式状态（关于页展示开关状态用）。 */
export function useDeveloperMode(): boolean {
  return useSyncExternalStore(
    subscribe,
    isDeveloperModeEnabled,
    isDeveloperModeEnabled,
  );
}

/** 测试隔离：清空订阅并恢复默认关闭。 */
export function resetDeveloperModeForTests(): void {
  try {
    localStorage.removeItem(DEVELOPER_MODE_KEY);
  } catch {
    // ignore
  }
  listeners.clear();
}
