/**
 * 插件系统前端契约（v0.10.0）。
 *
 * 与后端 `src-tauri/src/plugins/*` 的返回结构逐字段对齐（后端统一
 * `rename_all = "camelCase"`，命令参数名是 Rust 形参的驼峰写法）。
 * 审查报告 `audit` 复用技能同一套 `SkillAudit` 结构。
 */
import { invoke } from "@tauri-apps/api/core";
import type { SkillAudit } from "./api";
import { clearPluginLocalState } from "./pluginAppearance";

/** 官方「插件市场」插件的固定 id（向导/设置补装入口用）。 */
export const MARKET_PLUGIN_ID = "plugin-market";

export interface PluginSidebar {
  label: string;
  icon?: string | null;
}

export interface PluginCommand {
  id: string;
  label: string;
  /** 宿主动作：`open-view` 打开插件页 */
  action: string;
}

export interface PluginSetting {
  id: string;
  label: string;
  icon?: string | null;
  order?: number | null;
  /** 面板类型：`appearance` 外观面板 / `settings` 通用设置表单 */
  panel?: string | null;
}

/** 插件声明的原生工具（实现由宿主 handler 处理器提供，走统一工具链）。 */
export interface PluginToolDef {
  name: string;
  label: string;
  description: string;
  handler: string;
  kind: "read" | "write";
  example?: string;
  requiresApproval?: boolean | null;
  maxConsecutive?: number | null;
}

/** 插件声明并已通过安全校验的样式资源（启用时下发给前端注入）。 */
export interface PluginStyleSheet {
  path: string;
  css: string;
}

/** `plugin.json` 的完整清单（与 backend `PluginManifest` 对齐）。 */
export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  minAppVersion: string;
  modes: string[];
  permissions: string[];
  commands: PluginCommand[];
  settings: PluginSetting[];
  entry: string;
  sidebar?: PluginSidebar | null;
  /** 样式覆盖入口：插件目录内 CSS 相对路径 */
  styles?: string[];
  /** 外观配置资源：插件目录内 JSON 相对路径 */
  appearance?: string | null;
  /** 通用设置表单 schema：插件目录内 JSON 相对路径 */
  settingsSchema?: string | null;
  /** 文本资源（模板等）相对路径 */
  resources?: string[];
  /** 原生工具声明 */
  tools?: PluginToolDef[];
}

/** 已启用插件暴露的运行时描述：前端据此注册侧栏 / 命令 / 设置入口。 */
export interface PluginRuntime extends PluginManifest {
  source: string;
  /** 清单 styles 声明的 CSS 内容（后端已校验，禁用/卸载后不再下发） */
  styleSheets?: PluginStyleSheet[];
  /** 清单 appearance 声明的配置 JSON（由宿主通用外观面板消费） */
  appearanceConfig?: unknown;
  /** 清单 settingsSchema 路径解析后的通用设置表单 schema 内容 */
  settingsSchemaConfig?: unknown;
}

/** 已安装插件的界面投影（设置页用）。 */
export interface PluginView extends PluginManifest {
  source: string;
  path: string;
  enabled: boolean;
  installedAt: number;
  updatedAt: number;
  size: number;
}

/** 本地开发目录里扫到的插件（debug 构建）。 */
export interface DevPluginView {
  id: string;
  name: string;
  version: string;
  description: string;
  modes: string[];
  permissions: string[];
  path: string;
  installed: boolean;
}

export interface PluginList {
  installed: PluginView[];
  dev: DevPluginView[];
  devDir: string;
  devBuild: boolean;
}

export interface PluginDevDirView {
  path: string;
  defaultPath: string;
  devBuild: boolean;
}

export interface PluginSourceView {
  id: string;
  label: string;
  repo: string;
  url: string;
  removable: boolean;
  official: boolean;
}

/** 市场合并后的一条插件。 */
export interface PluginMarketItem {
  id: string;
  name: string;
  description: string;
  version: string;
  minAppVersion: string;
  changelog: string;
  author: string;
  modes: string[];
  permissions: string[];
  providerId: string;
  providerLabel: string;
  repo: string;
  integrityVerified: boolean;
  installed: boolean;
  installedVersion: string;
  installedEnabled: boolean;
  dev: boolean;
}

export interface PluginMarketList {
  items: PluginMarketItem[];
  errors: string[];
  sources: PluginSourceView[];
  devBuild: boolean;
}

/** 安装前审查报告（不写盘）。 */
export interface PluginInspection {
  id: string;
  name: string;
  description: string;
  version: string;
  changelog: string;
  minAppVersion: string;
  modes: string[];
  permissions: string[];
  commands: PluginCommand[];
  settings: PluginSetting[];
  sidebar?: PluginSidebar | null;
  entry: string;
  providerId: string;
  providerLabel: string;
  registry: string;
  integrityVerified: boolean;
  integrityNote: string;
  alreadyInstalled: boolean;
  installedVersion: string;
  packageFiles: string[];
  bytes: number;
  audit: SkillAudit;
  dev: boolean;
}

export interface PluginInstallSummary {
  id: string;
  name: string;
  version: string;
  kept: string[];
  high: number;
  medium: number;
  hasScripts: boolean;
  fileCount: number;
  bytes: number;
  dev: boolean;
  updated: boolean;
}

export interface PluginUpdateView {
  id: string;
  name: string;
  currentVersion: string;
  latestVersion: string;
  changelog: string;
  updateAvailable: boolean;
  source: string;
  error: string;
}

export interface PluginUpdateReport {
  items: PluginUpdateView[];
  errors: string[];
}

/** `plugin:progress` 事件负载。 */
export interface PluginProgress {
  id: string;
  stage: string;
  message: string;
}

export function getPluginRuntime(): Promise<PluginRuntime[]> {
  return invoke("get_plugin_runtime");
}

export function listPlugins(): Promise<PluginList> {
  return invoke("list_plugins");
}

export function listPluginMarket(
  providerId?: string,
  query?: string,
): Promise<PluginMarketList> {
  return invoke("list_plugin_market", {
    providerId: providerId ?? null,
    query: query ?? null,
  });
}

export function inspectPlugin(id: string): Promise<PluginInspection> {
  return invoke("inspect_plugin", { id });
}

export function installPlugin(
  id: string,
  acceptRisky: boolean,
  update: boolean,
): Promise<PluginInstallSummary> {
  return invoke("install_plugin", { id, acceptRisky, update });
}

export async function uninstallPlugin(id: string): Promise<void> {
  await invoke("uninstall_plugin", { id });
  // 卸载：清掉插件留在本机的设置与背景图片（禁用则保留，重新启用可恢复）
  clearPluginLocalState(id);
}

export function setPluginEnabled(id: string, enabled: boolean): Promise<void> {
  return invoke("set_plugin_enabled", { id, enabled });
}

/** 读取插件已保存的通用设置（未保存返回 `{}`，由 schema 默认值补齐）。 */
export function getPluginSettings(id: string): Promise<Record<string, unknown>> {
  return invoke("get_plugin_settings", { pluginId: id });
}

/** 保存插件通用设置（需插件已安装；禁用时保留，卸载时后端清理）。 */
export function setPluginSettings(
  id: string,
  settings: Record<string, unknown>,
): Promise<void> {
  return invoke("set_plugin_settings", { pluginId: id, settings });
}

export function reloadPlugins(): Promise<number> {
  return invoke("reload_plugins");
}

export function checkPluginUpdates(): Promise<PluginUpdateReport> {
  return invoke("check_plugin_updates");
}

export function listPluginSources(): Promise<PluginSourceView[]> {
  return invoke("list_plugin_sources");
}

export function addPluginSource(url: string): Promise<PluginSourceView[]> {
  return invoke("add_plugin_source", { url });
}

export function removePluginSource(url: string): Promise<PluginSourceView[]> {
  return invoke("remove_plugin_source", { url });
}

export function getPluginDevDir(): Promise<PluginDevDirView> {
  return invoke("get_plugin_dev_dir");
}

export function setPluginDevDir(path: string): Promise<PluginDevDirView> {
  return invoke("set_plugin_dev_dir", { path });
}

/** 错误对象转成展示文案（Tauri invoke 拒绝值可能是字符串或 Error）。 */
export function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}
