import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PluginAppearancePanel from "./PluginAppearancePanel";
import PluginSettingPanel from "../pages/PluginSettingPanel";
import type { PluginRuntime } from "../lib/plugins";
import {
  appearanceStorageKey,
  clearPluginAppearance,
  type ThemeLike,
} from "../lib/pluginAppearance";

const CONFIG = {
  title: "外观增强",
  description: "插件提供的外观设置",
  presets: [
    { id: "default", name: "默认", description: "不覆盖" },
    {
      id: "soft",
      name: "柔和",
      description: "暖色纸感",
      tokens: {
        light: { "--bg-canvas": "#fbfaf8", "--text-primary": "#1f1a15" },
        dark: { "--bg-canvas": "#141210" },
      },
    },
    {
      id: "dark",
      name: "深色",
      description: "深色主题",
      theme: "dark",
      tokens: { dark: { "--bg-canvas": "#0b0d12" } },
    },
  ],
  background: {
    label: "背景",
    description: "选择纯色或上传图片",
    colors: ["#ffffff", "#f6f7fb"],
    image: {
      accept: ["image/png", "image/jpeg", "image/webp"],
      maxBytes: 16 * 1024,
      maxSide: 1920,
      maxOutputBytes: 50_000,
    },
  },
  controls: [
    {
      id: "radius",
      kind: "range",
      label: "圆角",
      description: "卡片圆角",
      min: 0,
      max: 24,
      step: 1,
      default: 16,
      unit: "px",
      token: "--ap-radius",
    },
    {
      id: "fontScale",
      kind: "range",
      label: "字号缩放",
      min: 0.85,
      max: 1.25,
      step: 0.05,
      default: 1,
      unit: "×",
      token: "--ap-font-scale",
    },
  ],
};

function runtime(over: Partial<PluginRuntime> = {}): PluginRuntime {
  return {
    id: "appearance-plus",
    name: "外观增强",
    version: "1.0.0",
    description: "插件说明",
    minAppVersion: "0.9.0",
    modes: ["code", "work"],
    permissions: ["appearance:override"],
    commands: [],
    settings: [
      {
        id: "appearance",
        label: "外观增强",
        icon: "Palette",
        order: 12,
        panel: "appearance",
      },
    ],
    entry: "appearance-plus",
    source: "official",
    styleSheets: [],
    appearanceConfig: CONFIG,
    ...over,
  };
}

function theme(over: Partial<ThemeLike> = {}): ThemeLike {
  return {
    resolved: "light",
    setTheme: vi.fn(),
    ...over,
  };
}

beforeEach(() => {
  localStorage.clear();
  clearPluginAppearance();
  document.documentElement.removeAttribute("style");
});

describe("PluginAppearancePanel 通用外观面板", () => {
  it("渲染插件下发的预设、背景与控件，初始为默认状态", () => {
    render(<PluginAppearancePanel runtime={runtime()} settingId="appearance" theme={theme()} />);
    expect(screen.getByRole("heading", { name: /外观增强/ })).toBeTruthy();
    const group = screen.getByRole("group", { name: "预设主题" });
    expect(group).toBeTruthy();
    for (const name of ["默认", "柔和", "深色"]) {
      expect(within(group).getByRole("button", { name: new RegExp(`^${name}`) })).toBeTruthy();
    }
    expect(screen.getByRole("slider", { name: "圆角" })).toHaveValue("16");
    expect(screen.getByTestId("appearance-value-radius").textContent).toBe("16px");
    expect(screen.getByTestId("appearance-value-fontScale").textContent).toBe("1×");
    expect(screen.getByRole("button", { name: "恢复默认" })).toBeDisabled();
    expect(document.documentElement.getAttribute("data-plugin-appearance")).toBe(
      "appearance-plus",
    );
    expect(document.documentElement.getAttribute("data-ap-preset")).toBe("default");
  });

  it("切换预设即时应用令牌并持久化；带 theme 的预设同步切换主题", async () => {
    const t = theme();
    render(<PluginAppearancePanel runtime={runtime()} settingId="appearance" theme={t} />);

    await userEvent.click(screen.getByRole("button", { name: /柔和/ }));
    expect(document.documentElement.getAttribute("data-ap-preset")).toBe("soft");
    expect(document.documentElement.style.getPropertyValue("--bg-canvas")).toBe(
      "#fbfaf8",
    );
    expect(
      JSON.parse(localStorage.getItem(appearanceStorageKey("appearance-plus"))!).preset,
    ).toBe("soft");

    await userEvent.click(screen.getByRole("button", { name: /深色/ }));
    expect(t.setTheme).toHaveBeenCalledWith("dark");
    expect(document.documentElement.getAttribute("data-ap-preset")).toBe("dark");
    // 当前 resolved 仍是 light：深色预设只提供 dark 令牌，不写入旧预设的浅色令牌
    expect(document.documentElement.style.getPropertyValue("--bg-canvas")).toBe("");
  });

  it("主题切换为暗色后按暗色令牌应用", async () => {
    const t = theme();
    const { rerender } = render(
      <PluginAppearancePanel runtime={runtime()} settingId="appearance" theme={t} />,
    );
    await userEvent.click(screen.getByRole("button", { name: /柔和/ }));
    expect(document.documentElement.style.getPropertyValue("--bg-canvas")).toBe(
      "#fbfaf8",
    );
    rerender(
      <PluginAppearancePanel
        runtime={runtime()}
        settingId="appearance"
        theme={theme({ resolved: "dark" })}
      />,
    );
    expect(document.documentElement.style.getPropertyValue("--bg-canvas")).toBe(
      "#141210",
    );
  });

  it("拖动高级外观控件即时更新变量与数值显示并持久化", async () => {
    render(<PluginAppearancePanel runtime={runtime()} settingId="appearance" theme={theme()} />);
    const radius = screen.getByRole("slider", { name: "圆角" });
    fireEvent.change(radius, { target: { value: "8" } });
    expect(document.documentElement.style.getPropertyValue("--ap-radius")).toBe("8px");
    expect(screen.getByTestId("appearance-value-radius").textContent).toBe("8px");
    expect(
      JSON.parse(localStorage.getItem(appearanceStorageKey("appearance-plus"))!).values
        .radius,
    ).toBe(8);

    const scale = screen.getByRole("slider", { name: "字号缩放" });
    fireEvent.change(scale, { target: { value: "1.1" } });
    expect(document.documentElement.style.getPropertyValue("--ap-font-scale")).toBe(
      "1.1",
    );
    expect(screen.getByTestId("appearance-value-fontScale").textContent).toBe("1.1×");
  });

  it("背景纯色可选择与恢复默认；恢复默认清空全部覆盖", async () => {
    render(<PluginAppearancePanel runtime={runtime()} settingId="appearance" theme={theme()} />);

    await userEvent.click(screen.getByRole("button", { name: "背景色 #f6f7fb" }));
    expect(document.documentElement.getAttribute("data-ap-has-color")).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--ap-bg-color")).toBe(
      "#f6f7fb",
    );
    await userEvent.click(screen.getByRole("button", { name: "默认背景" }));
    expect(document.documentElement.getAttribute("data-ap-has-color")).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--ap-bg-color")).toBe("");

    await userEvent.click(screen.getByRole("button", { name: "背景色 #f6f7fb" }));
    await userEvent.click(screen.getByRole("button", { name: /柔和/ }));
    fireEvent.change(screen.getByRole("slider", { name: "圆角" }), {
      target: { value: "4" },
    });
    const reset = screen.getByRole("button", { name: "恢复默认" });
    expect(reset).toBeEnabled();
    await userEvent.click(reset);

    expect(document.documentElement.getAttribute("data-ap-preset")).toBe("default");
    expect(document.documentElement.getAttribute("data-ap-has-color")).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--ap-bg-color")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--ap-radius")).toBe("16px");
    expect(screen.getByRole("button", { name: "恢复默认" })).toBeDisabled();
    expect(
      JSON.parse(localStorage.getItem(appearanceStorageKey("appearance-plus"))!),
    ).toMatchObject({
      preset: "default",
      background: { color: null, image: null },
      values: { radius: 16, fontScale: 1 },
    });
  });

  it("上传不支持/过大的图片给出可见错误且不改状态", async () => {
    render(<PluginAppearancePanel runtime={runtime()} settingId="appearance" theme={theme()} />);
    const input = screen.getByLabelText("上传背景图片");
    await userEvent.upload(
      input,
      new File(["gif"], "a.gif", { type: "image/gif" }),
      { applyAccept: false },
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("不支持的图片类型");

    const big = new File(["x".repeat(17 * 1024)], "big.png", { type: "image/png" });
    await userEvent.upload(input, big, { applyAccept: false });
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("图片过大");
    });
    expect(document.documentElement.getAttribute("data-ap-has-image")).toBeNull();
  });

  it("插件配置损坏时展示错误原因而不是崩溃", () => {
    render(
      <PluginAppearancePanel
        runtime={runtime({ appearanceConfig: { presets: [] } })}
        settingId="appearance"
        theme={theme()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("外观配置无效");
  });
});

describe("PluginSettingPanel 按声明路由", () => {
  it("panel=appearance 时渲染通用外观面板，普通声明仍展示插件信息", () => {
    const { unmount } = render(
      <PluginSettingPanel runtime={runtime()} settingId="appearance" theme={theme()} />,
    );
    expect(screen.getByText("预设主题")).toBeTruthy();
    unmount();

    render(
      <PluginSettingPanel
        runtime={runtime({
          appearanceConfig: null,
          settings: [{ id: "info", label: "插件信息" }],
        })}
        settingId="info"
        theme={theme()}
      />,
    );
    expect(screen.getByText("插件信息")).toBeTruthy();
    expect(screen.getByText("权限")).toBeTruthy();
  });
});
