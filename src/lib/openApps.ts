import type { OpenApp } from "./api";

/**
 * 菜单数据的兜底归一化。
 *
 * **平台默认项由后端保证在首位**（Windows 资源管理器 / Linux xdg-open），
 * 前端不再凭空注入——此前这里硬编码插入 `explorer`，导致 Linux 上首项变成
 * 一个打不开的「文件资源管理器」（后端没有该 id，点击报「未安装该应用」）。
 *
 * 这里只做两件事：去重（保留首次出现）、丢弃空 id；顺序完全沿用后端。
 * 未知 id 保留，由渲染层用中性图标兜底。
 */
export function normalizeOpenApps(apps: OpenApp[]): OpenApp[] {
  const seen = new Set<string>();
  const result: OpenApp[] = [];
  for (const app of apps) {
    if (!app.id || seen.has(app.id)) continue;
    seen.add(app.id);
    result.push(app);
  }
  return result;
}

export type OpenAppMode = "code" | "work";

/** 「在…中打开」默认方式的存储键：Code / Work 各自独立，互不串用。 */
export function openAppChoiceKey(mode: OpenAppMode): string {
  return `aura-open-in-app-choice:${mode}`;
}

/** 旧版单一存储键（仅作为 Code 模式的历史选择兜底迁移）。 */
export const LEGACY_OPEN_APP_CHOICE_KEY = "aura-open-in-app-choice";

export function normalizeOpenAppMode(value: unknown): OpenAppMode {
  return value === "work" ? "work" : "code";
}

/** 读取某模式记住的默认打开方式；Code 兼容旧配置键。 */
export function loadOpenAppChoice(mode: OpenAppMode): string {
  try {
    const key = openAppChoiceKey(mode);
    let value = localStorage.getItem(key);
    if (value === null && mode === "code") {
      value = localStorage.getItem(LEGACY_OPEN_APP_CHOICE_KEY);
    }
    return value ?? "";
  } catch {
    return "";
  }
}

/** 保存某模式的默认打开方式（不覆盖另一模式的选择）。 */
export function saveOpenAppChoice(mode: OpenAppMode, id: string): void {
  try {
    localStorage.setItem(openAppChoiceKey(mode), id);
  } catch {
    /* localStorage 不可用只影响下次启动的默认项 */
  }
}
