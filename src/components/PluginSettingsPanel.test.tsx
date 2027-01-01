import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({})) }));

import { invoke } from "@tauri-apps/api/core";
import PluginSettingsPanel from "./PluginSettingsPanel";
import PluginSettingPanel from "../pages/PluginSettingPanel";
import type { PluginRuntime } from "../lib/plugins";
import type { ThemeLike } from "../lib/pluginAppearance";

const mockInvoke = vi.mocked(invoke);

const SCHEMA = {
  title: "办公工具箱",
  description: "批量文档与周报设置",
  sections: [
    {
      title: "输出",
      fields: [
        {
          id: "format",
          kind: "select",
          label: "默认输出格式",
          description: "Markdown 或纯文本",
          options: [
            { value: "markdown", label: "Markdown" },
            { value: "text", label: "纯文本" },
          ],
          default: "markdown",
        },
        {
          id: "batchLimit",
          kind: "number",
          label: "批量文件上限",
          min: 1,
          max: 20,
          step: 1,
          default: 6,
        },
        {
          id: "autoWrite",
          kind: "boolean",
          label: "自动写入产物目录",
          default: true,
        },
        {
          id: "outputDir",
          kind: "text",
          label: "产物目录",
          default: "outputs",
          maxLength: 40,
        },
      ],
    },
  ],
};

function runtime(over: Partial<PluginRuntime> = {}): PluginRuntime {
  return {
    id: "office-toolkit",
    name: "办公工具箱",
    version: "1.0.0",
    description: "办公增强",
    minAppVersion: "0.9.0",
    modes: ["work"],
    permissions: ["tools:register", "workspace:write"],
    commands: [{ id: "open-settings", label: "打开办公工具箱设置", action: "open-settings" }],
    settings: [
      {
        id: "settings",
        label: "办公工具箱",
        icon: "Briefcase",
        order: 14,
        panel: "settings",
      },
    ],
    entry: "office-toolkit",
    source: "official",
    settingsSchemaConfig: SCHEMA,
    ...over,
  };
}

function stubInvoke(handlers: Record<string, (args?: unknown) => unknown>) {
  mockInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
    const fn = handlers[cmd];
    if (!fn) return {};
    return fn(args);
  });
}

beforeEach(() => {
  mockInvoke.mockReset();
});

describe("PluginSettingsPanel 通用设置表单", () => {
  it("读取已保存设置并按 schema 渲染字段", async () => {
    stubInvoke({
      get_plugin_settings: () => ({
        format: "text",
        batchLimit: 8,
        autoWrite: false,
      }),
    });
    render(<PluginSettingsPanel runtime={runtime()} settingId="settings" />);
    expect(screen.getByRole("heading", { name: /办公工具箱/ })).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "默认输出格式" })).toHaveTextContent(
        "纯文本",
      );
    });
    expect(screen.getByLabelText("批量文件上限")).toHaveValue(8);
    expect(
      screen.getByRole("switch", { name: "自动写入产物目录" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.getByLabelText("产物目录")).toHaveValue("outputs");
    expect(mockInvoke).toHaveBeenCalledWith("get_plugin_settings", {
      pluginId: "office-toolkit",
    });
  });

  it("修改字段即时保存到后端并带合法值", async () => {
    stubInvoke({
      get_plugin_settings: () => ({}),
      set_plugin_settings: () => undefined,
    });
    render(<PluginSettingsPanel runtime={runtime()} settingId="settings" />);
    await waitFor(() => expect(screen.queryByText("正在读取设置…")).toBeNull());

    await userEvent.click(screen.getByRole("combobox", { name: "默认输出格式" }));
    await userEvent.click(screen.getByRole("option", { name: "纯文本" }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_plugin_settings", {
        pluginId: "office-toolkit",
        settings: {
          format: "text",
          batchLimit: 6,
          autoWrite: true,
          outputDir: "outputs",
        },
      }),
    );
    await waitFor(() => expect(screen.getByText("已保存")).toBeTruthy());

    const limit = screen.getByLabelText("批量文件上限");
    fireEvent.change(limit, { target: { value: "25" } });
    await waitFor(() => {
      const call = mockInvoke.mock.calls.find(
        ([cmd, args]) =>
          cmd === "set_plugin_settings" &&
          (args as { settings: { batchLimit: number } }).settings.batchLimit === 20,
      );
      expect(call).toBeTruthy();
    });
    expect(limit).toHaveValue(20);

    await userEvent.click(screen.getByRole("switch", { name: "自动写入产物目录" }));
    await waitFor(() => {
      const last = mockInvoke.mock.calls
        .filter(([cmd]) => cmd === "set_plugin_settings")
        .at(-1)?.[1] as { settings: { autoWrite: boolean } };
      expect(last.settings.autoWrite).toBe(false);
    });
  });

  it("恢复默认写回全部默认值", async () => {
    stubInvoke({
      get_plugin_settings: () => ({ format: "text", batchLimit: 2, autoWrite: false }),
      set_plugin_settings: () => undefined,
    });
    render(<PluginSettingsPanel runtime={runtime()} settingId="settings" />);
    await waitFor(() => expect(screen.getByLabelText("批量文件上限")).toHaveValue(2));
    const reset = screen.getByRole("button", { name: "恢复默认" });
    expect(reset).toBeEnabled();
    await userEvent.click(reset);
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("set_plugin_settings", {
        pluginId: "office-toolkit",
        settings: {
          format: "markdown",
          batchLimit: 6,
          autoWrite: true,
          outputDir: "outputs",
        },
      }),
    );
  });

  it("读取/保存失败展示可读错误，不静默", async () => {
    stubInvoke({
      get_plugin_settings: () => {
        throw new Error("db locked");
      },
    });
    const { unmount } = render(
      <PluginSettingsPanel runtime={runtime()} settingId="settings" />,
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("读取设置失败：db locked"),
    );
    unmount();

    stubInvoke({
      get_plugin_settings: () => ({}),
      set_plugin_settings: () => {
        throw new Error("disk full");
      },
    });
    render(<PluginSettingsPanel runtime={runtime()} settingId="settings" />);
    await waitFor(() => expect(screen.getByLabelText("产物目录")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("产物目录"), {
      target: { value: "reports" },
    });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("保存失败：disk full"),
    );
  });

  it("配置损坏时展示错误原因而不是崩溃", () => {
    render(
      <PluginSettingsPanel
        runtime={runtime({ settingsSchemaConfig: { sections: [] } })}
        settingId="settings"
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("设置配置无效");
  });
});

describe("PluginSettingPanel panel=settings 路由", () => {
  it("声明 settings 面板时渲染通用设置表单", async () => {
    stubInvoke({ get_plugin_settings: () => ({}) });
    const theme: ThemeLike = { resolved: "light", setTheme: vi.fn() };
    render(
      <PluginSettingPanel
        runtime={runtime()}
        settingId="settings"
        theme={theme}
      />,
    );
    expect(await screen.findByLabelText("批量文件上限")).toBeTruthy();
    expect(screen.getByText("输出")).toBeTruthy();
  });
});
