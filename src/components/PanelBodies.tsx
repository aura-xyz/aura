/**
 * 右栏标签页的组件侧注册（v0.9.0）。
 *
 * 注册表本身保持纯数据（lib/panels.ts），组件映射留在这里；
 * 新增一种标签 = 注册一条定义 + 在这里挂一个 body。
 */
import { Suspense, lazy, type ComponentType } from "react";
import {
  FileText,
  Folder,
  Gauge,
  Globe,
  LayoutGrid,
  ListTodo,
  NotebookPen,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import { panelRegistry, type PanelDefinition } from "../lib/panels";
import type { SidebarTab, SidebarTabKind } from "../lib/sidebarTabs";
import type { AppMode } from "../lib/appMode";
import type { View } from "./Sidebar";
import { FileBrowserPanel } from "./FileBrowserPanel";
import { WebBrowserPanel } from "./WebBrowserPanel";
import { UsagePanel } from "./UsagePanel";
import RightPanel from "./RightPanel";
import SidebarStartPage from "./SidebarStartPage";
import WorkDocsPanel from "./WorkDocsPanel";
import ResearchPanel from "./ResearchPanel";

const TerminalPanel = lazy(() => import("./TerminalPanel"));

export interface PanelContext {
  sessionId: string;
  view: View;
  model?: string;
  tab: SidebarTab;
  active: boolean;
  appMode?: AppMode;
  /** 打开别的标签（开始页 / 跨面板跳转） */
  onOpen: (kind: SidebarTabKind, params?: Record<string, string>) => void;
  /** 重命名标签 */
  onRenameTab?: (tabId: string, title: string) => void;
  /** 切换主区视图（开始页技能入口等） */
  onNavigateView?: (view: View) => void;
  /** 当前工作区路径 */
  workspace?: string;
  /** 向输入框插入文本（附加文件/摘录/指令） */
  onInsertInput?: (text: string) => void;
  /** Work：把文档路径交附件解析链路（解析完成随消息发送） */
  onAddDocuments?: (paths: string[]) => void;
  /** 切换当前工作区（未锁定会话） */
  onWorkspaceChange?: (path: string) => void | Promise<void>;
  /** 文件面板树视图展开的目录（按模式持久化） */
  treeExpanded?: string[];
  onTreeExpandedChange?: (paths: string[]) => void;
}

const DEFINITIONS: PanelDefinition[] = [
  { id: "start", label: "开始页", order: 5 },
  { id: "files", label: "文件", order: 10 },
  { id: "web", label: "网页", order: 20 },
  { id: "terminal", label: "终端", order: 25 },
  { id: "docs", label: "文档产物", order: 28 },
  { id: "todo", label: "任务", order: 30 },
  { id: "research", label: "研究", order: 32 },
  { id: "usage", label: "用量", order: 40 },
];

for (const def of DEFINITIONS) {
  if (!panelRegistry.has(def.id)) panelRegistry.register(def);
}

export const PANEL_ICONS: Record<string, LucideIcon> = {
  start: LayoutGrid,
  files: Folder,
  web: Globe,
  terminal: Terminal,
  todo: ListTodo,
  usage: Gauge,
  docs: FileText,
  research: NotebookPen,
};

export const PANEL_BODIES: Record<string, ComponentType<PanelContext>> = {
  start: ({
    appMode = "code",
    onOpen,
    onNavigateView,
    sessionId,
    workspace,
    onInsertInput,
    onAddDocuments,
    onWorkspaceChange,
  }: PanelContext) => (
    <SidebarStartPage
      appMode={appMode}
      sessionId={sessionId}
      workspace={workspace}
      onInsertInput={onInsertInput}
      onAddDocuments={onAddDocuments}
      onWorkspaceChange={onWorkspaceChange}
      onOpenFiles={() => onOpen("files")}
      onOpenWeb={() => onOpen("web")}
      onOpenTerminal={(shellPath) =>
        onOpen("terminal", shellPath ? { shell: shellPath } : undefined)
      }
      onOpenMore={(kind) => onOpen(kind)}
      onOpenView={(v) => onNavigateView?.(v)}
    />
  ),
  files: ({
    sessionId,
    workspace,
    onInsertInput,
    treeExpanded,
    onTreeExpandedChange,
  }: PanelContext) => (
    <FileBrowserPanel
      sessionId={sessionId}
      workspace={workspace}
      onInsertInput={onInsertInput}
      treeExpanded={treeExpanded}
      onTreeExpandedChange={onTreeExpandedChange}
    />
  ),
  web: ({ sessionId, tab, active, onRenameTab, onInsertInput }: PanelContext) => (
    <WebBrowserPanel
      tab={tab}
      active={active}
      sessionId={sessionId}
      onRenameTab={onRenameTab}
      onInsertInput={onInsertInput}
    />
  ),
  terminal: ({
    sessionId,
    tab,
    active,
    workspace,
    onInsertInput,
    onOpen,
  }: PanelContext) => (
    <Suspense
      fallback={
        <p className="px-3 py-4 text-xs text-secondary">正在加载终端…</p>
      }
    >
      <TerminalPanel
        sessionId={sessionId}
        terminalId={tab.contentId.replace(/^terminal:/, "")}
        shellPath={tab.params?.shell}
        workspace={workspace}
        terminalName={tab.title}
        active={active}
        onInsertInput={onInsertInput}
        onOpenFiles={() => onOpen("files")}
        onNewTerminal={() => onOpen("terminal")}
      />
    </Suspense>
  ),
  usage: ({ model }: PanelContext) => <UsagePanel model={model ?? ""} />,
  todo: ({ view }: PanelContext) =>
    view === "chat" ? (
      <RightPanel />
    ) : (
      <p className="px-3 py-4 text-xs text-secondary">任务面板只在对话视图可用</p>
    ),
  docs: ({
    sessionId,
    workspace,
    appMode,
    onInsertInput,
    onAddDocuments,
    onOpen,
  }: PanelContext) => (
    <WorkDocsPanel
      sessionId={sessionId}
      workspace={workspace}
      appMode={appMode}
      onInsertInput={onInsertInput}
      onAddDocuments={onAddDocuments}
      onOpenResearch={() => onOpen("research")}
    />
  ),
  research: ({ sessionId, onInsertInput, onOpen }: PanelContext) => (
    <ResearchPanel
      sessionId={sessionId}
      onInsertInput={onInsertInput}
      onOpenBrowser={() => onOpen("web")}
      onOpenDocs={() => onOpen("docs")}
    />
  ),
};
