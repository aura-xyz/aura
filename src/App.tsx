import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  History,
  MessageSquarePlus,
  PanelRight,
  Plug,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import ConfirmDialog from "./components/ConfirmDialog";
import ContextMenu, { type MenuState } from "./components/ContextMenu";
import ApprovalCard from "./components/ApprovalCard";
import InputArea from "./components/InputArea";
import MessageList from "./components/MessageList";
import NoticeStack from "./components/NoticeStack";
import Sidebar, { type View } from "./components/Sidebar";
import StartScreen from "./components/StartScreen";
import TitleBar from "./components/TitleBar";
import { useTheme } from "./hooks/useTheme";
import { useRightbarTransition } from "./hooks/useRightbarTransition";
import { useDropZone } from "./hooks/useDropZone";
import { useConfirm } from "./hooks/useConfirm";
import {
  checkAllowlistPath,
  listSkills,
  listWorkspaceFiles,
  recordWorkbenchAction,
  type FileCandidate,
  type SkillView,
} from "./lib/api";
import { decideDrop, formatAttachment, parentDir, stricter, type DropVerdict } from "./lib/drop";
import {
  codeBlockMenuItems,
  editableMenuItems,
  findCodeBlockTarget,
  findEditableTarget,
  findMessageTarget,
  messageMenuItems,
  textMenuItems,
} from "./lib/contextMenuItems";
import { copyText, pasteTextInto } from "./lib/clipboard";
import { isDocPath } from "./lib/docAttachments";
import { downloadSessionZip } from "./lib/exportSession";
import { bindApprovalEvents } from "./lib/approvals";
import { notify } from "./lib/notices";
import { recordUse } from "./lib/frecency";
import { CONTENT_WIDTH } from "./lib/layout";
import { workspaceMenuItems } from "./lib/workspaceMenu";
import {
  APP_MODE_SUFFIX,
  setAppMode,
  useAppMode,
  type AppMode,
} from "./lib/appMode";
import ScrollToBottom, { NEAR_BOTTOM_PX } from "./components/ScrollToBottom";
import TurnNavigator from "./components/TurnNavigator";
import { activeTurnAt, buildTurnItems } from "./lib/turnRail";
import { shouldBlockDevtools } from "./lib/devtools";
import { isDeveloperModeEnabled } from "./lib/developerMode";
import { useShortcuts } from "./hooks/useShortcuts";
import { resolveAction } from "./lib/shortcuts";
import { closeTopOverlay } from "./lib/overlayStack";
import { focusInput } from "./lib/focusInput";
import ErrorBoundary from "./components/ErrorBoundary";
import StreamFailureBar from "./components/StreamFailureBar";
import ContextWaterAlert from "./components/ContextWaterAlert";
import { installGlobalErrorHandlers } from "./lib/globalErrors";
import {
  actionCommandItems,
  nextMode,
  type CommandItem,
} from "./lib/commandItems";
import {
  filePaletteItems,
  sessionPaletteItems,
  skillPaletteItems,
} from "./lib/palette";
import SessionSearch from "./components/SessionSearch";
import CommandPalette from "./components/CommandPalette";
import SettingsPage from "./pages/SettingsPage";
import PluginMarketPage from "./pages/PluginMarketPage";
import OnboardingWizard from "./components/OnboardingWizard";
import Spotlight from "./components/Spotlight";
import McpPage from "./pages/McpPage";
import SkillsPage from "./pages/SkillsPage";
import TimelinePage from "./pages/TimelinePage";
import OpenInMenu from "./components/OpenInMenu";
import RightSidebar from "./components/RightSidebar";
import { refreshPlugins, usePluginRuntimeState } from "./lib/pluginRegistry";
import { clearPluginStyles, syncPluginStyles } from "./lib/pluginStyles";
import {
  clearPluginAppearance,
  syncActivePluginAppearance,
} from "./lib/pluginAppearance";
import { navEntries, pluginPath, pluginRuntimesForMode } from "./lib/plugin";
import { pluginIcon } from "./lib/pluginIcons";
import { fetchOnboardingCompleted } from "./lib/onboarding";
import { fetchSpotlightCompleted } from "./lib/spotlight";
import { StoreProvider, useStore } from "./store";
import {
  START_CONTENT_ID,
  activateTab,
  canCloseTab,
  closeTab,
  openTab,
  renameTab,
  terminalContentId,
  type SidebarTabKind,
  type SidebarTabsState,
} from "./lib/sidebarTabs";
import {
  disposeTerminalSession,
  getTerminalSession,
} from "./lib/terminalSessions";
import {
  formatWorkbenchContext,
  getWorkbenchContext,
} from "./lib/workbenchContext";
import {
  loadWorkbenchState,
  saveWorkbenchState,
  setModeTabs,
  updateModeState,
  type WorkbenchState,
} from "./lib/workbenchState";
import {
  RIGHTBAR_MAX,
  RIGHTBAR_MIN,
  RIGHTBAR_MAX_RATIO,
  SIDEBAR_AUTO_COLLAPSE,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  clampWidth,
  computeColumns,
} from "./lib/columns";

/**
 * 插件页渲染器：`entry` → 宿主组件。
 *
 * 本轮不做 JS 沙箱，渲染器随主包内置；但页面入口只由已安装且启用插件的
 * `plugin.json` 动态注册——没装插件时这个映射不可达。
 */
const PLUGIN_RENDERERS: Record<string, React.ComponentType<{ onClose: () => void }>> = {
  "plugin-market": PluginMarketPage,
};

function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/** 最近一条用户消息，供输入框上方向键召回 */
function lastUserMessageOf(
  session: { messages: Array<{ role: string; content?: string }> } | undefined,
): string | undefined {
  if (!session) return undefined;
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const m = session.messages[i];
    if (m.role === "user" && m.content) return m.content;
  }
  return undefined;
}

function Shell({ theme }: { theme: ReturnType<typeof useTheme> }) {
  const {
    busy,
    sendMessage,
    submitMessage,
    cancelEdit,
    editingUserIndex,
    editPrefill,
    inputInsert,
    insertIntoInput,
    docAttachments,
    addDocAttachments,
    removeDocAttachment,
    clearDocAttachments,
    stop,
    activeSession,
    activeId,
    sessions,
    models,
    selectedModel,
    setModel,
    mode,
    setMode: changeMode,
    workspace,
    newSession,
    openSession,
    setSessionWorkspace,
    startRename,
    deleteSession,
    removeWorkspace,
    sideEffectPrompt,
    setSideEffectPrompt,
    resendFrom,
  } = useStore();
  const [appMode] = useAppMode();
  const [view, setView] = useState<View>("chat");
  // 已启用插件（动态注册侧栏/命令/设置入口）：未安装或禁用时为空，入口不存在。
  const { runtimes: pluginRuntimes, loaded: pluginsLoaded } = usePluginRuntimeState();

  // 插件样式与外观覆盖：只在插件启用时生效；禁用/卸载/重载后运行时列表变化，
  // 这里立即移除 <style>、根属性与外观变量，不残留覆盖。
  useEffect(() => {
    syncPluginStyles(pluginRuntimes);
  }, [pluginRuntimes]);

  useEffect(() => {
    syncActivePluginAppearance(pluginRuntimes, theme.resolved);
  }, [pluginRuntimes, theme.resolved]);

  useEffect(
    () => () => {
      clearPluginStyles();
      clearPluginAppearance();
    },
    [],
  );
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardRun, setWizardRun] = useState(0);
  const [spotlightOpen, setSpotlightOpen] = useState(false);
  const [spotlightRun, setSpotlightRun] = useState(0);
  // 引导是否已完成（true = 不再自动弹；由启动读取与引导关闭时更新）
  const spotlightDoneRef = useRef(true);
  useEffect(() => {
    void refreshPlugins();
  }, []);
  /**
   * 首次体验两步：先首次运行向导，完成（或已完成后）若界面引导还没看过，
   * 自动触发一次 Spotlight；各自读后端完成标记，失败回退本地镜像。
   */
  useEffect(() => {
    let cancelled = false;
    void Promise.all([fetchOnboardingCompleted(), fetchSpotlightCompleted()]).then(
      ([onboarded, spotlight]) => {
        if (cancelled) return;
        spotlightDoneRef.current = spotlight;
        if (!onboarded) {
          // 向导关闭后再决定是否放引导（见 OnboardingWizard onClose）
          setWizardOpen(true);
          return;
        }
        if (!spotlight) setSpotlightOpen(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);
  // 模式切换后同步窗口标题与根节点上下文；命令面板/模式菜单共享同一状态。
  useEffect(() => {
    document.documentElement.dataset.appMode = appMode;
    document.title = `Aura · ${APP_MODE_SUFFIX[appMode]}`;
  }, [appMode]);
  // 导航区块要引用 openRightbar，故过渡 hook 必须在 navBlocks 之前声明。
  const {
    shown: rightbarShown,
    closing: rightbarClosing,
    open: openRightbar,
    close: closeRightbar,
  } = useRightbarTransition();
  // 可配置全局快捷键（v0.8.1）：键位表由设置页维护，这里只负责查表分发。
  // 声明在 navBlocks 之前：折叠态侧栏的 Tooltip 要展示实际键位。
  const shortcuts = useShortcuts();
  // 左侧导航默认区块，由 Shell 拥有 onClick 闭包（newSession / setView 等）。
  const navBlocks: { id: string; label: string; icon: React.ComponentType<{ size?: number; className?: string }>; onClick: () => void; panel?: string }[] = useMemo(
    () => [
      {
        id: "new",
        label: "新建对话",
        icon: MessageSquarePlus,
        onClick: () => {
          newSession();
          setView("chat");
        },
        // 折叠态侧栏的 Tooltip 展示实际键位（用户改过键位后不能失真）
        shortcut: shortcuts.newSession,
      },
      {
        id: "skills",
        label: "Skills",
        icon: Sparkles,
        onClick: () => setView("skills"),
      },
      {
        id: "mcp",
        label: "MCP",
        icon: Plug,
        onClick: () => setView("mcp"),
      },
      {
        id: "timeline",
        label: "轨迹",
        icon: History,
        onClick: () => setView("timeline"),
      },
      // 插件入口：只来自「已安装且启用」插件的 plugin.json 声明，主包不硬编码
      ...navEntries(pluginRuntimes, appMode).map((n) => ({
        id: pluginPath(n.entry),
        label: n.label,
        icon: pluginIcon(n.icon),
        onClick: () => setView(pluginPath(n.entry)),
      })),
    ],
    [newSession, setView, shortcuts, pluginRuntimes, appMode],
  );
  const [menu, setMenu] = useState<MenuState | null>(null);
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [dropNotice, setDropNotice] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  /** 全局命令面板（Ctrl+K）。 */
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** 命令面板打开某插件设置分区时的定位请求 */
  const [settingsSectionRequest, setSettingsSectionRequest] = useState<string | null>(null);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteSkills, setPaletteSkills] = useState<SkillView[]>([]);
  const [paletteFiles, setPaletteFiles] = useState<FileCandidate[]>([]);
  const [paletteLoading, setPaletteLoading] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [activeTurn, setActiveTurn] = useState(0);
  const turnItems = useMemo(
    () => buildTurnItems(activeSession?.messages ?? []),
    [activeSession?.messages],
  );
  /** 上下文预警条与输入框里的水位条共用同一个上限口径。 */
  const contextLimit = useMemo(
    () =>
      models.find((m) => m.key === selectedModel)?.context_limit ??
      models.find((m) => m.id === selectedModel)?.context_limit,
    [models, selectedModel],
  );
  // 右侧工作台按应用模式持久化：标签集合、激活项、宽度与树展开状态。
  // 终端进程活不过重启，读档时仍会丢弃 terminal 标签。
  const [workbench, setWorkbench] = useState<WorkbenchState>(() =>
    loadWorkbenchState(),
  );
  const modeState = workbench.modes[appMode];
  const tabsState: SidebarTabsState = {
    tabs: modeState.tabs,
    activeId: modeState.activeId,
    seq: modeState.seq,
  };
  const [rightbarFullscreen, setRightbarFullscreen] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [narrowExpanded, setNarrowExpanded] = useState(false);
  const [viewport, setViewport] = useState(() => window.innerWidth);

  useEffect(() => {
    const onResize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 命令审批事件（v0.8.0 C41）。绑在 Shell 上而不是审批卡里：
  // 用户可能正在设置页翻东西，后端照样会发请求，卡片挂载时再订阅就漏了。
  useEffect(() => {
    let unbind: (() => void) | undefined;
    let disposed = false;
    void bindApprovalEvents().then((un) => {
      if (disposed) un();
      else unbind = un;
    });
    return () => {
      disposed = true;
      unbind?.();
    };
  }, []);

  // 面板卸载后复位全屏态，避免下次打开仍是全屏（过渡 hook 不感知全屏）
  useEffect(() => {
    if (!rightbarShown) setRightbarFullscreen(false);
  }, [rightbarShown]);

  const narrow = viewport < SIDEBAR_AUTO_COLLAPSE;
  const sidebarIsCollapsed = narrow ? !narrowExpanded : sidebarCollapsed;
  const toggleSidebar = () => {
    // 窄视口下用户手动展开要能盖过自动折叠，不能点一下就弹回去
    if (narrow) setNarrowExpanded((v) => !v);
    else setSidebarCollapsed((v) => !v);
  };
  const cols = computeColumns(
    viewport,
    sidebarWidth,
    modeState.width,
    sidebarIsCollapsed,
    rightbarShown && !rightbarFullscreen,
  );
  // 轨道为 0（视口太窄）或全屏时右栏改走覆盖层，中栏保底宽度不受影响
  const rightbarOverlay = rightbarFullscreen || cols.rightbar === 0;
  const rightbarWidthPx = rightbarFullscreen
    ? Math.max(RIGHTBAR_MIN, viewport - cols.sidebar)
    : cols.rightbar || RIGHTBAR_MIN;

  /**
   * 打开一个标签。
   *
   * 同类标签的内容身份决定它是不是同一个：
   * - 文件 / 任务 / 用量 各只有一个，内容身份固定；
   * - 网页每次新开一个身份（不同标签各自独立的历史）；
   * - 终端用进程 id 当身份，所以开几个就是几个 shell。
   */
  const terminalSeq = useRef(0);
  const openSidebarTab = useCallback(
    (kind: SidebarTabKind, params?: Record<string, string>) => {
      // Aura Work：隐藏终端与代码文件树面板（入口与状态清洗同时兜底）
      if (appMode === "work" && (kind === "terminal" || kind === "files")) return;
      setWorkbench((prev) => {
        const cur = prev.modes[appMode];
        const state: SidebarTabsState = {
          tabs: cur.tabs,
          activeId: cur.activeId,
          seq: cur.seq,
        };
        let next = state;
        switch (kind) {
          case "start":
            next = openTab(state, "start", START_CONTENT_ID, "开始页");
            break;
          case "files":
            next = openTab(state, "files", "workspace", "文件");
            break;
          case "web":
            next = openTab(state, "web", `web:${crypto.randomUUID()}`, "新标签页", params);
            break;
          case "terminal": {
            terminalSeq.current += 1;
            const id = `term${terminalSeq.current}`;
            const n = state.tabs.filter((t) => t.kind === "terminal").length + 1;
            next = openTab(
              state,
              "terminal",
              terminalContentId(id),
              `终端 ${n}`,
              params,
            );
            break;
          }
          case "todo":
            next = openTab(state, "todo", "todo", "任务清单");
            break;
          case "usage":
            next = openTab(state, "usage", "usage", "用量");
            break;
          case "docs":
            next = openTab(state, "docs", "docs", "文档产物");
            break;
          case "research":
            next = openTab(state, "research", "research", "网页研究");
            break;
        }
        return setModeTabs(prev, appMode, next);
      });
    },
    [appMode],
  );

  /** 真正关闭标签：终端标签把对应 shell 进程一并结束，其它直接关闭。 */
  const performCloseTab = useCallback(
    (tabId: string) => {
      setWorkbench((prev) => {
        const cur = prev.modes[appMode];
        const state: SidebarTabsState = {
          tabs: cur.tabs,
          activeId: cur.activeId,
          seq: cur.seq,
        };
        const tab = state.tabs.find((t) => t.id === tabId);
        if (!tab) return prev;
        if (tab.kind === "terminal") {
          void disposeTerminalSession(tab.contentId.replace(/^terminal:/, ""));
        }
        return setModeTabs(prev, appMode, closeTab(state, tabId));
      });
    },
    [appMode],
  );

  /** 关闭标签：运行中的终端先二次确认，避免误关正在跑的命令。 */
  const closeSidebarTab = useCallback(
    (tabId: string) => {
      const tab = modeState.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      if (tab.kind === "terminal") {
        const id = tab.contentId.replace(/^terminal:/, "");
        if (getTerminalSession(id)?.status === "running") {
          void confirm({
            title: "关闭终端",
            message: `「${tab.title}」中仍有进程在运行，关闭后进程会被结束。`,
            confirmText: "关闭终端",
            danger: true,
          }).then((ok) => {
            if (ok) performCloseTab(tabId);
          });
          return;
        }
      }
      performCloseTab(tabId);
    },
    [modeState.tabs, confirm, performCloseTab],
  );

  useEffect(() => {
    saveWorkbenchState(workbench);
  }, [workbench]);

  // 切换会话或应用模式时清空 Work 文档附件草稿，避免附件串到别的对话/模式
  useEffect(() => {
    clearDocAttachments();
  }, [activeId, appMode, clearDocAttachments]);

  const activateSidebarTab = useCallback(
    (tabId: string) => {
      setWorkbench((prev) => {
        const cur = prev.modes[appMode];
        return setModeTabs(
          prev,
          appMode,
          activateTab(
            { tabs: cur.tabs, activeId: cur.activeId, seq: cur.seq },
            tabId,
          ),
        );
      });
    },
    [appMode],
  );

  const renameSidebarTab = useCallback(
    (tabId: string, title: string) => {
      setWorkbench((prev) => {
        const cur = prev.modes[appMode];
        return setModeTabs(
          prev,
          appMode,
          renameTab(
            { tabs: cur.tabs, activeId: cur.activeId, seq: cur.seq },
            tabId,
            title,
          ),
        );
      });
    },
    [appMode],
  );

  const setRightbarWidth = useCallback(
    (width: number) => {
      setWorkbench((prev) => {
        const cur = prev.modes[appMode];
        return updateModeState(prev, appMode, {
          ...cur,
          width: clampWidth(width, RIGHTBAR_MIN, RIGHTBAR_MAX),
        });
      });
    },
    [appMode],
  );

  /** 文件面板树视图展开的目录：按模式存进工作台状态，切换模式互不影响。 */
  const setTreeExpanded = useCallback(
    (paths: string[]) => {
      setWorkbench((prev) => {
        const cur = prev.modes[appMode];
        return updateModeState(prev, appMode, {
          ...cur,
          treeExpanded: paths,
        });
      });
    },
    [appMode],
  );

  /**
   * v0.7.0：拖入文件 → 把路径附加到输入框。
   *
   * 为什么不直接把文件内容塞进消息：模型的工具沙盒只允许工作区与
   * 路径白名单内的目录，让模型自己去读才是正确做法。这里负责的是
   * **把路径告诉用户自己**（用户在输入框里能看到、能改、能删）。
   *
   * 路径的可达性由后端判定（`check_allowlist_path`）：
   * - allow → 直接附加
   * - confirm → 附加，但提示「该目录需要先授权」
   * - reject → 不附加（系统目录、密钥目录）
   */
  const onDropPaths = useCallback(
    async (rawPaths: string[]) => {
      if (rawPaths.length === 0) return;
      let paths = rawPaths;
      // Aura Work：拖入的办公文档直接解析成附件（不要求路径在工作区/白名单内）
      if (appMode === "work") {
        const docs = rawPaths.filter((p) => isDocPath(p));
        if (docs.length > 0) {
          addDocAttachments(docs);
          setDropNotice(
            `已添加 ${docs.length} 个文档附件，解析完成后发送即可`,
          );
        }
        paths = rawPaths.filter((p) => !isDocPath(p));
        if (paths.length === 0) return;
      }

      // 逐个判定。**自身与父目录都判，取更严的那档**：
      // 拖入的可能是文件也可能是目录，字符串上看不出来，
      // 只判父目录会漏掉「名为 Desktop 的目录」这类情况。
      const verdicts: DropVerdict[] = [];
      for (const p of paths) {
        try {
          const own = await checkAllowlistPath(p);
          const parent = await checkAllowlistPath(parentDir(p));
          verdicts.push(stricter(own.level, parent.level));
        } catch {
          // 判定失败时不擅自丢弃用户的拖入：先附加，
          // 真正的可达性由模型侧的沙盒把关
          verdicts.push("unknown");
        }
      }

      const decision = decideDrop(paths, verdicts);
      if (decision.attach) {
        insertIntoInput(
          formatAttachment(paths.filter((_, i) => verdicts[i] !== "reject")),
        );
      }
      setDropNotice(decision.notice);
    },
    [insertIntoInput, appMode, addDocAttachments],
  );

  useDropZone({
    onDrop: (paths) => {
      void onDropPaths(paths);
    },
    onCancel: () => setDropNotice(null),
  });

  useEffect(() => {
    const el = scrollRef.current;
    if (view !== "chat" || !el) return;
    // 阈值与 ScrollToBottom 共用：两处不一致会出现「按钮还挂着却已经在
    // 自动跟随」这类割裂
    const nearBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeSession?.messages, view]);

  // 右侧时间线：滚动时反推当前轮次。锚点位置用 getBoundingClientRect
  // 相对滚动视口计算，不用 offsetTop —— 后者相对最近的 positioned 祖先，
  // 在这个布局里并不等于内容坐标。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || view !== "chat") return;
    const update = () => {
      const base = el.getBoundingClientRect().top;
      const anchors = Array.from(
        el.querySelectorAll<HTMLElement>("[data-turn]"),
      );
      const positions = anchors.map(
        (a) => a.getBoundingClientRect().top - base + el.scrollTop,
      );
      setActiveTurn(activeTurnAt(positions, el.scrollTop, el.clientHeight));
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    return () => el.removeEventListener("scroll", update);
  }, [activeSession?.messages, view]);

  const navigateToTurn = useCallback((turn: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const anchor = el.querySelector<HTMLElement>(`[data-turn="${turn}"]`);
    if (!anchor) return;
    const base = el.getBoundingClientRect().top;
    const top = Math.max(
      0,
      anchor.getBoundingClientRect().top - base + el.scrollTop - 16,
    );
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top, behavior: "smooth" });
    } else {
      el.scrollTop = top;
    }
  }, []);

  /** 供全局快捷键读取最新模式：effect 只注册一次监听，不能依赖 mode。 */
  const modeRef = useRef(mode);
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  // 全局快捷键已在前方声明；这里只取引用供 keydown 闭包读取最新键位。
  const shortcutsRef = useRef(shortcuts);
  // 直接赋值而非 effect：改完键位的那一帧就该生效，不能落后一个渲染周期
  shortcutsRef.current = shortcuts;

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.isComposing) return;
      // 无边框窗口里 WebView 的 F5 / Ctrl+R 会整页重载——白屏一下再把整个
      // 应用重新启动。这是固定保护，不作为可配置动作（否则用户一改就失去保护）。
      if (e.key === "F5" || (e.ctrlKey && e.key.toLowerCase() === "r")) {
        e.preventDefault();
        return;
      }
      const action = resolveAction(e, shortcutsRef.current);
      if (!action) return;
      e.preventDefault();
      switch (action) {
        case "newSession":
          newSession();
          setView("chat");
          break;
        // 模式循环：Tab 已还给焦点移动（WCAG 无键盘陷阱），改用组合键。
        case "cycleMode":
          // Aura Work 固定受限 Build 形态，无底部模式分段，不做切换
          if (appMode === "code") changeMode(nextMode(modeRef.current));
          break;
        case "openSessionSearch":
          setSearchOpen(true);
          break;
        case "openCommandPalette":
          setPaletteOpen((v) => !v);
          setPaletteQuery("");
          break;
        case "openSettings":
          setView((v) => (v === "settings" ? "chat" : "settings"));
          break;
        case "toggleSidebar":
          setSidebarCollapsed((v) => !v);
          break;
        case "toggleRightbar":
          if (rightbarShown) closeRightbar();
          else openRightbar();
          break;
        // 三个面板入口：Ctrl+P 在 WebView 里默认是「打印」，Ctrl+T 默认是
        // 「恢复刚关闭的标签页」，都必须先 preventDefault 再打开。
        case "openFiles":
          if (appMode === "work") {
            notify("error", "Aura Work 不提供工作区文件树，请切换到 Aura Code");
            break;
          }
          openRightbar();
          openSidebarTab("files");
          break;
        case "openWeb":
          openRightbar();
          openSidebarTab("web");
          break;
        case "openTerminal":
          if (appMode === "work") {
            notify("error", "Aura Work 不提供终端，请切换到 Aura Code");
            break;
          }
          openRightbar();
          openSidebarTab("terminal");
          break;
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    newSession,
    changeMode,
    appMode,
    openRightbar,
    closeRightbar,
    rightbarShown,
    openSidebarTab,
  ]);

  // v0.8.0：正式版吞掉 F12 / Ctrl+Shift+I/J/C，避免终端用户误开检查器。
  // 开发模式（pnpm tauri dev，import.meta.env.PROD=false）**完全不注册**
  // 这个监听，调试能力原样保留。用捕获阶段，抢在 WebView 处理之前。
  useEffect(() => {
    if (!import.meta.env.PROD) return;
    const block = (e: KeyboardEvent) => {
      if (!shouldBlockDevtools(true, e, isDeveloperModeEnabled())) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", block, true);
    return () => window.removeEventListener("keydown", block, true);
  }, []);

  // v0.8.1 P09：Esc 只关最上层浮层。捕获阶段抢在各浮层自己的监听之前，
  // 命中后 stopPropagation，避免一次 Esc 连关两层或关错层；栈为空时
  // 完全不拦截，小下拉等未入栈的浮层沿用各自的处理。
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (!closeTopOverlay()) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, []);

  // 新建 / 切换会话、从设置页返回对话后把焦点交回输入框
  useEffect(() => {
    if (view === "chat") focusInput();
  }, [view, activeId]);

  /**
   * 全局自定义右键菜单：WebView 原生菜单已在 main.tsx 被拦截。
   *
   * 只在这些目标上弹菜单：输入框/可编辑区（剪切/复制/粘贴/全选）、
   * 代码块（复制代码）、消息（复制全文）、选中文本（复制）；其他位置直接吞掉。
   */
  function onContextMenu(e: ReactMouseEvent) {
    e.preventDefault();
    const target = e.target instanceof Element ? e.target : null;
    // 右栏面板各自维护自定义菜单（ContextMenu + stopPropagation）；
    // 冒泡到这里说明没有命中，直接吞掉，不弹全局菜单也不清掉面板菜单。
    if (target?.closest("[data-workbench]")) return;

    const editable = findEditableTarget(target);
    if (editable) {
      editable.focus();
      const isField =
        editable instanceof HTMLInputElement ||
        editable instanceof HTMLTextAreaElement;
      let hasSelection = false;
      if (isField) {
        hasSelection =
          (editable.selectionStart ?? 0) !== (editable.selectionEnd ?? 0);
      } else {
        hasSelection = !!window.getSelection()?.toString();
      }
      setMenu({
        x: e.clientX,
        y: e.clientY,
        items: editableMenuItems({
          canCut: hasSelection,
          canCopy: hasSelection,
          onCut: () => {
            if (hasSelection) document.execCommand("cut");
          },
          onCopy: () => {
            if (hasSelection) document.execCommand("copy");
          },
          onPaste: () => void pasteTextInto(editable),
          onSelectAll: () => {
            if (isField) {
              editable.focus();
              editable.select();
            } else {
              document.execCommand("selectAll");
            }
          },
        }),
      });
      return;
    }

    // 代码块优先于消息：消息里的代码块要复制代码而不是全文。
    const codeEl = findCodeBlockTarget(target);
    if (codeEl) {
      setMenu({
        x: e.clientX,
        y: e.clientY,
        items: codeBlockMenuItems({
          onCopy: () => void copyText(codeEl.dataset.ctxCodeblock ?? ""),
        }),
      });
      return;
    }

    const msgEl = findMessageTarget(target);
    if (msgEl) {
      setMenu({
        x: e.clientX,
        y: e.clientY,
        items: messageMenuItems({
          onCopy: () => void copyText(msgEl.dataset.ctxMessage ?? ""),
        }),
      });
      return;
    }

    const sessionEl = target?.closest<HTMLElement>("[data-ctx-session]");
    if (sessionEl) {
      const id = sessionEl.dataset.ctxSession ?? "";
      setMenu({
        x: e.clientX,
        y: e.clientY,
        items: [
          { label: "重命名", onClick: () => startRename(id) },
          { label: "删除", danger: true, onClick: () => deleteSession(id) },
        ],
      });
      return;
    }

    const wsEl = target?.closest<HTMLElement>("[data-ctx-workspace]");
    if (wsEl) {
      const path = wsEl.dataset.ctxWorkspace ?? "";
      const items = workspaceMenuItems(path, workspace, (p) => {
        void confirm({
          title: "删除工作区",
          message: `将移除「${basename(p)}」的全部对话记录，磁盘文件不受影响。`,
          confirmText: "删除",
          danger: true,
        }).then((ok) => {
          if (ok) void removeWorkspace(p);
        });
      });
      if (items.length > 0) {
        setMenu({ x: e.clientX, y: e.clientY, items });
      }
      return;
    }

    // 普通选中文本：给「复制」。
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      const selected = selection.toString();
      setMenu({
        x: e.clientX,
        y: e.clientY,
        items: textMenuItems({
          onCopy: () => void copyText(selected),
        }),
      });
      return;
    }

    setMenu(null);
  }

  /**
   * 输入框的 props。开始界面与普通对话区用的是同一个输入框，
   * 只是外边距不同（`variant`），所以 props 抽成一份。
   */
  /**
   * 「继续上次」的目标会话。
   *
   * 目前会话没有 updated_at（F2 未落地），只能按列表顺序取最后一条有内容的；
   * 等时间戳补齐后换成按时间倒序，这里只改这一处。
   */
  const recentSession = [...sessions].reverse().find((s) => s.messages.length > 0);

  // ── 全局命令面板（Ctrl+K）────────────────────────────────────
  // 技能在打开时拉一次；文件随查询去后端捞（带 250ms 防抖，避免每敲一个字都发请求）。
  useEffect(() => {
    if (!paletteOpen) return;
    let live = true;
    listSkills()
      .then((rows) => {
        if (live) setPaletteSkills(rows);
      })
      .catch(() => {
        if (live) setPaletteSkills([]);
      });
    return () => {
      live = false;
    };
  }, [paletteOpen]);

  useEffect(() => {
    // Work 不暴露工作区文件树候选（v0.9.0），命令面板也不拉文件
    if (!paletteOpen || appMode === "work") {
      setPaletteFiles([]);
      setPaletteLoading(false);
      return;
    }
    const q = paletteQuery.trim();
    if (!q || !activeId) {
      setPaletteFiles([]);
      setPaletteLoading(false);
      return;
    }
    let live = true;
    setPaletteLoading(true);
    const timer = window.setTimeout(() => {
      listWorkspaceFiles(activeId, q, 8)
        .then((rows) => {
          if (live) setPaletteFiles(rows);
        })
        .catch(() => {
          if (live) setPaletteFiles([]);
        })
        .finally(() => {
          if (live) setPaletteLoading(false);
        });
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [paletteOpen, paletteQuery, activeId, appMode]);

  const pluginPaletteItems = useMemo<CommandItem[]>(
    () =>
      // 插件声明仅在部分应用模式适用时，其它模式不显示其命令入口
      pluginRuntimesForMode(pluginRuntimes, appMode).flatMap((r) =>
          r.commands.map((c) => ({
            id: `plugin:${r.id}:${c.id}`,
            label: c.label,
            detail: `插件 · ${r.name}`,
            icon: pluginIcon(r.sidebar?.icon ?? r.settings?.[0]?.icon),
            group: "action" as const,
          })),
        ),
    [pluginRuntimes, appMode],
  );

  const paletteItems = useMemo<CommandItem[]>(() => {
    if (!paletteOpen) return [];
    const work = appMode === "work";
    return [
      ...actionCommandItems({ mode, theme: theme.theme, appMode }),
      // sessions 由 store 按当前应用模式过滤，命令面板不串 Code / Work 会话
      ...sessionPaletteItems(sessions, paletteQuery),
      // 技能在 Work 保留；仅代码文件树候选属于 Code 专属
      ...skillPaletteItems(paletteSkills, paletteQuery),
      ...(work ? [] : filePaletteItems(paletteFiles)),
      ...pluginPaletteItems,
    ];
    // 只用到 theme.theme，其余主题字段变化不该重建列表
  }, [paletteOpen, mode, appMode, theme.theme, sessions, paletteQuery, paletteSkills, paletteFiles, pluginPaletteItems]);

  /** 执行面板项：按 id 前缀分派，动作项再看具体键。 */
  function runPaletteItem(item: CommandItem) {
    // 先记一次使用，下次打开时它自己会浮上来
    recordUse(item.id);
    const [kind, ...rest] = item.id.split(":");
    const value = rest.join(":");
    setPaletteOpen(false);
    if (kind === "session") {
      // value 形如 `{sessionId}:{messageIndex}`；目前只切会话，
      // 命中消息的定位留给会话内搜索（与 Ctrl+F 面板的现有行为一致）。
      const [sessionId] = value.split(":");
      void openSession(sessionId);
      return;
    }
    if (kind === "skill") {
      insertIntoInput(`/${value} `);
      return;
    }
    if (kind === "file") {
      insertIntoInput(`@${value}`);
      return;
    }
    if (kind === "plugin") {
      // value 形如 `{pluginId}:{commandId}`；命令由已启用插件声明
      const [pluginId] = value.split(":");
      const runtime = pluginRuntimes.find((r) => r.id === pluginId);
      const commandId = value.slice(pluginId.length + 1);
      const command = runtime?.commands.find((c) => c.id === commandId);
      if (runtime && command) {
        if (command.action === "open-view") {
          setView(pluginPath(runtime.entry));
        } else if (command.action === "open-settings") {
          const target =
            runtime.settings.find((s) => s.panel === "settings") ??
            runtime.settings[0];
          setSettingsSectionRequest(
            target ? `plugin:${runtime.id}:${target.id}` : null,
          );
          setView("settings");
        }
      }
      return;
    }
    // action:*
    if (value === "new") {
      void newSession();
      setView("chat");
    } else if (value.startsWith("appmode:")) {
      setAppMode(value.slice(8) as AppMode);
    } else if (value.startsWith("mode:")) {
      changeMode(value.slice(5) as typeof mode);
    } else if (value.startsWith("theme:")) {
      theme.setTheme(value.slice(6) as "light" | "dark" | "system");
    } else if (value === "settings") {
      setView("settings");
    } else if (value === "skills") {
      setView("skills");
    } else if (value === "mcp") {
      setView("mcp");
    } else if (value === "timeline") {
      setView("timeline");
    } else if (value.startsWith("workbench:")) {
      const action = value.slice("workbench:".length);
      if (action === "attach") {
        const ctx = getWorkbenchContext();
        const text = formatWorkbenchContext(ctx);
        if (!text) {
          notify("error", "当前没有可附加的工作台上下文");
        } else {
          insertIntoInput(text);
          notify("ok", "已附加当前工作台上下文");
          if (activeId) {
            void recordWorkbenchAction(
              activeId,
              `工作台：附加${ctx?.kind === "web" ? "网页" : ctx?.kind === "terminal" ? "终端目录" : "文件"}`,
              text,
            ).catch(() => {});
          }
        }
      } else if (action === "toggle") {
        if (rightbarShown) closeRightbar();
        else openRightbar();
      } else if (action === "start") {
        openRightbar();
        openSidebarTab("start");
      } else if (
        [
          "files",
          "terminal",
          "web",
          "docs",
          "research",
          "todo",
          "usage",
        ].includes(action)
      ) {
        if (appMode === "work" && (action === "files" || action === "terminal")) {
          return;
        }
        openRightbar();
        openSidebarTab(action as SidebarTabKind);
      }
    } else if (value === "export") {
      if (activeSession) {
        void downloadSessionZip(activeSession.id, activeSession.title)
          .then((ok) => {
            if (ok) notify("ok", "日志已导出");
          })
          .catch((e) => notify("error", `导出失败：${String(e)}`));
      }
    }
  }

  const inputProps = {
    busy,
    onSend: sendMessage,
    onStop: stop,
    models,
    selectedModel,
    onModelChange: setModel,
    mode,
    onModeChange: changeMode,
    workspace: activeSession?.workspace ?? "",
    onWorkspaceChange: setSessionWorkspace,
    workspaceLocked: activeSession ? activeSession.messages.length > 0 : false,
    sessionId: activeSession?.id ?? "",
    sessionTitle: activeSession?.title,
    lastUserMessage: lastUserMessageOf(activeSession),
    editPrefill,
    editing: editingUserIndex !== null,
    onCancelEdit: cancelEdit,
    onSubmit: submitMessage,
    // v0.9.0：应用模式（Work 隐藏模式分段与终端入口）与外部插入/文档附件接线
    appMode,
    inputInsert,
    docAttachments,
    onAddDocuments: addDocAttachments,
    onRemoveDocument: removeDocAttachment,
    onClearDocuments: clearDocAttachments,
  };

  /** 没有消息（或没有会话）→ 走开始界面 */
  const isEmptySession = (activeSession?.messages.length ?? 0) === 0;

  /**
   * 拖放提示：有些路径没被附加，或附加了但需要授权。
   * 这类信息必须说出来——用户看到路径进了输入框就以为
   * 模型一定能读，实际可能读不到。
   */
  const dropBanner = dropNotice ? (
    <div className={`mx-auto mb-2 ${CONTENT_WIDTH}`}>
      <div className="flex items-start gap-2 rounded-card border border-warning bg-surface px-3 py-1.5 text-xs text-primary">
        <TriangleAlert size={13} className="mt-0.5 shrink-0 text-warning" />
        <span className="min-w-0 flex-1">{dropNotice}</span>
        <button
          type="button"
          onClick={() => setDropNotice(null)}
          aria-label="关闭提示"
          className="shrink-0 rounded-md border border-line px-1.5 text-xs text-secondary transition-colors hover:border-brand"
        >
          关闭
        </button>
      </div>
    </div>
  ) : null;

  /**
   * 左右两栏共用一套拖拽。
   *
   * 旧实现把 ref 挂在 1px 宽的拖拽把手上，startWidth 拿到的是 1，
   * 于是 dx 无论怎么累加都被 clamp 成 300 —— 表现为「拖不动」。
   * 现在基准宽度直接取三栏求解的结果，并用 pointer capture 保证
   * 指针移出把手后仍能继续拖。
   */
  const dragRef = useRef<{
    side: "sidebar" | "rightbar";
    startX: number;
    startWidth: number;
  } | null>(null);

  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    dragRef.current = {
      side: "sidebar",
      startX: e.clientX,
      startWidth: cols.sidebar,
    };
  };

  const moveDrag = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    setSidebarWidth(clampWidth(d.startWidth + dx, SIDEBAR_MIN, SIDEBAR_MAX));
  };

  const endDrag = (e: React.PointerEvent) => {
    dragRef.current = null;
    const el = e.currentTarget as HTMLElement;
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
  };

  // 插件页视图：`plugin:<entry>`；只有已启用插件声明了该 entry 且宿主有对应
  // 渲染器时才可达。插件被禁用/卸载后自动退回对话视图，不留失效入口。
  const pluginEntry = view.startsWith("plugin:") ? view.slice("plugin:".length) : null;
  const PluginRenderer = pluginEntry ? PLUGIN_RENDERERS[pluginEntry] : undefined;
  const pluginAvailable =
    pluginEntry !== null &&
    pluginRuntimesForMode(pluginRuntimes, appMode).some(
      (r) => r.entry === pluginEntry,
    );
  useEffect(() => {
    if (!pluginEntry) return;
    if (!pluginsLoaded) return;
    if (!PluginRenderer || !pluginAvailable) setView("chat");
  }, [pluginEntry, PluginRenderer, pluginAvailable, pluginsLoaded, appMode, setView]);

  return (
    <div
      className="flex h-screen flex-col overflow-hidden bg-canvas text-primary"
      onContextMenu={onContextMenu}
    >
      <TitleBar
        onSearch={() => {
          setPaletteOpen(true);
          setPaletteQuery("");
        }}
      />

      <div className="flex min-h-0 flex-1 relative">
        <Sidebar
          view={view}
          navBlocks={navBlocks}
          activePanel={
            rightbarShown
              ? (tabsState.tabs.find((t) => t.id === tabsState.activeId)?.kind ??
                null)
              : null
          }
          onOpenSettings={() => {
            setSettingsSectionRequest(null);
            setView("settings");
          }}
          onNavigate={() => setView("chat")}
          width={cols.sidebar}
          collapsed={sidebarIsCollapsed}
          onToggleCollapsed={toggleSidebar}
        />
        {!sidebarIsCollapsed && (
          <div
            className="absolute top-0 bottom-0 z-10 w-1 cursor-col-resize hover:bg-brand/30"
            style={{ left: cols.sidebar - 2 }}
            onPointerDown={startDrag}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            aria-hidden
          />
        )}

        <main className="flex min-w-0 flex-1 flex-col bg-surface">
          {view === "settings" ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <SettingsPage
                onClose={() => setView("chat")}
                theme={theme}
                appMode={appMode}
                initialSection={settingsSectionRequest}
                onOpenPlugin={(entry) => setView(pluginPath(entry))}
                onRerunOnboarding={() => {
                  setWizardRun((n) => n + 1);
                  setWizardOpen(true);
                }}
                onReplaySpotlight={() => {
                  // 引导的目标多在对话界面，先切回对话再重放
                  setView("chat");
                  setSpotlightRun((n) => n + 1);
                  setSpotlightOpen(true);
                }}
              />
            </div>
          ) : pluginEntry && PluginRenderer && pluginAvailable ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <PluginRenderer onClose={() => setView("chat")} />
            </div>
          ) : view === "skills" ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <SkillsPage onClose={() => setView("chat")} />
            </div>
          ) : view === "mcp" ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <McpPage onClose={() => setView("chat")} />
            </div>
          ) : view === "timeline" ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <TimelinePage onClose={() => setView("chat")} />
            </div>
          ) : isEmptySession ? (
            /* 开始界面（v0.7.0）：图标 + 标题 → 输入框 → 示例内容，
               整体居中成一块。此前标题在消息区、输入框钉在窗口最底，
               两块离得很远，看着像两个不相干的区域。 */
            <>
              {dropBanner}
              <StartScreen
                appMode={appMode}
                onPick={(prompt) => insertIntoInput(prompt, "example")}
                recentSession={
                  recentSession
                    ? {
                        title: recentSession.title,
                        onOpen: () => {
                          void openSession(recentSession.id);
                          setView("chat");
                        },
                      }
                    : undefined
                }
              >
                <InputArea {...inputProps} variant="inline" showStatus={false} />
              </StartScreen>
            </>
          ) : (
            <>
              {/* relative 让回到底部按钮、右侧时间线以滚动区为定位基准 */}
              <div className="relative min-h-0 flex-1">
                {/* 右上角常驻「在…中打开 / 展开面板」按钮，消息区上边缘
                    必须下移让出它们的高度，否则第一条消息会被盖住。 */}
                <div ref={scrollRef} className="h-full overflow-y-auto">
                  <div className="pt-11">
                    <MessageList />
                  </div>
                </div>
                <TurnNavigator
                  items={turnItems}
                  activeTurn={activeTurn}
                  onNavigate={navigateToTurn}
                />
                <ScrollToBottom
                  scrollRef={scrollRef}
                  messagesLength={activeSession?.messages.length ?? 0}
                />
              </div>
              {dropBanner}
              {activeSession && <ApprovalCard sessionId={activeSession.id} />}
              <ContextWaterAlert contextLimit={contextLimit} />
              <StreamFailureBar />
              <InputArea {...inputProps} />
            </>
          )}
        </main>

        {/* 收起时**保持挂载**（仅 display:none），不卸载子组件：
            否则已打开的文件夹/网页/终端标签与内容会在收起后丢失，
            重新展开就是一张白板。 */}
        <RightSidebar
          shown={rightbarShown}
          closing={rightbarClosing}
          overlay={rightbarOverlay}
          fullscreen={rightbarFullscreen}
          widthPx={rightbarWidthPx}
          minWidth={RIGHTBAR_MIN}
          maxWidth={Math.min(RIGHTBAR_MAX, viewport * RIGHTBAR_MAX_RATIO)}
          onWidthChange={setRightbarWidth}
          onToggleFullscreen={() => setRightbarFullscreen((v) => !v)}
          onClose={closeRightbar}
          tabs={tabsState.tabs}
          activeId={tabsState.activeId}
          appMode={appMode}
          canClose={(tabId) => canCloseTab(tabsState, tabId)}
          onActivate={activateSidebarTab}
          onCloseTab={closeSidebarTab}
          onNewTab={openSidebarTab}
          onRenameTab={renameSidebarTab}
          sessionId={activeId}
          view={view}
          model={selectedModel}
          onOpenTab={openSidebarTab}
          onNavigateView={(v) => setView(v)}
          workspace={activeSession?.workspace || workspace}
          onInsertInput={insertIntoInput}
          onAddDocuments={addDocAttachments}
          onWorkspaceChange={setSessionWorkspace}
          treeExpanded={modeState.treeExpanded}
          onTreeExpandedChange={setTreeExpanded}
        />
        {rightbarShown && (
          <div
            className="absolute top-2 z-30"
            style={{ right: rightbarWidthPx + 8 }}
          >
            <OpenInMenu sessionId={activeId} workspace={workspace} appMode={appMode} />
          </div>
        )}
        {!rightbarShown && (
          <div className="absolute right-2 top-2 z-10 flex items-center gap-1">
            <OpenInMenu sessionId={activeId} workspace={workspace} appMode={appMode} />
            <button
              type="button"
              onClick={() => openRightbar()}
              aria-label="打开侧边面板"
              title="打开侧边面板"
              className="flex h-7 w-7 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
            >
              <PanelRight size={14} aria-hidden />
            </button>
          </div>
        )}
      </div>

      <ContextMenu state={menu} onClose={() => setMenu(null)} />

      {/* 全局轻提示：右下角堆叠，三处自建横条已归一到这里 */}
      <NoticeStack />

      {paletteOpen && (
        <CommandPalette
          appMode={appMode}
          items={paletteItems}
          loading={paletteLoading}
          onQueryChange={setPaletteQuery}
          onPick={runPaletteItem}
          onClose={() => setPaletteOpen(false)}
        />
      )}

      {searchOpen && (
        <SessionSearch
          sessions={sessions}
          onClose={() => setSearchOpen(false)}
          onOpenSession={(sessionId) => {
            void openSession(sessionId);
            setSearchOpen(false);
          }}
        />
      )}

      {/* 首次运行向导（应用内覆盖层）：读 onboarding_completed 决定是否弹出，
          重跑时用 key 重新挂载以回到第 1 步 */}
      {wizardOpen && (
        <OnboardingWizard
          key={wizardRun}
          theme={theme}
          onClose={() => {
            setWizardOpen(false);
            // 向导里可能刚装了插件市场，重拉一次让侧栏入口立即出现
            void refreshPlugins();
            // 首次向导完成后自动触发一次界面引导（已看过/重跑向导不打扰）
            if (!spotlightDoneRef.current) setSpotlightOpen(true);
          }}
        />
      )}

      {/* 轻量多步界面引导（Spotlight）：重放时用 key 重新挂载回到第 1 步 */}
      {spotlightOpen && (
        <Spotlight
          key={spotlightRun}
          onClose={() => {
            spotlightDoneRef.current = true;
            setSpotlightOpen(false);
          }}
        />
      )}

      {/* 删除工作区走统一确认（useConfirm），与删除会话、移除技能源同一基准线 */}
      {confirmDialog}

      {sideEffectPrompt && (
        <ConfirmDialog
          title="确认重做？"
          confirmText="仍然重做"
          danger
          busy={busy}
          onCancel={() => setSideEffectPrompt(null)}
          onConfirm={() => {
            const { userIndex, text, archive } = sideEffectPrompt;
            setSideEffectPrompt(null);
            void resendFrom(userIndex, text, { archive, force: true });
          }}
        >
          <div className="flex flex-col gap-3">
            <p className="text-sm leading-relaxed text-secondary">
              即将丢弃的内容包含写入或执行操作，重做可能会：
            </p>
            <ul className="ml-4 flex flex-col gap-1.5 text-sm">
              {sideEffectPrompt.targets.map((t, i) => (
                <li key={i} className="flex items-center gap-2">
                  <span className="font-mono text-sm">{t}</span>
                  <span className="text-secondary">（写入）</span>
                </li>
              ))}
              {sideEffectPrompt.execs > 0 && (
                <li className="flex items-center gap-2">
                  <span className="font-mono text-sm">{sideEffectPrompt.execs} 条命令</span>
                  <span className="text-secondary">（执行）</span>
                </li>
              )}
            </ul>
            <p className="text-xs text-secondary">
              点击「仍然重做」将忽略副作用强制重发；点击「取消」保留当前状态。
            </p>
          </div>
        </ConfirmDialog>
      )}
    </div>
  );
}

export default function App() {
  const themeApi = useTheme();

  // v0.8.1 P11：事件回调异常 / 未处理的 Promise 拒绝统一进 toast。
  // 装在 ErrorBoundary 外面，即便 Shell 崩了兜底也还活着。
  useEffect(() => installGlobalErrorHandlers(), []);

  return (
    <ErrorBoundary>
      <StoreProvider>
        <Shell theme={themeApi} />
      </StoreProvider>
    </ErrorBoundary>
  );
}
