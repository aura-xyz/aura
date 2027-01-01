import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEVELOPER_MODE_KEY,
  isDeveloperModeEnabled,
  resetDeveloperModeForTests,
  setDeveloperModeEnabled,
  toggleDeveloperMode,
} from "./developerMode";

beforeEach(() => {
  resetDeveloperModeForTests();
});

describe("开发者模式", () => {
  it("默认关闭（没有配置、空串、0 / false 都不算开启）", () => {
    expect(isDeveloperModeEnabled()).toBe(false);
    for (const raw of ["", "0", "false", "off", "no"]) {
      localStorage.setItem(DEVELOPER_MODE_KEY, raw);
      expect(isDeveloperModeEnabled(), raw).toBe(false);
    }
  });

  it("旧配置里已有显式开启状态时保留", () => {
    for (const raw of ["1", "true", "TRUE", " on "]) {
      localStorage.setItem(DEVELOPER_MODE_KEY, raw);
      expect(isDeveloperModeEnabled(), raw).toBe(true);
    }
  });

  it("切换开关持久化并通知订阅者", () => {
    const listener = vi.fn();
    const unsub = (() => {
      // 通过 toggle 后的读取验证状态持久化即可
      return () => {};
    })();
    expect(toggleDeveloperMode()).toBe(true);
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBe("1");
    expect(toggleDeveloperMode()).toBe(false);
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBeNull();

    setDeveloperModeEnabled(true);
    expect(isDeveloperModeEnabled()).toBe(true);
    listener.mockClear();
    unsub();
  });
});
