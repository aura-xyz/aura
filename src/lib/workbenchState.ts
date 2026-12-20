/**
 * 右侧工作台按模式持久化的布局状态（v0.9.0）。
 *
 * 与 `sidebarTabs.ts` 的标签纯函数分层：标签操作保持通用，
 * 这里负责「Code / Work 各自记住宽度、标签集合、激活项与文件树展开状态」。
 * 旧键 `aura.sidebar.tabs.v1` 首次读取时迁移进 Code 模式。
 */
import type { AppMode } from "./appMode";
import {
  START_CONTENT_ID,
  emptyTabsState,
  loadTabsState,
  openTab,
  sanitizeTabsState,
  type SidebarTab,
  type SidebarTabKind,
  type SidebarTabsState,
} from "./sidebarTabs";
import { RIGHTBAR_DEFAULT, RIGHTBAR_MIN, RIGHTBAR_MAX, clampWidth } from "./columns";

export const WORKBENCH_STORAGE_KEY = "aura.workbench.v2";

export interface WorkbenchModeState extends SidebarTabsState {
  /** 右栏宽度（px），已钳制在 RIGHTBAR_MIN~RIGHTBAR_MAX */
  width: number;
  /** 文件树展开的目录路径（工作区相对路径） */
  treeExpanded: string[];
}

export interface WorkbenchState {
  version: 2;
  modes: Record<AppMode, WorkbenchModeState>;
}

export function emptyModeState(): WorkbenchModeState {
  const tabs = openTab(emptyTabsState(), "start", START_CONTENT_ID, "开始页");
  return {
    ...tabs,
    width: RIGHTBAR_DEFAULT,
    treeExpanded: [],
  };
}

export function defaultWorkbenchState(): WorkbenchState {
  return {
    version: 2,
    modes: { code: emptyModeState(), work: emptyModeState() },
  };
}

/** Work 模式隐藏的 Code 专属面板（v0.9.0 第一阶段）。 */
const WORK_HIDDEN_KINDS: ReadonlySet<SidebarTabKind> = new Set([
  "terminal",
  "files",
]);

function sanitizeModeState(raw: unknown, mode: AppMode = "code"): WorkbenchModeState {
  const base = emptyModeState();
  if (typeof raw !== "object" || raw === null) return base;
  const obj = raw as Record<string, unknown>;
  let tabs = sanitizeTabsState(obj) ?? {
    tabs: base.tabs,
    activeId: base.activeId,
    seq: base.seq,
  };
  if (mode === "work") {
    // 旧存档可能存过文件树（终端已在 sanitizeTabsState 丢弃）：Work 下丢弃并修正激活项
    const kept = tabs.tabs.filter((t) => !WORK_HIDDEN_KINDS.has(t.kind));
    if (kept.length === 0) {
      tabs = { ...base, seq: Math.max(tabs.seq, base.seq) };
    } else if (kept.length !== tabs.tabs.length) {
      const activeId = kept.some((t) => t.id === tabs.activeId)
        ? tabs.activeId
        : kept[0].id;
      tabs = { ...tabs, tabs: kept, activeId };
    }
  }
  const width =
    typeof obj.width === "number" && Number.isFinite(obj.width)
      ? clampWidth(obj.width, RIGHTBAR_MIN, RIGHTBAR_MAX)
      : base.width;
  const treeExpanded = Array.isArray(obj.treeExpanded)
    ? obj.treeExpanded.filter((x): x is string => typeof x === "string")
    : [];
  return { ...tabs, width, treeExpanded };
}

export function sanitizeWorkbenchState(raw: unknown): WorkbenchState {
  const base = defaultWorkbenchState();
  if (typeof raw !== "object" || raw === null) return base;
  const obj = raw as Record<string, unknown>;
  const modes = obj.modes;
  if (typeof modes !== "object" || modes === null) return base;
  const m = modes as Record<string, unknown>;
  return {
    version: 2,
    modes: {
      code: sanitizeModeState(m.code, "code"),
      work: sanitizeModeState(m.work, "work"),
    },
  };
}

export function loadWorkbenchState(): WorkbenchState {
  if (typeof localStorage === "undefined") return defaultWorkbenchState();
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(WORKBENCH_STORAGE_KEY);
  } catch {
    return defaultWorkbenchState();
  }
  if (raw === null) {
    // 旧版只有一份标签存档：迁进 Code 模式，不改写旧键
    const state = defaultWorkbenchState();
    const legacy = loadTabsState();
    if (legacy) {
      state.modes.code = { ...legacy, width: RIGHTBAR_DEFAULT, treeExpanded: [] };
    }
    return state;
  }
  try {
    return sanitizeWorkbenchState(JSON.parse(raw));
  } catch {
    return defaultWorkbenchState();
  }
}

export function saveWorkbenchState(state: WorkbenchState): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(WORKBENCH_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // 配额满 / 隐私模式：静默忽略，不阻断使用
  }
}

/** 模式切换后的状态更新辅助。 */
export function updateModeState(
  state: WorkbenchState,
  mode: AppMode,
  next: WorkbenchModeState,
): WorkbenchState {
  return { ...state, modes: { ...state.modes, [mode]: next } };
}

/** 给当前模式设置标签状态（tabs/activeId/seq 之外保留 width 与 treeExpanded）。 */
export function setModeTabs(
  state: WorkbenchState,
  mode: AppMode,
  tabs: SidebarTabsState,
): WorkbenchState {
  const cur = state.modes[mode];
  return updateModeState(state, mode, {
    ...cur,
    tabs: tabs.tabs,
    activeId: tabs.activeId,
    seq: tabs.seq,
  });
}

/** 纯函数：重命名标签（工作台级封装，便于后续持久化测试）。 */
export function renameModeTab(
  state: WorkbenchState,
  mode: AppMode,
  tabId: string,
  title: string,
): WorkbenchState {
  const cur = state.modes[mode];
  const next = title.trim();
  if (!next) return state;
  return setModeTabs(state, mode, {
    tabs: cur.tabs.map((t) => (t.id === tabId ? { ...t, title: next } : t)),
    activeId: cur.activeId,
    seq: cur.seq,
  });
}

export type WorkbenchTab = SidebarTab;
