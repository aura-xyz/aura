import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

const storeMocks = vi.hoisted(() => ({
  refreshModels: vi.fn(async () => {}),
  setModel: vi.fn(async () => {}),
}));
vi.mock("../store", () => ({ useStore: () => storeMocks }));

vi.mock("../lib/pluginRegistry", () => ({
  refreshPlugins: vi.fn(async () => []),
}));

vi.mock("../lib/onboarding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/onboarding")>();
  return {
    ...actual,
    markOnboardingCompleted: vi.fn(async () => {}),
  };
});

vi.mock("../lib/avatar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/avatar")>();
  return { ...actual, compressAvatar: vi.fn() };
});

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    getProviders: vi.fn(),
    setProviders: vi.fn(),
    refreshProviderModels: vi.fn(),
    getModels: vi.fn(),
    getProviderStatuses: vi.fn(),
  };
});

vi.mock("../lib/plugins", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/plugins")>();
  return {
    ...actual,
    listPlugins: vi.fn(),
    installPlugin: vi.fn(),
    setPluginEnabled: vi.fn(),
  };
});

import type { useTheme } from "../hooks/useTheme";
import type { ProviderConfig, ModelInfo } from "../lib/api";
import {
  getModels,
  getProviderStatuses,
  getProviders,
  refreshProviderModels,
  setProviders,
} from "../lib/api";
import { compressAvatar } from "../lib/avatar";
import { markOnboardingCompleted } from "../lib/onboarding";
import { loadProfile, resetProfileForTests } from "../lib/profile";
import { refreshPlugins } from "../lib/pluginRegistry";
import {
  installPlugin,
  listPlugins,
  setPluginEnabled,
  type PluginInstallSummary,
  type PluginList,
} from "../lib/plugins";
import OnboardingWizard from "./OnboardingWizard";

type ThemeApi = ReturnType<typeof useTheme>;

function fakeTheme(): { api: ThemeApi; setTheme: ReturnType<typeof vi.fn> } {
  const setTheme = vi.fn();
  const api = { theme: "light", setTheme } as unknown as ThemeApi;
  return { api, setTheme };
}

const DEFAULT_PROVIDER: ProviderConfig = {
  id: "openrouter",
  preset: "openrouter",
  kind: "openrouter",
  name: "OpenRouter",
  base_url: "https://openrouter.ai/api/v1",
  api_key: "",
  headers: {},
  models_path: null,
  deployment: null,
  api_version: null,
  enabled: true,
};

function emptyList(over: Partial<PluginList> = {}): PluginList {
  return { installed: [], dev: [], devDir: "", devBuild: false, ...over };
}

const SUMMARY: PluginInstallSummary = {
  id: "plugin-market",
  name: "插件市场",
  version: "1.0.0",
  kept: [],
  high: 0,
  medium: 0,
  hasScripts: false,
  fileCount: 2,
  bytes: 1024,
  dev: false,
  updated: false,
};

const mockGetProviders = vi.mocked(getProviders);
const mockSetProviders = vi.mocked(setProviders);
const mockRefreshProviderModels = vi.mocked(refreshProviderModels);
const mockGetModels = vi.mocked(getModels);
const mockStatuses = vi.mocked(getProviderStatuses);
const mockListPlugins = vi.mocked(listPlugins);
const mockInstall = vi.mocked(installPlugin);

beforeEach(() => {
  localStorage.clear();
  resetProfileForTests();
  vi.clearAllMocks();
  mockGetProviders.mockResolvedValue([{ ...DEFAULT_PROVIDER }]);
  mockSetProviders.mockResolvedValue(undefined);
  mockRefreshProviderModels.mockResolvedValue(3);
  mockGetModels.mockResolvedValue([]);
  mockStatuses.mockResolvedValue([]);
  mockListPlugins.mockResolvedValue(emptyList());
  mockInstall.mockResolvedValue({ ...SUMMARY });
});

async function nextStep() {
  await userEvent.click(screen.getByRole("button", { name: /下一步/ }));
}

describe("首次运行向导 · 五步流程", () => {
  it("欢迎 → 模型 → 插件（真实安装链路）→ 外观 → 结束；进入 Aura 标记完成", async () => {
    const { api, setTheme } = fakeTheme();
    const onClose = vi.fn();
    render(<OnboardingWizard theme={api} onClose={onClose} />);

    // 1 欢迎
    expect(screen.getByText("欢迎使用 Aura")).toBeTruthy();
    expect(screen.getByText(/1 \/ 5 · 欢迎/)).toBeTruthy();
    expect((screen.getByLabelText("昵称") as HTMLInputElement).value).toBe("Aura 用户");

    await userEvent.click(screen.getByRole("button", { name: /Aura Work/ }));
    expect(localStorage.getItem("aura-mode")).toBe("work");

    // 2 模型（不做配置直接下一步）
    await nextStep();
    expect(screen.getByText("配置模型服务")).toBeTruthy();
    expect(screen.getByText(/2 \/ 5 · 模型服务/)).toBeTruthy();

    // 3 插件：勾选后点「安装插件市场」走真实安装链路
    await nextStep();
    expect(screen.getByText("启用插件市场", { selector: "h3" })).toBeTruthy();
    expect(mockInstall).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "安装插件市场" }));
    await waitFor(() =>
      expect(mockInstall).toHaveBeenCalledWith("plugin-market", false, false),
    );
    expect(await screen.findByText(/已安装并启用「插件市场」 v1\.0\.0/)).toBeTruthy();
    expect(refreshPlugins).toHaveBeenCalled();

    // 4 外观
    await nextStep();
    expect(screen.getByText("选择外观")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /深色/ }));
    expect(setTheme).toHaveBeenCalledWith("dark");

    // 5 结束
    await nextStep();
    expect(screen.getByText(/5 \/ 5 · 完成/)).toBeTruthy();
    expect(screen.getByText("Hi，Aura 用户")).toBeTruthy();
    expect(screen.getByText("Aura Work")).toBeTruthy();
    expect(screen.getByText("稍后配置（设置 → 模型服务）")).toBeTruthy();
    expect(screen.getByText("已安装 v1.0.0")).toBeTruthy();
    expect(screen.getByText("浅色")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "进入 Aura" }));
    await waitFor(() => expect(markOnboardingCompleted).toHaveBeenCalledWith(true));
    expect(onClose).toHaveBeenCalled();
    expect(loadProfile().nickname).toBe("Aura 用户");
  });

  it("上一步保留已选内容；昵称与头像上传后保存到本地资料", async () => {
    vi.mocked(compressAvatar).mockResolvedValue("data:image/webp;base64,AAA");
    const { api } = fakeTheme();
    render(<OnboardingWizard theme={api} onClose={vi.fn()} />);

    await userEvent.clear(screen.getByLabelText("昵称"));
    await userEvent.type(screen.getByLabelText("昵称"), "小明");
    const file = new File(["x"], "a.png", { type: "image/png" });
    await userEvent.upload(screen.getByLabelText("上传头像文件"), file);
    await waitFor(() => expect(compressAvatar).toHaveBeenCalledWith(file));
    expect(await screen.findByAltText("小明 的头像")).toBeTruthy();

    // 上一步：到第 2 步再退回，昵称不丢
    await nextStep();
    expect(screen.getByText("配置模型服务")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /上一步/ }));
    expect((screen.getByLabelText("昵称") as HTMLInputElement).value).toBe("小明");

    // 恢复默认头像
    await userEvent.click(screen.getByRole("button", { name: "恢复默认头像" }));
    expect(screen.queryByAltText("小明 的头像")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "跳过" }));
    await waitFor(() => expect(markOnboardingCompleted).toHaveBeenCalledWith(true));
    expect(loadProfile()).toMatchObject({ nickname: "小明", avatar: null });
  });

  it("头像处理失败显示原因，不写入资料", async () => {
    vi.mocked(compressAvatar).mockRejectedValueOnce(new Error("图片不能超过 5MB"));
    const { api } = fakeTheme();
    render(<OnboardingWizard theme={api} onClose={vi.fn()} />);
    const file = new File(["x"], "big.png", { type: "image/png" });
    await userEvent.upload(screen.getByLabelText("上传头像文件"), file);
    expect((await screen.findByRole("alert")).textContent).toContain("图片不能超过 5MB");
  });

  it("关闭按钮的出口同样记为完成（不再自动弹出）", async () => {
    const { api } = fakeTheme();
    const onClose = vi.fn();
    render(<OnboardingWizard theme={api} onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "关闭向导" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(markOnboardingCompleted).toHaveBeenCalledWith(true);
  });
});

describe("首次运行向导 · 模型配置", () => {
  it("云厂商：保存供应商、拉模型、选中并测试连通性", async () => {
    mockGetModels.mockResolvedValue([
      {
        key: "deepseek:deepseek-chat",
        id: "deepseek-chat",
        provider: "deepseek",
        provider_name: "DeepSeek 深度求索",
        label: "DeepSeek Chat",
        pinned: false,
        context_limit: 64000,
      } as unknown as ModelInfo,
    ]);
    mockStatuses.mockResolvedValue([
      { id: "deepseek", ok: true, latency_ms: 120, message: "ok" },
    ]);
    const { api } = fakeTheme();
    render(<OnboardingWizard theme={api} onClose={vi.fn()} />);
    await nextStep(); // → 模型

    await userEvent.type(screen.getByLabelText("API Key"), "sk-test");
    await userEvent.click(screen.getByRole("button", { name: "保存并测试连接" }));

    await waitFor(() => expect(mockSetProviders).toHaveBeenCalled());
    const saved = mockSetProviders.mock.calls[0][0];
    expect(saved.find((p) => p.id === "openrouter")).toBeTruthy();
    const ds = saved.find((p) => p.id === "deepseek");
    expect(ds).toMatchObject({
      preset: "deepseek",
      kind: "openai",
      base_url: "https://api.deepseek.com",
      api_key: "sk-test",
      models_path: "/models",
      enabled: true,
    });
    expect(mockRefreshProviderModels).toHaveBeenCalledWith("deepseek");
    expect(storeMocks.refreshModels).toHaveBeenCalled();
    await waitFor(() =>
      expect(storeMocks.setModel).toHaveBeenCalledWith("deepseek:deepseek-chat"),
    );
    expect(await screen.findByText(/连接正常 · 120ms/)).toBeTruthy();

    // 结束时摘要显示已连接（取消插件勾选以快速通过插件步）
    await nextStep(); // → 插件
    await userEvent.click(screen.getByRole("switch", { name: "启用插件市场" }));
    await nextStep(); // → 外观
    await nextStep(); // → 结束
    expect(screen.getByText("已连接 DeepSeek 深度求索")).toBeTruthy();
  });

  it("连通性失败给出原因，仍可继续下一步（不阻断）", async () => {
    mockStatuses.mockResolvedValue([
      { id: "deepseek", ok: false, latency_ms: 0, message: "401 未授权" },
    ]);
    const { api } = fakeTheme();
    render(<OnboardingWizard theme={api} onClose={vi.fn()} />);
    await nextStep();
    await userEvent.type(screen.getByLabelText("API Key"), "sk-bad");
    await userEvent.click(screen.getByRole("button", { name: "保存并测试连接" }));
    const msg = await screen.findByText(/401 未授权/);
    expect(msg.textContent).toContain("可跳过，稍后在设置里调整");
    expect(screen.getByRole("button", { name: /下一步/ })).toBeEnabled();
  });

  it("未填 API Key 直接保存会提示，不调用保存", async () => {
    const { api } = fakeTheme();
    render(<OnboardingWizard theme={api} onClose={vi.fn()} />);
    await nextStep();
    await userEvent.click(screen.getByRole("button", { name: "保存并测试连接" }));
    expect(screen.getByRole("alert").textContent).toContain("请先填入 API Key");
    expect(mockSetProviders).not.toHaveBeenCalled();
  });

  it("本地端点：默认地址可改，无需 Key 也能保存测试", async () => {
    mockStatuses.mockResolvedValue([
      { id: "ollama", ok: true, latency_ms: 8, message: "ok" },
    ]);
    const { api } = fakeTheme();
    render(<OnboardingWizard theme={api} onClose={vi.fn()} />);
    await nextStep();
    await userEvent.click(screen.getByRole("button", { name: /本地端点/ }));
    const url = screen.getByLabelText("本地端点地址") as HTMLInputElement;
    expect(url.value).toBe("http://127.0.0.1:11434");
    await userEvent.clear(url);
    await userEvent.type(url, "http://127.0.0.1:8080");
    await userEvent.click(screen.getByRole("button", { name: "保存并测试连接" }));
    await waitFor(() => expect(mockSetProviders).toHaveBeenCalled());
    const saved = mockSetProviders.mock.calls[0][0];
    expect(saved.find((p) => p.id === "ollama")).toMatchObject({
      kind: "ollama",
      base_url: "http://127.0.0.1:8080",
      api_key: "",
      enabled: true,
    });
  });
});

describe("首次运行向导 · 插件市场", () => {
  async function toPlugins() {
    const { api } = fakeTheme();
    render(<OnboardingWizard theme={api} onClose={vi.fn()} />);
    await nextStep(); // model
    await nextStep(); // plugins
  }

  it("安装失败提示检查网络；可重试并成功", async () => {
    mockInstall
      .mockRejectedValueOnce(new Error("网络不可用"))
      .mockResolvedValueOnce({ ...SUMMARY });
    await toPlugins();
    await userEvent.click(screen.getByRole("button", { name: "安装插件市场" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("网络不可用");
    expect(alert.textContent).toContain("请检查网络连接后重试");
    expect(alert.textContent).toContain("稍后补装");

    await userEvent.click(screen.getByRole("button", { name: /重试/ }));
    await waitFor(() => expect(mockInstall).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/已安装并启用「插件市场」/)).toBeTruthy();
  });

  it("失败后「稍后补装」跳过；摘要显示未安装，可继续", async () => {
    mockInstall.mockRejectedValueOnce(new Error("下载超时"));
    await toPlugins();
    await userEvent.click(screen.getByRole("button", { name: "安装插件市场" }));
    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: "稍后补装" }));
    expect(screen.getByText(/将跳过安装/)).toBeTruthy();
    await nextStep(); // → 外观
    expect(screen.getByText("选择外观")).toBeTruthy();
    await nextStep(); // → 结束
    expect(screen.getByText("未安装（可在设置 → 插件补装）")).toBeTruthy();
  });

  it("取消勾选则不安装，直接下一步", async () => {
    await toPlugins();
    const sw = screen.getByRole("switch", { name: "启用插件市场" });
    expect(sw).toHaveAttribute("aria-checked", "true");
    await userEvent.click(sw);
    expect(screen.queryByRole("button", { name: "安装插件市场" })).toBeNull();
    expect(screen.getByText(/将跳过安装/)).toBeTruthy();
    await nextStep();
    expect(screen.getByText("选择外观")).toBeTruthy();
    expect(mockInstall).not.toHaveBeenCalled();
  });

  it("已安装且启用时直接显示已安装，不重复安装", async () => {
    mockListPlugins.mockResolvedValue(
      emptyList({
        installed: [
          {
            id: "plugin-market",
            name: "插件市场",
            version: "1.2.0",
            description: "",
            minAppVersion: "0.9.0",
            modes: ["code", "work"],
            permissions: [],
            commands: [],
            settings: [],
            entry: "plugin-market",
            sidebar: { label: "插件市场", icon: "Store" },
            source: "official",
            path: "p",
            enabled: true,
            installedAt: 0,
            updatedAt: 0,
            size: 1,
          },
        ],
      }),
    );
    await toPlugins();
    expect(await screen.findByText(/已安装并启用「插件市场」 v1\.2\.0/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "安装插件市场" })).toBeNull();
    await nextStep();
    expect(screen.getByText("选择外观")).toBeTruthy();
    expect(mockInstall).not.toHaveBeenCalled();
    expect(setPluginEnabled).not.toHaveBeenCalled();
  });
});
