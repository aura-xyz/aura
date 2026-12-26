import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("../lib/notices", () => ({
  notify: vi.fn(),
}));

vi.mock("../lib/pluginRegistry", () => ({
  refreshPlugins: vi.fn(async () => []),
}));

vi.mock("../lib/plugins", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/plugins")>();
  return {
    ...actual,
    listPluginMarket: vi.fn(),
    listPlugins: vi.fn(),
    inspectPlugin: vi.fn(),
    installPlugin: vi.fn(),
    uninstallPlugin: vi.fn(),
    setPluginEnabled: vi.fn(),
    reloadPlugins: vi.fn(),
    checkPluginUpdates: vi.fn(),
    listPluginSources: vi.fn(),
    addPluginSource: vi.fn(),
    removePluginSource: vi.fn(),
  };
});

import {
  addPluginSource,
  checkPluginUpdates,
  inspectPlugin,
  installPlugin,
  listPluginMarket,
  listPlugins,
  listPluginSources,
  setPluginEnabled,
  type PluginInspection,
  type PluginList,
  type PluginMarketItem,
  type PluginMarketList,
  type PluginSourceView,
  type PluginView,
} from "../lib/plugins";
import { refreshPlugins } from "../lib/pluginRegistry";
import PluginMarketPage from "./PluginMarketPage";

const OFFICIAL: PluginSourceView = {
  id: "official",
  label: "官方",
  repo: "https://github.com/aura-xyz/aura-plugin-registry",
  url: "https://raw.githubusercontent.com/aura-xyz/aura-plugin-registry/main/",
  removable: false,
  official: true,
};

const TEAM: PluginSourceView = {
  id: "github:https://raw.githubusercontent.com/team/plugins/HEAD/",
  label: "团队",
  repo: "https://github.com/team/plugins",
  url: "https://raw.githubusercontent.com/team/plugins/HEAD/",
  removable: true,
  official: false,
};

function marketItem(over: Partial<PluginMarketItem> = {}): PluginMarketItem {
  return {
    id: "plugin-market",
    name: "插件市场",
    description: "浏览、安装与更新插件",
    version: "1.0.0",
    minAppVersion: "0.9.0",
    changelog: "",
    author: "Aura",
    modes: ["code", "work"],
    permissions: ["plugin:install", "plugin:manage"],
    providerId: "official",
    providerLabel: "官方",
    repo: "https://github.com/aura-xyz/aura-plugin-registry",
    integrityVerified: true,
    installed: false,
    installedVersion: "",
    installedEnabled: false,
    dev: false,
    ...over,
  };
}

function marketList(over: Partial<PluginMarketList> = {}): PluginMarketList {
  return {
    items: [marketItem()],
    errors: [],
    sources: [OFFICIAL, TEAM],
    devBuild: false,
    ...over,
  };
}

function installedPlugin(over: Partial<PluginView> = {}): PluginView {
  return {
    id: "plugin-market",
    name: "插件市场",
    version: "1.0.0",
    description: "浏览、安装与更新插件",
    minAppVersion: "0.9.0",
    modes: ["code", "work"],
    permissions: ["plugin:install"],
    commands: [],
    settings: [],
    entry: "plugin-market",
    sidebar: { label: "插件市场", icon: "Store" },
    source: "official",
    path: "E:/data/plugins/market/plugin-market",
    enabled: true,
    installedAt: 0,
    updatedAt: 0,
    size: 2048,
    ...over,
  };
}

function pluginList(over: Partial<PluginList> = {}): PluginList {
  return {
    installed: [installedPlugin()],
    dev: [],
    devDir: "",
    devBuild: false,
    ...over,
  };
}

function inspection(over: Partial<PluginInspection> = {}): PluginInspection {
  return {
    id: "plugin-market",
    name: "插件市场",
    description: "浏览、安装与更新插件",
    version: "1.0.0",
    changelog: "",
    minAppVersion: "0.9.0",
    modes: ["code", "work"],
    permissions: ["plugin:install"],
    commands: [{ id: "open", label: "打开插件市场", action: "open-view" }],
    settings: [],
    sidebar: { label: "插件市场", icon: "Store" },
    entry: "plugin-market",
    providerId: "official",
    providerLabel: "官方",
    registry: "官方",
    integrityVerified: true,
    integrityNote: "已校验 sha256",
    alreadyInstalled: false,
    installedVersion: "",
    packageFiles: ["plugin.json"],
    bytes: 1024,
    audit: { findings: [], file_count: 1, total_bytes: 1024, has_scripts: false, scanned_files: 1 },
    dev: false,
    ...over,
  };
}

const mockMarket = vi.mocked(listPluginMarket);
const mockList = vi.mocked(listPlugins);
const mockInspect = vi.mocked(inspectPlugin);
const mockInstall = vi.mocked(installPlugin);
const mockSources = vi.mocked(listPluginSources);
const mockUpdates = vi.mocked(checkPluginUpdates);

beforeEach(() => {
  vi.clearAllMocks();
  mockMarket.mockResolvedValue(marketList());
  mockList.mockResolvedValue(pluginList({ installed: [] }));
  mockSources.mockResolvedValue([OFFICIAL, TEAM]);
});

async function mount() {
  render(<PluginMarketPage onClose={vi.fn()} />);
  await screen.findByText("插件市场", { selector: "h3" });
}

describe("插件市场 · 市场页签", () => {
  it("展示合并后的插件条目、权限与来源告警", async () => {
    mockMarket.mockResolvedValue(
      marketList({
        items: [
          marketItem(),
          marketItem({
            id: "notes-sync",
            name: "笔记同步",
            description: "把笔记同步到云端",
            providerId: TEAM.id,
            providerLabel: "团队",
            repo: TEAM.repo,
          }),
        ],
        errors: ["团队：插件清单格式不对"],
      }),
    );
    await mount();
    expect(screen.getByText("笔记同步")).toBeTruthy();
    expect(screen.getByText("部分来源未拉取到（不影响其它来源）：团队：插件清单格式不对")).toBeTruthy();
  });

  it("搜索框按名称/说明过滤条目", async () => {
    mockMarket.mockResolvedValue(
      marketList({
        items: [marketItem(), marketItem({ id: "notes-sync", name: "笔记同步", description: "云同步" })],
      }),
    );
    await mount();
    await userEvent.type(screen.getByLabelText("搜索插件"), "同步");
    expect(screen.queryByText("插件市场", { selector: "h3" })).toBeNull();
    expect(screen.getByText("笔记同步")).toBeTruthy();
  });

  it("安装走 inspect → 确认 → install(acceptRisky=false, update=false)", async () => {
    mockInspect.mockResolvedValue(inspection());
    mockInstall.mockResolvedValue({
      id: "plugin-market",
      name: "插件市场",
      version: "1.0.0",
      kept: [],
      high: 0,
      medium: 0,
      hasScripts: false,
      fileCount: 1,
      bytes: 1024,
      dev: false,
      updated: false,
    });
    await mount();

    await userEvent.click(screen.getByRole("button", { name: "安装" }));
    await screen.findByRole("dialog");
    expect(mockInspect).toHaveBeenCalledWith("plugin-market");
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/plugin:install：下载安装和更新插件/)).toBeTruthy();
    expect(within(dialog).getByText(/命令面板：打开插件市场/)).toBeTruthy();

    await userEvent.click(within(dialog).getByRole("button", { name: "安装" }));
    await waitFor(() =>
      expect(mockInstall).toHaveBeenCalledWith("plugin-market", false, false),
    );
    expect(refreshPlugins).toHaveBeenCalled();
  });

  it("高危项按钮改成「仍然安装」，确认后带 acceptRisky=true", async () => {
    mockInspect.mockResolvedValue(
      inspection({
        audit: {
          findings: [
            { severity: "high", rule: "exec", file: "run.py", line: 3, note: "调用外部命令", excerpt: "os.system" },
          ],
          file_count: 1,
          total_bytes: 1024,
          has_scripts: true,
          scanned_files: 1,
        },
      }),
    );
    mockInstall.mockResolvedValue({
      id: "plugin-market",
      name: "插件市场",
      version: "1.0.0",
      kept: [],
      high: 1,
      medium: 0,
      hasScripts: true,
      fileCount: 1,
      bytes: 1024,
      dev: false,
      updated: false,
    });
    await mount();

    await userEvent.click(screen.getByRole("button", { name: "安装" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/1 条高危内容/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "仍然安装" }));
    await waitFor(() =>
      expect(mockInstall).toHaveBeenCalledWith("plugin-market", true, false),
    );
  });

  it("已有新版本时主按钮显示「更新」", async () => {
    mockMarket.mockResolvedValue(
      marketList({
        items: [marketItem({ installed: true, installedVersion: "0.9.0", installedEnabled: true })],
      }),
    );
    await mount();
    expect(screen.getByRole("button", { name: "更新" })).toBeTruthy();
    expect(screen.getByText("可更新")).toBeTruthy();
  });

  it("全部来源失败时展示错误与重试入口", async () => {
    mockMarket.mockRejectedValueOnce(new Error("网络不可用"));
    render(<PluginMarketPage onClose={vi.fn()} />);
    expect(await screen.findByText(/获取失败：网络不可用/)).toBeTruthy();
    mockMarket.mockResolvedValue(marketList());
    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("插件市场", { selector: "h3" });
  });
});

describe("插件市场 · 已安装页签", () => {
  it("列出已安装插件并支持启停", async () => {
    mockList.mockResolvedValue(pluginList());
    await mount();
    await userEvent.click(screen.getByRole("tab", { name: /已安装/ }));
    expect(await screen.findByText("E:/data/plugins/market/plugin-market")).toBeTruthy();
    expect(screen.getByText(/入口渲染器/)).toBeTruthy();
    await userEvent.click(screen.getByRole("switch", { name: /禁用 插件市场/ }));
    await waitFor(() => expect(setPluginEnabled).toHaveBeenCalledWith("plugin-market", false));
  });

  it("检查更新显示当前/最新版本与更新日志，单条更新带 update=true", async () => {
    mockList.mockResolvedValue(pluginList());
    mockUpdates.mockResolvedValue({
      items: [
        {
          id: "plugin-market",
          name: "插件市场",
          currentVersion: "1.0.0",
          latestVersion: "1.1.0",
          changelog: "新增批量更新",
          updateAvailable: true,
          source: "official",
          error: "",
        },
      ],
      errors: [],
    });
    mockInspect.mockResolvedValue(
      inspection({ version: "1.1.0", alreadyInstalled: true, installedVersion: "1.0.0" }),
    );
    mockInstall.mockResolvedValue({
      id: "plugin-market",
      name: "插件市场",
      version: "1.1.0",
      kept: [],
      high: 0,
      medium: 0,
      hasScripts: false,
      fileCount: 1,
      bytes: 1024,
      dev: false,
      updated: true,
    });
    await mount();
    await userEvent.click(screen.getByRole("tab", { name: /已安装/ }));
    await userEvent.click(await screen.findByRole("button", { name: /检查更新/ }));
    expect(await screen.findByText(/有新版本：v1\.0\.0 → v1\.1\.0/)).toBeTruthy();
    expect(screen.getByText("新增批量更新")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "更新" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/将更新到 v1\.1\.0/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "更新" }));
    await waitFor(() =>
      expect(mockInstall).toHaveBeenCalledWith("plugin-market", false, true),
    );
  });

  it("没有已安装插件时给出补装提示", async () => {
    mockList.mockResolvedValue(pluginList({ installed: [] }));
    await mount();
    await userEvent.click(screen.getByRole("tab", { name: "已安装" }));
    expect(await screen.findByText(/还没有安装任何插件/)).toBeTruthy();
  });
});

describe("插件市场 · 来源页签", () => {
  it("官方源只读不可删，自定义源可移除", async () => {
    await mount();
    await userEvent.click(screen.getByRole("tab", { name: "来源" }));
    await screen.findByText("团队");
    expect(screen.queryByRole("button", { name: /移除来源 官方/ })).toBeNull();
    expect(screen.getByRole("button", { name: /移除来源 团队/ })).toBeTruthy();
  });

  it("添加自定义源后刷新来源列表", async () => {
    vi.mocked(addPluginSource).mockResolvedValue([OFFICIAL, TEAM]);
    await mount();
    await userEvent.click(screen.getByRole("tab", { name: "来源" }));
    const input = screen.getByLabelText("插件来源仓库地址");
    fireEvent.change(input, { target: { value: "github.com/team/plugins" } });
    await userEvent.click(screen.getByRole("button", { name: /添加来源/ }));
    await waitFor(() =>
      expect(addPluginSource).toHaveBeenCalledWith("github.com/team/plugins"),
    );
  });
});
