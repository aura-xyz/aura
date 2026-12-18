/**
 * 应用模式：Aura Code / Aura Work。
 *
 * 与 `mode.ts`（会话的 Chat/Plan/Build 执行模式）不是同一层概念，故单独
 * 命名 `appMode`，避免和 `MODE_LABEL` 冲突。
 *
 * 现阶段两模式共用完全一样的界面与能力，切换只记录状态并更新品牌文本；
 * 后续真正分化时再把能力差异挂到这里，不要把分支散进组件。
 * 状态持久化在 localStorage，侧栏 / 首屏 / 关于页共享同一份订阅。
 */
import { useSyncExternalStore } from "react";

export type AppMode = "code" | "work";

export const APP_MODE_KEY = "aura-mode";

/** 应用模式对外显示名：侧栏标题、首屏标题、切换器都用它 */
export const APP_MODE_LABEL: Record<AppMode, string> = {
  code: "Aura Code",
  work: "Aura Work",
};

const listeners = new Set<() => void>();

let memory: AppMode | null = null;

export function getAppMode(): AppMode {
  if (memory) return memory;
  try {
    return localStorage.getItem(APP_MODE_KEY) === "work" ? "work" : "code";
  } catch {
    return "code";
  }
}

export function setAppMode(next: AppMode): void {
  memory = next;
  try {
    localStorage.setItem(APP_MODE_KEY, next);
  } catch {
    // 隐私模式等写不进 localStorage 的场景：保留内存态，界面仍可切
  }
  listeners.forEach((fn) => fn());
}

function subscribeAppMode(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useAppMode(): [AppMode, (next: AppMode) => void] {
  const mode = useSyncExternalStore(subscribeAppMode, getAppMode, getAppMode);
  return [mode, setAppMode];
}
