import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/pluginRegistry", () => ({
  refreshPlugins: vi.fn(async () => []),
}));

vi.mock("../lib/plugins", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/plugins")>();
  return {
    ...actual,
    listPlugins: vi.fn(),
    getPluginDevDir: vi.fn(),
    setPluginDevDir: vi.fn(),
    installPlugin: vi.fn(),
    uninstallPlugin: vi.fn(),
    setPluginEnabled: vi.fn(),
    reloadPlugins: vi.fn(),
  };
});

import {
  MARKET_PLUGIN_ID,
  getPluginDevDir,
  installPlugin,
  listPlugins,
  reloadPlugins,
  setPluginDevDir,
  setPluginEnabled,
  uninstallPlugin,
  type PluginDevDirView,
  type PluginList,
  type PluginView,
} from "../lib/plugins";
import { refreshPlugins } from "../lib/pluginRegistry";
import PluginsSettingsSection from "./PluginsSettingsSection";

function plugin(over: Partial<PluginView> = {}): PluginView {
  return {
    id: "plugin-market",
    name: "插件市场",
    version: "1.0.0",
    description: "浏览、安装与更新插件",
    minAppVersion: "0.9.0",
    modes: ["code", "work"],
    permissions: ["plugin:install", "plugin:manage"],
    commands: [],
    settings: [],
    entry: "plugin-market",
    sidebar: { label: "插件市场", icon: "Store" },
    source: "official",
    path: "E:/data/plugins/market/plugin-market",
    enabled: true,
    installedAt: 0,
    updatedAt: 0,
    size: 4096,
    ...over,
  };
}

function list(over: Partial<PluginList> = {}): PluginList {
  return { installed: [], dev: [], devDir: "", devBuild: false, ...over };
}

const DEV_DIR: PluginDevDirView = {
  path: "E:/aura/aura-plugin-registry/plugins",
  defaultPath: "E:/aura/aura-plugin-registry/plugins",
  devBuild: true,
};

const mockList = vi.mocked(listPlugins);
const mockDevDir = vi.mocked(getPluginDevDir);
const mockSetDevDir = vi.mocked(setPluginDevDir);
const mockInstall = vi.mocked(installPlugin);

beforeEach(() => {
  vi.clearAllMocks();
  mockDevDir.mockResolvedValue({ ...DEV_DIR, devBuild: false });
});

describe("设置 → 插件（补装入口）", () => {
  it("未安装时显示插件市场简介与安装按钮，点击即下载安装并刷新入口", async () => {
    mockList.mockResolvedValueOnce(list()).mockResolvedValueOnce(list({ installed: [plugin()] }));
    mockInstall.mockResolvedValue({
      id: MARKET_PLUGIN_ID,
      name: "插件市场",
      version: "1.0.0",
      kept: [],
      high: 0,
      medium: 0,
      hasScripts: false,
      fileCount: 1,
      bytes: 4096,
      dev: false,
      updated: false,
    });

    render(<PluginsSettingsSection />);
    const btn = await screen.findByRole("button", { name: "安装插件市场" });
    await userEvent.click(btn);

    await waitFor(() => expect(mockInstall).toHaveBeenCalledWith("plugin-market", false, false));
    expect(refreshPlugins).toHaveBeenCalled();
    expect(await screen.findByText("已启用")).toBeTruthy();
  });

  it("已安装时展示版本/来源/权限，可打开市场、启停、重载与卸载", async () => {
    mockList.mockResolvedValue(list({ installed: [plugin()] }));
    vi.mocked(uninstallPlugin).mockResolvedValue(undefined);
    vi.mocked(setPluginEnabled).mockResolvedValue(undefined);
    vi.mocked(reloadPlugins).mockResolvedValue(1);
    const onOpenPlugin = vi.fn();
    render(<PluginsSettingsSection onOpenPlugin={onOpenPlugin} />);

    await screen.findByRole("button", { name: /打开插件市场/ });
    expect(screen.getByText("v1.0.0")).toBeTruthy();
    expect(screen.getByText("4.0 KB")).toBeTruthy();
    expect(screen.getByText(/plugin:install：下载安装和更新插件/)).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: /打开插件市场/ }));
    expect(onOpenPlugin).toHaveBeenCalledWith("plugin-market");

    await userEvent.click(screen.getByRole("switch", { name: "启用插件市场" }));
    await waitFor(() => expect(setPluginEnabled).toHaveBeenCalledWith("plugin-market", false));
    expect(refreshPlugins).toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: /重载/ }));
    await waitFor(() => expect(reloadPlugins).toHaveBeenCalled());

    await userEvent.click(screen.getByRole("button", { name: /卸载/ }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "卸载" }));
    await waitFor(() => expect(uninstallPlugin).toHaveBeenCalledWith("plugin-market"));
  });

  it("未安装时「打开插件市场」按钮不出现", async () => {
    mockList.mockResolvedValue(list());
    const onOpenPlugin = vi.fn();
    render(<PluginsSettingsSection onOpenPlugin={onOpenPlugin} />);
    await screen.findByRole("button", { name: "安装插件市场" });
    expect(screen.queryByRole("button", { name: /打开插件市场/ })).toBeNull();
  });

  it("开发构建显示本地开发插件目录，可保存目录并登记本地插件", async () => {
    mockDevDir.mockResolvedValue(DEV_DIR);
    mockList.mockResolvedValue(
      list({
        devBuild: true,
        devDir: DEV_DIR.path,
        dev: [
          {
            id: "local-demo",
            name: "本地示例",
            version: "0.1.0",
            description: "本地开发的插件",
            modes: ["code"],
            permissions: [],
            path: "E:/aura/aura-plugin-registry/plugins/local-demo",
            installed: false,
          },
        ],
      }),
    );
    mockSetDevDir.mockResolvedValue({
      path: "E:/dev/plugins",
      defaultPath: DEV_DIR.defaultPath,
      devBuild: true,
    });
    mockInstall.mockResolvedValue({
      id: "local-demo",
      name: "本地示例",
      version: "0.1.0",
      kept: [],
      high: 0,
      medium: 0,
      hasScripts: false,
      fileCount: 1,
      bytes: 100,
      dev: true,
      updated: false,
    });

    render(<PluginsSettingsSection />);
    expect(await screen.findByText("本地开发插件（仅开发构建）")).toBeTruthy();
    expect(screen.getByText("本地示例")).toBeTruthy();

    const input = screen.getByLabelText("本地插件目录");
    await userEvent.clear(input);
    await userEvent.type(input, "E:/dev/plugins");
    await userEvent.click(screen.getByRole("button", { name: "保存目录" }));
    await waitFor(() => expect(mockSetDevDir).toHaveBeenCalledWith("E:/dev/plugins"));

    await userEvent.click(screen.getByRole("button", { name: "登记启用" }));
    await waitFor(() => expect(mockInstall).toHaveBeenCalledWith("local-demo", false, false));
  });

  it("正式构建不显示本地开发插件目录区", async () => {
    mockList.mockResolvedValue(list({ devBuild: false }));
    render(<PluginsSettingsSection />);
    await screen.findByRole("button", { name: "安装插件市场" });
    expect(screen.queryByText("本地开发插件（仅开发构建）")).toBeNull();
  });
});
