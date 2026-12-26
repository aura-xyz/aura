/**
 * 首次运行向导状态（v0.10.0，占位版）。
 *
 * 本轮只记录「是否完成」与「是否选择启用插件」两个选择，后续版本的完整
 * 向导步骤（模型服务、工作区等）会复用同一份状态，不必迁移数据。
 */
export const ONBOARDING_KEY = "aura.onboarding.v1";

export interface OnboardingState {
  version: 1;
  /** 向导是否已结束（点了完成或跳过） */
  done: boolean;
  /** 用户在「插件」一步是否勾选了启用插件市场 */
  enablePlugins: boolean;
}

export const DEFAULT_ONBOARDING: OnboardingState = {
  version: 1,
  done: false,
  enablePlugins: false,
};

/** 读取状态；从未运行过向导（无存储）返回 null。 */
export function loadOnboarding(): OnboardingState | null {
  try {
    const raw = localStorage.getItem(ONBOARDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OnboardingState>;
    return {
      version: 1,
      done: parsed.done === true,
      enablePlugins: parsed.enablePlugins === true,
    };
  } catch {
    return null;
  }
}

export function saveOnboarding(state: OnboardingState): void {
  try {
    localStorage.setItem(ONBOARDING_KEY, JSON.stringify(state));
  } catch {
    // localStorage 不可用（隐私模式）：本次会话仍按完成处理，下次再问
  }
}

/** 是否需要弹出向导：没跑过，或跑完但还没标记完成。 */
export function needsOnboarding(): boolean {
  const s = loadOnboarding();
  return s === null || !s.done;
}

export function clearOnboarding(): void {
  try {
    localStorage.removeItem(ONBOARDING_KEY);
  } catch {
    // 忽略
  }
}
