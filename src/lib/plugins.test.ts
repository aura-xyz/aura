import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

import { invoke } from "@tauri-apps/api/core";
import { setPluginEnabled, uninstallPlugin } from "./plugins";
import { appearanceStorageKey, saveAppearanceState, defaultAppearanceState, normalizeAppearanceConfig } from "./pluginAppearance";

const mockInvoke = vi.mocked(invoke);

const CONFIG = normalizeAppearanceConfig({
  presets: [{ id: "default", name: "默认" }],
  controls: [],
})!;

beforeEach(() => {
  localStorage.clear();
  mockInvoke.mockClear();
});

describe("插件卸载清理策略", () => {
  it("禁用保留本地外观设置；卸载后清掉外观设置与背景图片", async () => {
    const state = defaultAppearanceState(CONFIG);
    state.background.image = "data:image/png;base64,AAAA";
    saveAppearanceState("appearance-plus", state);

    await setPluginEnabled("appearance-plus", false);
    expect(mockInvoke).toHaveBeenCalledWith("set_plugin_enabled", {
      id: "appearance-plus",
      enabled: false,
    });
    expect(localStorage.getItem(appearanceStorageKey("appearance-plus"))).toBeTruthy();

    await uninstallPlugin("appearance-plus");
    expect(mockInvoke).toHaveBeenCalledWith("uninstall_plugin", {
      id: "appearance-plus",
    });
    expect(localStorage.getItem(appearanceStorageKey("appearance-plus"))).toBeNull();
  });
});
