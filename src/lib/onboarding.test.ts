import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import {
  ONBOARDING_COMPLETED_KEY,
  clearOnboardingMirrorForTests,
  fetchOnboardingCompleted,
  localOnboardingCompleted,
  markOnboardingCompleted,
} from "./onboarding";

const mockInvoke = vi.mocked(invoke);

beforeEach(() => {
  localStorage.clear();
  mockInvoke.mockReset();
});

describe("首次向导完成状态（后端 settings + 本地镜像）", () => {
  it("后端未完成 → false，且不写镜像", async () => {
    mockInvoke.mockResolvedValue(false);
    await expect(fetchOnboardingCompleted()).resolves.toBe(false);
    expect(mockInvoke).toHaveBeenCalledWith("get_onboarding_completed");
    expect(localStorage.getItem(ONBOARDING_COMPLETED_KEY)).toBeNull();
  });

  it("后端已完成 → true，并同步镜像", async () => {
    mockInvoke.mockResolvedValue(true);
    await expect(fetchOnboardingCompleted()).resolves.toBe(true);
    expect(localOnboardingCompleted()).toBe(true);
    expect(localStorage.getItem(ONBOARDING_COMPLETED_KEY)).toBe("1");
  });

  it("后端不可用时回退本地镜像（完成过就不再弹向导）", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("no tauri"));
    await expect(fetchOnboardingCompleted()).resolves.toBe(false);

    localStorage.setItem(ONBOARDING_COMPLETED_KEY, "1");
    mockInvoke.mockRejectedValueOnce(new Error("no tauri"));
    await expect(fetchOnboardingCompleted()).resolves.toBe(true);
  });

  it("mark 先写镜像再落库 onboarding_completed", async () => {
    mockInvoke.mockResolvedValue(undefined);
    await markOnboardingCompleted(true);
    expect(localStorage.getItem(ONBOARDING_COMPLETED_KEY)).toBe("1");
    expect(mockInvoke).toHaveBeenCalledWith("set_onboarding_completed", {
      completed: true,
    });
  });

  it("落库失败不抛错：镜像仍保留，避免下次启动反复弹", async () => {
    mockInvoke.mockRejectedValueOnce("db locked");
    await expect(markOnboardingCompleted(true)).resolves.toBeUndefined();
    expect(localOnboardingCompleted()).toBe(true);
    clearOnboardingMirrorForTests();
    expect(localOnboardingCompleted()).toBe(false);
  });

  it("取消完成会清掉镜像并写 completed=false", async () => {
    mockInvoke.mockResolvedValue(undefined);
    await markOnboardingCompleted(true);
    await markOnboardingCompleted(false);
    expect(localStorage.getItem(ONBOARDING_COMPLETED_KEY)).toBeNull();
    expect(mockInvoke).toHaveBeenLastCalledWith("set_onboarding_completed", {
      completed: false,
    });
  });
});
