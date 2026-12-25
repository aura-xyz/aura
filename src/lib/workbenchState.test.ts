import { beforeEach, describe, expect, it } from "vitest";
import {
  WORKBENCH_STORAGE_KEY,
  defaultWorkbenchState,
  emptyModeState,
  loadWorkbenchState,
  renameModeTab,
  sanitizeWorkbenchState,
  saveWorkbenchState,
  setModeTabs,
} from "./workbenchState";
import { emptyTabsState, openTab } from "./sidebarTabs";

beforeEach(() => {
  localStorage.clear();
});

describe("右侧工作台按模式持久化", () => {
  it("默认两个模式各有开始页标签与默认宽度", () => {
    const s = defaultWorkbenchState();
    expect(s.modes.code.tabs[0]?.kind).toBe("start");
    expect(s.modes.work.tabs[0]?.kind).toBe("start");
    expect(s.modes.code.width).toBe(340);
    expect(s.modes.work.width).toBe(340);
  });

  it("Code / Work 标签状态与宽度互不影响", () => {
    let s = defaultWorkbenchState();
    const codeTabs = openTab(
      { tabs: s.modes.code.tabs, activeId: s.modes.code.activeId, seq: s.modes.code.seq },
      "files",
      "workspace",
      "文件",
    );
    s = setModeTabs(s, "code", codeTabs);
    s = {
      ...s,
      modes: { ...s.modes, work: { ...s.modes.work, width: 420 } },
    };
    expect(s.modes.code.tabs.map((t) => t.kind)).toEqual(["start", "files"]);
    expect(s.modes.work.tabs.map((t) => t.kind)).toEqual(["start"]);
    expect(s.modes.code.width).toBe(340);
    expect(s.modes.work.width).toBe(420);
  });

  it("宽度被钳制在 280~800，非法树展开状态被丢弃", () => {
    const s = sanitizeWorkbenchState({
      version: 2,
      modes: {
        code: { tabs: [], width: 9999, treeExpanded: ["src", 3, null] },
        work: { width: 10 },
      },
    });
    expect(s.modes.code.width).toBe(800);
    expect(s.modes.code.treeExpanded).toEqual(["src"]);
    expect(s.modes.work.width).toBe(280);
    expect(s.modes.work.tabs[0]?.kind).toBe("start");
  });

  it("新键存档可往返，终端标签不会恢复", () => {
    let s = defaultWorkbenchState();
    const tabs = openTab(
      emptyTabsState(),
      "terminal",
      "terminal:t1",
      "终端 1",
    );
    s = setModeTabs(s, "code", tabs);
    saveWorkbenchState(s);
    const loaded = loadWorkbenchState();
    expect(loaded.modes.code.tabs).toHaveLength(1);
    expect(loaded.modes.code.tabs[0]?.kind).toBe("start");
  });

  it("旧 v1 标签存档首次迁移到 Code 模式", () => {
    localStorage.setItem(
      "aura.sidebar.tabs.v1",
      JSON.stringify({
        tabs: [{ id: "tab1", kind: "files", contentId: "workspace", title: "文件" }],
        activeId: "tab1",
        seq: 2,
      }),
    );
    const s = loadWorkbenchState();
    expect(s.modes.code.tabs.map((t) => t.kind)).toEqual(["files"]);
    expect(s.modes.work.tabs.map((t) => t.kind)).toEqual(["start"]);
    expect(localStorage.getItem(WORKBENCH_STORAGE_KEY)).toBeNull();
  });

  it("重命名标签只影响目标模式，空标题忽略", () => {
    const s = defaultWorkbenchState();
    const renamed = renameModeTab(s, "work", s.modes.work.tabs[0]!.id, "工作台");
    expect(renamed.modes.work.tabs[0]?.title).toBe("工作台");
    expect(renamed.modes.code.tabs[0]?.title).toBe("开始页");
    expect(renameModeTab(renamed, "work", renamed.modes.work.tabs[0]!.id, "  ")).toBe(
      renamed,
    );
    expect(emptyModeState().width).toBe(340);
  });

  it("Work 存档清洗丢弃文件树与终端标签并回退激活项", () => {
    const files = openTab(emptyTabsState(), "files", "workspace", "文件");
    const withFiles = openTab(files, "docs", "docs", "文档 / 产物");
    const s = sanitizeWorkbenchState({
      version: 2,
      modes: {
        code: { tabs: withFiles.tabs, activeId: withFiles.activeId, seq: withFiles.seq, width: 340, treeExpanded: [] },
        work: { tabs: withFiles.tabs, activeId: withFiles.activeId, seq: withFiles.seq, width: 340, treeExpanded: [] },
      },
    });
    expect(s.modes.work.tabs.map((t) => t.kind)).toEqual(["docs"]);
    expect(s.modes.work.activeId).toBe(withFiles.tabs.find((t) => t.kind === "docs")!.id);
    // Code 不受影响
    expect(s.modes.code.tabs.map((t) => t.kind)).toEqual(["files", "docs"]);
  });

  it("Work 存档只剩被隐藏标签时回落到开始页", () => {
    const files = openTab(emptyTabsState(), "files", "workspace", "文件");
    const s = sanitizeWorkbenchState({
      version: 2,
      modes: {
        code: { tabs: files.tabs, activeId: files.activeId, seq: files.seq, width: 340, treeExpanded: [] },
        work: { tabs: files.tabs, activeId: files.activeId, seq: files.seq, width: 340, treeExpanded: [] },
      },
    });
    expect(s.modes.work.tabs.map((t) => t.kind)).toEqual(["start"]);
    expect(s.modes.work.activeId).toBe(s.modes.work.tabs[0]!.id);
  });
});
