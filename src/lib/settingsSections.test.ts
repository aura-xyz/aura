import { describe, expect, it } from "vitest";
import {
  registerSettingsSection,
  settingsSections,
} from "./settingsSections";

describe("设置分区注册表", () => {
  it("默认分区按 order 排列，外观在第一位", () => {
    const ids = settingsSections().map((s) => s.id);
    // 安全分区（v0.8.0 C43）、快捷键分区（v0.8.1）、通知与插件（v0.10.0）都按 order 插队
    expect(ids).toEqual([
      "appearance",
      "model",
      "shortcuts",
      "general",
      "notifications",
      "plugins",
      "security",
      "update",
      "about",
    ]);
  });

  it("新增分区按 order 插队，卸载后列表恢复", () => {
    const dispose = registerSettingsSection({ id: "demo", label: "示例", order: 25 });
    expect(settingsSections().map((s) => s.id)).toEqual([
      "appearance",
      "model",
      "demo",
      "shortcuts",
      "general",
      "notifications",
      "plugins",
      "security",
      "update",
      "about",
    ]);
    dispose();
    expect(settingsSections().map((s) => s.id)).not.toContain("demo");
  });

  it("同 id 重复注册报错，避免两个分区抢一个入口", () => {
    expect(() =>
      registerSettingsSection({ id: "appearance", label: "外观2", order: 99 }),
    ).toThrow(/已注册/);
  });

  it("插件分区是核心分区里固定的一项（未装市场也能补装）", () => {
    const plugins = settingsSections().find((s) => s.id === "plugins");
    expect(plugins).toMatchObject({ label: "插件", order: 33 });
  });
});
