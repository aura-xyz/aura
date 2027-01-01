import { describe, expect, it } from "vitest";
import {
  actionLabel,
  filterPlugins,
  marketAction,
  marketHasUpdate,
  navEntries,
  permissionLines,
  pendingUpdates,
  pluginPath,
  pluginRuntimesForMode,
  sourceLabel,
  sourceOptions,
  stageLabel,
} from "./plugin";
import type { PluginMarketItem, PluginRuntime, PluginSourceView } from "./plugins";

function item(over: Partial<PluginMarketItem> = {}): PluginMarketItem {
  return {
    id: "plugin-market",
    name: "插件市场",
    description: "浏览、安装与更新插件",
    version: "1.0.0",
    minAppVersion: "0.9.0",
    changelog: "",
    author: "Aura",
    modes: ["code", "work"],
    permissions: [],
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

describe("权限文案", () => {
  it("已知权限译成可读说明，未知权限显式标出而不是空白", () => {
    expect(permissionLines(["plugin:install"])).toEqual([
      "plugin:install：下载安装和更新插件",
    ]);
    expect(permissionLines(["root:everything"])).toEqual([
      "root:everything：未知权限",
    ]);
    expect(permissionLines(["tools:register", "workspace:write"])).toEqual([
      "tools:register：向模型注册插件原生工具",
      "workspace:write：通过插件工具向工作区写入产物",
    ]);
  });

  it("按插件声明 modes 过滤应用模式可见性（Work-only 插件在 Code 隐藏）", () => {
    const mk = (id: string, modes: string[]): PluginRuntime => ({
      id,
      name: id,
      version: "1.0.0",
      description: "",
      minAppVersion: "0.9.0",
      modes,
      permissions: [],
      commands: [],
      settings: [],
      entry: id,
      source: "official",
    });
    const runtimes = [mk("office-toolkit", ["work"]), mk("both", ["code", "work"])];
    expect(pluginRuntimesForMode(runtimes, "work").map((r) => r.id)).toEqual([
      "office-toolkit",
      "both",
    ]);
    expect(pluginRuntimesForMode(runtimes, "code").map((r) => r.id)).toEqual([
      "both",
    ]);
  });

  it("不申请权限时也要有明确文字", () => {
    expect(permissionLines([])).toEqual(["不申请额外权限"]);
  });
});

describe("来源展示", () => {
  it("dev / official / 自定义 GitHub 源分别有稳定文案", () => {
    expect(sourceLabel("dev")).toBe("本地开发");
    expect(sourceLabel("official")).toBe("官方");
    expect(sourceLabel("official", "团队镜像")).toBe("团队镜像");
    expect(
      sourceLabel("github:https://raw.githubusercontent.com/team/plugins/HEAD/"),
    ).toBe("GitHub · team/plugins");
  });

  it("来源筛选首项为全部来源，本地开发仅在开发构建出现", () => {
    const sources: PluginSourceView[] = [
      { id: "official", label: "官方", repo: "https://github.com/a/b", url: "u1", removable: false, official: true },
      { id: "github:x", label: "团队", repo: "https://github.com/team/plugins", url: "u2", removable: true, official: false },
    ];
    expect(sourceOptions(sources, false).map((o) => o.value)).toEqual([
      "",
      "official",
      "github:x",
    ]);
    expect(sourceOptions(sources, true).map((o) => o.value)).toContain("dev");
    expect(sourceOptions(sources, false).map((o) => o.value)).not.toContain("dev");
  });
});

describe("市场筛选与按钮状态", () => {
  it("关键词匹配名称、id 与说明；来源筛选按 providerId 精确过滤", () => {
    const list = [
      item(),
      item({ id: "notes-sync", name: "笔记同步", description: "把笔记同步到云端", providerId: "github:x" }),
    ];
    expect(filterPlugins(list, "笔记", "").map((i) => i.id)).toEqual(["notes-sync"]);
    expect(filterPlugins(list, "market", "").map((i) => i.id)).toEqual(["plugin-market"]);
    expect(filterPlugins(list, "", "github:x").map((i) => i.id)).toEqual(["notes-sync"]);
    expect(filterPlugins(list, "", "")).toHaveLength(2);
  });

  it("未安装 → install，版本不同 → update，同版本 → installed", () => {
    expect(marketAction(item())).toBe("install");
    expect(marketAction(item({ installed: true, installedVersion: "0.9.0" }))).toBe("update");
    expect(marketAction(item({ installed: true, installedVersion: "1.0.0" }))).toBe("installed");
    expect(marketHasUpdate(item({ installed: true, installedVersion: "0.9.0" }))).toBe(true);
    expect(marketHasUpdate(item({ installed: true, installedVersion: "1.0.0" }))).toBe(false);
    expect(actionLabel("install")).toBe("安装");
    expect(actionLabel("update")).toBe("更新");
    expect(actionLabel("installed")).toBe("已安装");
  });

  it("进度阶段没有翻译时原样返回", () => {
    expect(stageLabel("download")).toBe("下载");
    expect(stageLabel("unknown-stage")).toBe("unknown-stage");
  });

  it("待更新数量只统计 updateAvailable 的条目", () => {
    expect(pendingUpdates(null)).toBe(0);
    expect(
      pendingUpdates({
        items: [{ updateAvailable: true }, { updateAvailable: false }],
      }),
    ).toBe(1);
  });
});

describe("插件入口按应用模式派生", () => {
  function runtime(over: Partial<PluginRuntime> = {}): PluginRuntime {
    return {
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
      sidebar: { label: "插件市场", icon: "Store" },
      source: "official",
      ...over,
    };
  }

  it("只有声明了 sidebar 且 modes 覆盖当前模式才生成侧栏入口", () => {
    const all = runtime();
    const codeOnly = runtime({ id: "code-only", entry: "code-only", modes: ["code"] });
    const noSidebar = runtime({ id: "no-sb", entry: "no-sb", sidebar: null });
    expect(navEntries([all, codeOnly, noSidebar], "code").map((e) => e.pluginId)).toEqual([
      "plugin-market",
      "code-only",
    ]);
    expect(navEntries([all, codeOnly, noSidebar], "work").map((e) => e.pluginId)).toEqual([
      "plugin-market",
    ]);
    expect(navEntries([], "code")).toEqual([]);
  });

  it("视图值与 Sidebar 的 plugin:<entry> 形式一致", () => {
    expect(pluginPath("plugin-market")).toBe("plugin:plugin-market");
  });

  it("未知图标名回退到 Puzzle（图标映射兜底）", async () => {
    const { pluginIcon, PLUGIN_ICONS } = await import("./pluginIcons");
    expect(pluginIcon("Store")).toBe(PLUGIN_ICONS.Store);
    expect(pluginIcon("does-not-exist")).toBe(PLUGIN_ICONS.Puzzle);
    expect(pluginIcon(null)).toBe(PLUGIN_ICONS.Puzzle);
  });
});
