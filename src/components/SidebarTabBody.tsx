/**
 * 右栏标签页的正文（v0.9.0）。
 *
 * 只做一件事：按标签种类挑出对应的 body 组件。
 * 外壳由 RightSidebar 统一管理，这里不碰布局。
 */
import { PANEL_BODIES } from "./PanelBodies";
import type { SidebarTab, SidebarTabKind } from "../lib/sidebarTabs";
import type { AppMode } from "../lib/appMode";
import type { View } from "./Sidebar";

interface Props {
  tab: SidebarTab;
  sessionId: string;
  view: View;
  model?: string;
  /** 该标签是不是当前激活的 */
  active: boolean;
  appMode?: AppMode;
  /** 开始页用它打开别的标签 */
  onOpen: (kind: SidebarTabKind, params?: Record<string, string>) => void;
  onRenameTab?: (tabId: string, title: string) => void;
  onNavigateView?: (view: View) => void;
  workspace?: string;
  onInsertInput?: (text: string) => void;
  onAddDocuments?: (paths: string[]) => void;
  onWorkspaceChange?: (path: string) => void | Promise<void>;
  treeExpanded?: string[];
  onTreeExpandedChange?: (paths: string[]) => void;
}

export function SidebarTabBody({
  tab,
  sessionId,
  view,
  model,
  active,
  appMode = "code",
  onOpen,
  onRenameTab,
  onNavigateView,
  workspace,
  onInsertInput,
  onAddDocuments,
  onWorkspaceChange,
  treeExpanded,
  onTreeExpandedChange,
}: Props) {
  const Body = PANEL_BODIES[tab.kind];
  if (!Body) {
    return (
      <p className="px-3 py-4 text-xs text-secondary">
        未注册的标签类型：{tab.kind}
      </p>
    );
  }
  return (
    <Body
      sessionId={sessionId}
      view={view}
      model={model}
      tab={tab}
      active={active}
      appMode={appMode}
      onOpen={onOpen}
      onRenameTab={onRenameTab}
      onNavigateView={onNavigateView}
      workspace={workspace}
      onInsertInput={onInsertInput}
      onAddDocuments={onAddDocuments}
      onWorkspaceChange={onWorkspaceChange}
      treeExpanded={treeExpanded}
      onTreeExpandedChange={onTreeExpandedChange}
    />
  );
}

export default SidebarTabBody;
