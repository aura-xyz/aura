import { render, screen, waitFor } from "@testing-library/react";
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
    installPlugin: vi.fn(),
    setPluginEnabled: vi.fn(),
  };
});

import {
  installPlugin,
  listPlugins,
  setPluginEnabled,
  type PluginList,
} from "../lib/plugins";
import { refreshPlugins } from "../lib/pluginRegistry";
import {
  ONBOARDING_KEY,
  loadOnboarding,
  needsOnboarding,
  saveOnboarding,
} from "../lib/onboarding";
import OnboardingWizard from "./OnboardingWizard";

function pluginList(over: Partial<PluginList> = {}): PluginList {
  return { installed: [], dev: [], devDir: "", devBuild: false, ...over };
}

const mockList = vi.mocked(listPlugins);
const mockInstall = vi.mocked(installPlugin);

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  mockList.mockResolvedValue(pluginList());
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
});

describe("首次运行向导状态", () => {
  it("没有记录时需要弹向导；写入完成后不再需要", () => {
    expect(loadOnboarding()).toBeNull();
    expect(needsOnboarding()).toBe(true);
    saveOnboarding({ version: 1, done: true, enablePlugins: true });
    expect(needsOnboarding()).toBe(false);
    expect(loadOnboarding()).toMatchObject({ done: true, enablePlugins: true });
  });

  it("损坏的存储按未完成处理，不抛错", () => {
    localStorage.setItem(ONBOARDING_KEY, "{not json");
    expect(loadOnboarding()).toBeNull();
    expect(needsOnboarding()).toBe(true);
  });
});

describe("首次运行向导（占位）", () => {
  it("默认勾选并安装插件市场，保存选择后关闭", async () => {
    const onClose = vi.fn();
    render(<OnboardingWizard onClose={onClose} />);
    expect(screen.getByText("后续版本提供")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "完成并开始" }));
    await waitFor(() =>
      expect(mockInstall).toHaveBeenCalledWith("plugin-market", false, false),
    );
    expect(refreshPlugins).toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(loadOnboarding()).toMatchObject({ done: true, enablePlugins: true });
  });

  it("关闭开关后完成：不下载插件，可在设置里补装", async () => {
    const onClose = vi.fn();
    render(<OnboardingWizard onClose={onClose} />);
    await userEvent.click(screen.getByRole("switch", { name: "启用插件市场" }));
    await userEvent.click(screen.getByRole("button", { name: "完成并开始" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockInstall).not.toHaveBeenCalled();
    expect(refreshPlugins).not.toHaveBeenCalled();
    expect(loadOnboarding()).toMatchObject({ done: true, enablePlugins: false });
  });

  it("跳过：直接完成且不装任何插件", async () => {
    const onClose = vi.fn();
    render(<OnboardingWizard onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "跳过" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockInstall).not.toHaveBeenCalled();
    expect(loadOnboarding()).toMatchObject({ done: true, enablePlugins: false });
  });

  it("插件市场已安装但被禁用时只启用，不重复下载", async () => {
    mockList.mockResolvedValue(
      pluginList({
        installed: [
          {
            id: "plugin-market",
            name: "插件市场",
            version: "1.0.0",
            description: "",
            minAppVersion: "0.9.0",
            modes: ["code", "work"],
            permissions: [],
            commands: [],
            settings: [],
            entry: "plugin-market",
            sidebar: null,
            source: "official",
            path: "p",
            enabled: false,
            installedAt: 0,
            updatedAt: 0,
            size: 1,
          },
        ],
      }),
    );
    vi.mocked(setPluginEnabled).mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<OnboardingWizard onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "完成并开始" }));
    await waitFor(() =>
      expect(setPluginEnabled).toHaveBeenCalledWith("plugin-market", true),
    );
    expect(mockInstall).not.toHaveBeenCalled();
  });

  it("安装失败时展示原因且不关闭向导", async () => {
    mockInstall.mockRejectedValueOnce(new Error("下载超时"));
    const onClose = vi.fn();
    render(<OnboardingWizard onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "完成并开始" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("安装插件市场失败：下载超时");
    expect(onClose).not.toHaveBeenCalled();
  });
});
