import { beforeEach, describe, expect, it } from "vitest";
import {
  loadStartupView,
  normalizeStartupView,
  saveStartupView,
} from "./startup";

beforeEach(() => {
  localStorage.clear();
});

describe("启动界面偏好", () => {
  it("默认恢复上次打开的项目", () => {
    expect(loadStartupView()).toBe("last");
  });

  it("保存后读取到对应选项，非法值回落为 last", () => {
    saveStartupView("new");
    expect(loadStartupView()).toBe("new");
    expect(localStorage.getItem("aura.startup.view")).toBe("new");
    saveStartupView("last");
    expect(loadStartupView()).toBe("last");
    localStorage.setItem("aura.startup.view", "garbage");
    expect(loadStartupView()).toBe("last");
    expect(normalizeStartupView(undefined)).toBe("last");
    expect(normalizeStartupView("new")).toBe("new");
  });
});
