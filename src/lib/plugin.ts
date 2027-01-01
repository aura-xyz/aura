/**
 * 插件界面纯函数（v0.10.0）：权限文案、来源标识、筛选、更新判定。
 *
 * 与后端 `plugins/manifest.rs::KNOWN_PERMISSIONS`、`plugins/market.rs` 的
 * 来源标识保持同一口径；界面只消费这里的派生结果，不在组件里散写分支。
 */
import type {
  PluginMarketItem,
  PluginRuntime,
  PluginSourceView,
} from "./plugins";
import { formatBytes } from "./skill";

export { formatBytes };

/** 权限标识 → 可读说明（与后端 KNOWN_PERMISSIONS 一一对应）。 */
export const PERMISSION_LABEL: Record<string, string> = {
  "plugin:install": "下载安装和更新插件",
  "plugin:uninstall": "卸载插件",
  "plugin:manage": "启用、禁用与重载插件",
  "source:manage": "管理插件来源",
  "appearance:override": "覆盖界面外观样式与主题令牌",
  "tools:register": "向模型注册插件原生工具",
  "workspace:write": "通过插件工具向工作区写入产物",
};

export function permissionLabel(p: string): string {
  return PERMISSION_LABEL[p] ?? "未知权限";
}

/** 权限摘要行：空数组必须明说「不申请额外权限」，不能显示成空白。 */
export function permissionLines(permissions: string[]): string[] {
  if (permissions.length === 0) return ["不申请额外权限"];
  return permissions.map((p) => `${p}：${permissionLabel(p)}`);
}

/** 来源标识的展示名：`dev` → 本地开发，`official` → 官方，其余按仓库显示。 */
export function sourceLabel(source: string, repoFallback?: string): string {
  if (source === "dev") return "本地开发";
  if (source === "official") return repoFallback || "官方";
  if (source.startsWith("github:")) {
    const raw = source.slice("github:".length);
    const hit = raw.match(/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)/);
    if (hit) return `GitHub · ${hit[1]}/${hit[2]}`;
    return raw;
  }
  return repoFallback || source || "未知来源";
}

export function modeLabel(mode: string): string {
  if (mode === "code") return "Aura Code";
  if (mode === "work") return "Aura Work";
  return mode;
}

export function modesLine(modes: string[]): string {
  return modes.length === 0
    ? "未声明适用模式"
    : modes.map(modeLabel).join(" / ");
}

/** 搜索 + 来源筛选（纯客户端，清单很小）。空条件返回原顺序。 */
export function filterPlugins(
  items: PluginMarketItem[],
  query: string,
  providerId: string,
): PluginMarketItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((it) => {
    if (providerId && it.providerId !== providerId) return false;
    if (!q) return true;
    return `${it.id}\n${it.name}\n${it.description}`.toLowerCase().includes(q);
  });
}

/** 市场里一条插件是否已有新版本（已安装且版本不同）。 */
export function marketHasUpdate(item: PluginMarketItem): boolean {
  return (
    item.installed &&
    !!item.installedVersion &&
    !!item.version &&
    item.installedVersion !== item.version
  );
}

export type MarketAction = "install" | "update" | "installed" | "unmanaged";

/**
 * 市场条目上的主按钮状态：
 * - 未安装 → install
 * - 已安装且版本不同 → update
 * - 已安装且同版本 → installed（无主按钮，显示状态）
 * - 已安装但来源不是当前条目（dev 覆盖等）→ unmanaged（交给更新/重装）
 */
export function marketAction(item: PluginMarketItem): MarketAction {
  if (!item.installed) return "install";
  if (marketHasUpdate(item)) return "update";
  return "installed";
}

/** 安装进度的阶段中文名（`plugin:progress` 事件）。 */
export const STAGE_LABEL: Record<string, string> = {
  download: "下载",
  verify: "校验",
  extract: "解压",
  audit: "安全审查",
  install: "写入",
  done: "完成",
};

export function stageLabel(stage: string): string {
  return STAGE_LABEL[stage] ?? stage;
}

/** 主按钮文案。 */
export function actionLabel(action: MarketAction): string {
  if (action === "install") return "安装";
  if (action === "update") return "更新";
  if (action === "unmanaged") return "重新安装";
  return "已安装";
}

/** 按插件声明 modes 过滤当前应用模式可见的插件（缺省视为两种模式都适用）。 */
export function pluginRuntimesForMode<
  T extends { modes?: string[] | null },
>(runtimes: readonly T[], appMode: string): T[] {
  return runtimes.filter((r) => !r.modes?.length || r.modes.includes(appMode));
}

/** 运行时插件 → 按应用模式过滤后的侧栏条目。 */
export interface PluginNavEntry {
  pluginId: string;
  entry: string;
  label: string;
  icon: string;
  modes: string[];
  settings: Array<{ id: string; label: string; icon?: string | null; order?: number | null }>;
  commands: Array<{ id: string; label: string; action: string }>;
}

export function navEntries(runtimes: PluginRuntime[], appMode: string): PluginNavEntry[] {
  return runtimes
    .filter((r) => r.sidebar && r.modes.includes(appMode))
    .map((r) => ({
      pluginId: r.id,
      entry: r.entry,
      label: r.sidebar?.label || r.name,
      icon: r.sidebar?.icon || "Puzzle",
      modes: r.modes,
      settings: r.settings,
      commands: r.commands,
    }));
}

/** 可用的来源筛选项（首个是「全部来源」）。 */
export function sourceOptions(
  sources: PluginSourceView[],
  devAvailable: boolean,
): Array<{ value: string; label: string }> {
  return [
    { value: "", label: "全部来源" },
    ...sources.map((s) => ({
      value: s.id,
      label: s.official ? `官方（${s.label}）` : s.label,
    })),
    ...(devAvailable ? [{ value: "dev", label: "本地开发" }] : []),
  ];
}

/** 已安装插件里可更新的条目（检查更新报告）。 */
export function pendingUpdates(
  report: { items: Array<{ updateAvailable: boolean }> } | null,
): number {
  if (!report) return 0;
  return report.items.filter((i) => i.updateAvailable).length;
}

/** 插件命令面板项 id 前缀。 */
export function pluginViewValue(entry: string): string {
  return `plugin:${entry}`;
}

export function commandPaletteId(pluginId: string, commandId: string): string {
  return `plugin:${pluginId}:${commandId}`;
}

/** 插件页视图值：`plugin:<entry>`（与 Sidebar 的 PluginView 同形）。 */
export type PluginViewPath = `plugin:${string}`;

export function pluginPath(entry: string): PluginViewPath {
  return `plugin:${entry}`;
}
