/**
 * 轻量多步界面引导（Spotlight，v0.10.0 第 8 批）。
 *
 * 本文件是纯逻辑层：
 * - 持久化：`spotlight_completed` 落后端 SQLite settings 表（命令
 *   `get_spotlight_completed` / `set_spotlight_completed`），localStorage 写
 *   同名镜像，后端不可用时兜底；
 * - 步骤表：每步靠稳定的 `data-spotlight` 属性定位，不依赖文案；
 * - 定位：`placeCard` 按目标矩形的可视空间做边缘翻转，视口内夹取。
 */
import { invoke } from "@tauri-apps/api/core";

/** 后端 settings 表的键名，同时也是本地镜像键。 */
export const SPOTLIGHT_COMPLETED_KEY = "spotlight_completed";

export type SpotlightPlacement = "top" | "bottom" | "left" | "right";

/** 一个引导步骤：目标用 `data-spotlight` 值定位（与文案解耦）。 */
export interface SpotlightStepDef {
  id: string;
  /** 目标元素的 `data-spotlight` 属性值 */
  target: string;
  title: string;
  body: string;
  /** 首选朝向；放不下时自动翻到对侧 */
  preferred: SpotlightPlacement;
}

/**
 * 引导步骤（5 步）。目标缺失或折叠态（元素不可见）时组件会跳过该步，
 * 不会自动展开侧栏/右侧工作台。
 *
 * 顺序按用户最常看的入口排：主输入框 → 模式切换 → 右侧工作台 →
 * 命令面板 → 侧栏底部用户/设置区。
 */
export const SPOTLIGHT_STEPS: SpotlightStepDef[] = [
  {
    id: "input",
    target: "input-area",
    title: "复合输入区",
    body: "在这里描述任务：附件、工作区、模型与发送集中在同一处，回车即可发送。",
    preferred: "top",
  },
  {
    id: "mode",
    target: "mode-switcher",
    title: "应用模式切换",
    body: "左上角切换 Aura Code / Aura Work；两种模式的会话与工作区相互隔离，不会串在一起。",
    preferred: "bottom",
  },
  {
    id: "workbench",
    target: "right-workbench",
    title: "右侧工作台",
    body: "标签页切换文件、终端、浏览器与文档面板；支持拖拽调宽、折叠与全屏。",
    preferred: "left",
  },
  {
    id: "palette",
    target: "command-palette",
    title: "命令面板",
    body: "按 Ctrl+K 或点顶部搜索位，快速搜索会话、技能与命令。",
    preferred: "bottom",
  },
  {
    id: "footer",
    target: "sidebar-footer",
    title: "设置与用户区",
    body: "底部是本地昵称/头像与设置入口；昵称和头像只保存在本机界面。",
    preferred: "top",
  },
];

/** 气泡卡片宽度（280~360px 区间内取 320）。 */
export const SPOTLIGHT_CARD_WIDTH = 320;
export const SPOTLIGHT_GAP = 12;
export const SPOTLIGHT_MARGIN = 8;

// ── 持久化 ─────────────────────────────────────────────────────

function readMirror(): boolean {
  try {
    return localStorage.getItem(SPOTLIGHT_COMPLETED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeMirror(done: boolean): void {
  try {
    if (done) localStorage.setItem(SPOTLIGHT_COMPLETED_KEY, "1");
    else localStorage.removeItem(SPOTLIGHT_COMPLETED_KEY);
  } catch {
    // localStorage 不可用：仅依赖后端
  }
}

export function localSpotlightCompleted(): boolean {
  return readMirror();
}

/** 读完成标记：优先后端，失败回退本地镜像。 */
export async function fetchSpotlightCompleted(): Promise<boolean> {
  try {
    const done = await invoke<boolean>("get_spotlight_completed");
    writeMirror(done === true);
    return done === true;
  } catch {
    return readMirror();
  }
}

/** 写完成标记：先写镜像再落库，落库失败不抛错（跳过后不再自动弹）。 */
export async function markSpotlightCompleted(completed = true): Promise<void> {
  writeMirror(completed);
  try {
    await invoke("set_spotlight_completed", { completed });
  } catch {
    // 后端不可用：localStorage 镜像兜底
  }
}

export function clearSpotlightMirrorForTests(): void {
  writeMirror(false);
}

// ── 目标可见性与定位 ───────────────────────────────────────────

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CardSize {
  width: number;
  height: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export interface CardPlacement {
  left: number;
  top: number;
  placement: SpotlightPlacement;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), Math.max(min, max));
}

/**
 * 元素是否真的「看得见」：折叠/隐藏（display:none）、宽高为 0、完全在视口外
 * 都算缺失。返回元素在视口坐标系里的矩形，不可见返回 null。
 */
export function visibleRect(el: Element | null): Box | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (!(r.width > 0) || !(r.height > 0)) return null;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return null;
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

export function findSpotlightTarget(doc: Document, target: string): Element | null {
  return doc.querySelector(`[data-spotlight="${target}"]`);
}

/** 当前可见的步骤（目标缺失/不可见的直接跳过）。 */
export function availableSteps(doc: Document): SpotlightStepDef[] {
  return SPOTLIGHT_STEPS.filter(
    (s) => visibleRect(findSpotlightTarget(doc, s.target)) !== null,
  );
}

const OPPOSITE: Record<SpotlightPlacement, SpotlightPlacement> = {
  top: "bottom",
  bottom: "top",
  left: "right",
  right: "left",
};

const SIDES: SpotlightPlacement[] = ["bottom", "top", "right", "left"];

/** 候选顺序：首选 → 对侧 → 其余两侧。 */
export function placementOrder(preferred: SpotlightPlacement): SpotlightPlacement[] {
  const opposite = OPPOSITE[preferred];
  return [
    preferred,
    opposite,
    ...SIDES.filter((s) => s !== preferred && s !== opposite),
  ];
}

function candidate(
  target: Box,
  card: CardSize,
  viewport: Viewport,
  placement: SpotlightPlacement,
): CardPlacement {
  const m = SPOTLIGHT_MARGIN;
  const g = SPOTLIGHT_GAP;
  if (placement === "bottom" || placement === "top") {
    const left = clamp(
      target.left + target.width / 2 - card.width / 2,
      m,
      viewport.width - card.width - m,
    );
    const top =
      placement === "bottom"
        ? target.top + target.height + g
        : target.top - card.height - g;
    return { left, top, placement };
  }
  const top = clamp(
    target.top + target.height / 2 - card.height / 2,
    m,
    viewport.height - card.height - m,
  );
  const left =
    placement === "right"
      ? target.left + target.width + g
      : target.left - card.width - g;
  return { left, top, placement };
}

function fits(pos: CardPlacement, card: CardSize, viewport: Viewport): boolean {
  const m = SPOTLIGHT_MARGIN;
  return (
    pos.left >= m - 0.01 &&
    pos.top >= m - 0.01 &&
    pos.left + card.width <= viewport.width - m + 0.01 &&
    pos.top + card.height <= viewport.height - m + 0.01
  );
}

/**
 * 计算气泡卡片位置：按候选顺序找第一个完整容得下的朝向；
 * 四处都放不下时选可视空间最大的一侧，并夹在视口安全边距内。
 */
export function placeCard(
  target: Box,
  card: CardSize,
  viewport: Viewport,
  preferred: SpotlightPlacement,
): CardPlacement {
  const maxW = Math.max(0, viewport.width - SPOTLIGHT_MARGIN * 2);
  const maxH = Math.max(0, viewport.height - SPOTLIGHT_MARGIN * 2);
  const sized: CardSize = {
    width: Math.min(card.width, maxW),
    height: Math.min(card.height, maxH),
  };
  for (const side of placementOrder(preferred)) {
    const pos = candidate(target, sized, viewport, side);
    if (fits(pos, sized, viewport)) return pos;
  }
  const spaces: Record<SpotlightPlacement, number> = {
    bottom: viewport.height - (target.top + target.height),
    top: target.top,
    right: viewport.width - (target.left + target.width),
    left: target.left,
  };
  const best = SIDES.reduce(
    (acc, side) => (spaces[side] > spaces[acc] ? side : acc),
    preferred,
  );
  const pos = candidate(target, sized, viewport, best);
  return {
    placement: best,
    left: clamp(pos.left, SPOTLIGHT_MARGIN, viewport.width - sized.width - SPOTLIGHT_MARGIN),
    top: clamp(pos.top, SPOTLIGHT_MARGIN, viewport.height - sized.height - SPOTLIGHT_MARGIN),
  };
}
