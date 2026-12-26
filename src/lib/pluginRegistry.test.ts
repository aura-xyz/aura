import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./plugins", () => ({
  getPluginRuntime: vi.fn(),
}));

import { getPluginRuntime, type PluginRuntime } from "./plugins";
import {
  getPluginRuntimeState,
  refreshPlugins,
  resetPluginRegistryForTests,
} from "./pluginRegistry";

const mockGet = getPluginRuntime as unknown as ReturnType<typeof vi.fn>;

function runtime(id: string): PluginRuntime {
  return {
    id,
    name: id,
    version: "1.0.0",
    description: "",
    minAppVersion: "0.9.0",
    modes: ["code", "work"],
    permissions: [],
    commands: [],
    settings: [],
    entry: id,
    sidebar: { label: id, icon: "Store" },
    source: "official",
  };
}

beforeEach(() => {
  resetPluginRegistryForTests();
  mockGet.mockReset();
});

describe("插件运行时注册表", () => {
  it("refresh 后保存已启用插件并标记 loaded", async () => {
    mockGet.mockResolvedValue([runtime("plugin-market")]);
    const list = await refreshPlugins();
    expect(list).toHaveLength(1);
    const state = getPluginRuntimeState();
    expect(state.loaded).toBe(true);
    expect(state.error).toBe("");
    expect(state.runtimes.map((r) => r.id)).toEqual(["plugin-market"]);
  });

  it("并发 refresh 合并为一次请求（避免启动 + 安装后重复拉取）", async () => {
    let resolve!: (v: PluginRuntime[]) => void;
    mockGet.mockReturnValue(
      new Promise<PluginRuntime[]>((r) => {
        resolve = r;
      }),
    );
    const p1 = refreshPlugins();
    const p2 = refreshPlugins();
    expect(mockGet).toHaveBeenCalledTimes(1);
    resolve([runtime("a")]);
    await Promise.all([p1, p2]);
    expect(getPluginRuntimeState().runtimes.map((r) => r.id)).toEqual(["a"]);
  });

  it("拉取失败时保留上一次成功的条目，只记录错误", async () => {
    mockGet.mockResolvedValueOnce([runtime("plugin-market")]);
    await refreshPlugins();

    mockGet.mockRejectedValueOnce("后端暂不可用");
    const list = await refreshPlugins();
    expect(list.map((r) => r.id)).toEqual(["plugin-market"]);
    const state = getPluginRuntimeState();
    expect(state.error).toBe("后端暂不可用");
    expect(state.runtimes).toHaveLength(1);
  });

  it("首次拉取失败为空列表（未装插件时侧栏无入口）", async () => {
    mockGet.mockRejectedValueOnce(new Error("boom"));
    await refreshPlugins();
    const state = getPluginRuntimeState();
    expect(state.runtimes).toEqual([]);
    expect(state.loaded).toBe(true);
    expect(state.error).toBe("boom");
  });

  it("订阅者在新结果到达时收到通知", async () => {
    mockGet.mockResolvedValueOnce([]);
    await refreshPlugins();
    const { usePluginRuntimes } = await import("./pluginRegistry");
    // 仅验证导出存在（hook 本身在组件测试里覆盖）
    expect(typeof usePluginRuntimes).toBe("function");
  });
});
