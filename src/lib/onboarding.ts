/**
 * 首次运行向导完成状态（v0.10.0 第 7 批）。
 *
 * 真相在后端 SQLite `settings` 表的 `onboarding_completed` 键
 * （命令 `get_onboarding_completed` / `set_onboarding_completed`）；
 * 同时在 localStorage 写一份同名镜像 `onboarding_completed`，后端不可用
 * （浏览器预览 / 单测）时回退读取，避免向导反复弹出。
 */
import { invoke } from "@tauri-apps/api/core";

/** 后端 settings 表的键名，同时也是本地镜像键。 */
export const ONBOARDING_COMPLETED_KEY = "onboarding_completed";

function readMirror(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_COMPLETED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeMirror(done: boolean): void {
  try {
    if (done) localStorage.setItem(ONBOARDING_COMPLETED_KEY, "1");
    else localStorage.removeItem(ONBOARDING_COMPLETED_KEY);
  } catch {
    // localStorage 不可用：仅依赖后端
  }
}

/** 同步读取本地镜像（只作兜底；启动判断走 `fetchOnboardingCompleted`）。 */
export function localOnboardingCompleted(): boolean {
  return readMirror();
}

/**
 * 读取是否已完成向导：优先后端，失败回退本地镜像。
 * 后端成功返回时顺手刷新镜像，保证离线/异常时判断一致。
 */
export async function fetchOnboardingCompleted(): Promise<boolean> {
  try {
    const done = await invoke<boolean>("get_onboarding_completed");
    writeMirror(done === true);
    return done === true;
  } catch {
    return readMirror();
  }
}

/**
 * 写完成标记：先写镜像再落库。落库失败不抛错——本地镜像已确保本次
 * 会话后不再自动弹出，下次启动后端恢复时再以镜像结果覆盖。
 */
export async function markOnboardingCompleted(completed = true): Promise<void> {
  writeMirror(completed);
  try {
    await invoke("set_onboarding_completed", { completed });
  } catch {
    // 后端不可用：localStorage 镜像兜底
  }
}

/** 清空本地镜像（测试隔离用）。 */
export function clearOnboardingMirrorForTests(): void {
  writeMirror(false);
}
