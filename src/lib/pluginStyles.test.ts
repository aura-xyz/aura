import { beforeEach, describe, expect, it } from "vitest";
import { clearPluginStyles, isSafePluginCss, syncPluginStyles } from "./pluginStyles";
import type { PluginRuntime } from "./plugins";

function runtime(over: Partial<PluginRuntime> = {}): PluginRuntime {
  return {
    id: "appearance-plus",
    name: "外观增强",
    version: "1.0.0",
    description: "",
    minAppVersion: "0.9.0",
    modes: ["code", "work"],
    permissions: ["appearance:override"],
    commands: [],
    settings: [],
    entry: "appearance-plus",
    source: "official",
    styleSheets: [{ path: "theme.css", css: ":root { --ap-radius: 12px; }" }],
    appearanceConfig: null,
    ...over,
  };
}

beforeEach(() => {
  clearPluginStyles();
});

describe("插件样式注入", () => {
  it("启用插件的样式注入为 head 下 data-plugin-style 的 style 标签", () => {
    const applied = syncPluginStyles([runtime()]);
    expect(applied).toEqual(["appearance-plus"]);
    const style = document.head.querySelector('style[data-plugin-style="appearance-plus"]');
    expect(style).toBeTruthy();
    expect(style?.textContent).toContain("--ap-radius");
  });

  it("重复同步不产生重复标签，内容变化时原地更新", () => {
    syncPluginStyles([runtime()]);
    syncPluginStyles([runtime()]);
    expect(document.head.querySelectorAll("style[data-plugin-style]")).toHaveLength(1);

    syncPluginStyles([
      runtime({
        styleSheets: [{ path: "theme.css", css: ":root { --ap-radius: 6px; }" }],
      }),
    ]);
    const styles = document.head.querySelectorAll("style[data-plugin-style]");
    expect(styles).toHaveLength(1);
    expect(styles[0].textContent).toContain("--ap-radius: 6px");
  });

  it("插件被禁用 / 卸载后运行时列表里没有它，叠加样式立即移除", () => {
    syncPluginStyles([runtime()]);
    syncPluginStyles([runtime({ id: "other", styleSheets: [{ path: "a.css", css: ".x{}" }] })]);
    expect(
      document.head.querySelector('style[data-plugin-style="appearance-plus"]'),
    ).toBeNull();
    expect(document.head.querySelector('style[data-plugin-style="other"]')).toBeTruthy();
    syncPluginStyles([]);
    expect(document.head.querySelectorAll("style[data-plugin-style]")).toHaveLength(0);
  });

  it("多份样式拼接；不安全 CSS（外链 / @import / 表达式）被拒绝", () => {
    expect(isSafePluginCss("html[data-plugin] { color: var(--x, #fff); }")).toBe(true);
    expect(isSafePluginCss("@import 'a.css';")).toBe(false);
    expect(isSafePluginCss("body { background: url(x.png); }")).toBe(false);
    expect(isSafePluginCss("a { width: expression(1); }")).toBe(false);
    expect(isSafePluginCss("@font-face { font-family: x; }")).toBe(false);

    const applied = syncPluginStyles([
      runtime({
        styleSheets: [
          { path: "a.css", css: ".ok-a { color: red; }" },
          { path: "b.css", css: ".ok-b { color: blue; }" },
        ],
      }),
      runtime({
        id: "evil",
        styleSheets: [{ path: "x.css", css: "div { background: url(https://evil/x.png); }" }],
      }),
    ]);
    expect(applied).toEqual(["appearance-plus"]);
    const style = document.head.querySelector('style[data-plugin-style="appearance-plus"]');
    expect(style?.textContent).toContain(".ok-a");
    expect(style?.textContent).toContain(".ok-b");
    expect(document.head.querySelector('style[data-plugin-style="evil"]')).toBeNull();
  });
});
