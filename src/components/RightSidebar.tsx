/**
 * 右侧工作台外壳（v0.9.0）。
 *
 * 从 App.tsx 抽出：宽度拖拽、折叠/全屏、40px 标签轨道与标签页舞台。
 * 所有标签保持挂载（非激活用 hidden），终端 PTY / iframe / 文件筛选都不会
 * 因切换标签或收起右栏而被销毁。
 */
import { useRef } from "react";
import { Maximize2, Minimize2, PanelRight } from "lucide-react";
import SidebarTabBar from "./SidebarTabBar";
import SidebarTabBody from "./SidebarTabBody";
import { clampWidth } from "../lib/columns";
import type { AppMode } from "../lib/appMode";
import type { SidebarTab, SidebarTabKind } from "../lib/sidebarTabs";
import type { View } from "./Sidebar";

export interface RightSidebarProps {
  shown: boolean;
  closing: boolean;
  overlay: boolean;
  fullscreen: boolean;
  widthPx: number;
  /** 拖拽时允许的宽度区间 */
  minWidth: number;
  maxWidth: number;
  onWidthChange: (width: number) => void;
  onToggleFullscreen: () => void;
  onClose: () => void;
  tabs: SidebarTab[];
  activeId: string;
  appMode: AppMode;
  canClose: (tabId: string) => boolean;
  onActivate: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: (kind: SidebarTabKind) => void;
  onRenameTab: (tabId: string, title: string) => void;
  sessionId: string;
  view: View;
  model?: string;
  onOpenTab: (kind: SidebarTabKind, params?: Record<string, string>) => void;
  onNavigateView?: (view: View) => void;
  workspace?: string;
  onInsertInput?: (text: string) => void;
  /** Work：把文档路径加入附件解析链路 */
  onAddDocuments?: (paths: string[]) => void;
  onWorkspaceChange?: (path: string) => void | Promise<void>;
  treeExpanded?: string[];
  onTreeExpandedChange?: (paths: string[]) => void;
}

export function RightSidebar({
  shown,
  closing,
  overlay,
  fullscreen,
  widthPx,
  minWidth,
  maxWidth,
  onWidthChange,
  onToggleFullscreen,
  onClose,
  tabs,
  activeId,
  appMode,
  canClose,
  onActivate,
  onCloseTab,
  onNewTab,
  onRenameTab,
  sessionId,
  view,
  model,
  onOpenTab,
  onNavigateView,
  workspace,
  onInsertInput,
  onAddDocuments,
  onWorkspaceChange,
  treeExpanded,
  onTreeExpandedChange,
}: RightSidebarProps) {
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  function startDrag(e: React.PointerEvent) {
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startWidth: widthPx };
  }

  function moveDrag(e: React.PointerEvent) {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    // 右栏在左边拖：向右拖 dx>0 应该变窄
    onWidthChange(clampWidth(d.startWidth - dx, minWidth, maxWidth));
  }

  function endDrag(e: React.PointerEvent) {
    dragRef.current = null;
    const el = e.currentTarget as HTMLElement;
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
  }

  return (
    <aside
      data-workbench
      data-spotlight="right-workbench"
      data-state={closing ? "closing" : shown ? "open" : "hidden"}
      className={`relative flex shrink-0 flex-col overflow-hidden border-l border-subtle bg-sidebar ${
        closing ? "rightbar-leave" : "rightbar-enter"
      } ${overlay ? "absolute right-0 top-0 bottom-0 z-20 shadow-lg" : ""} ${
        shown ? "" : "hidden"
      }`}
      style={{ width: widthPx }}
    >
      {!fullscreen && (
        <div
          className="group absolute left-0 top-0 bottom-0 z-10 w-1.5 cursor-col-resize"
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          aria-hidden
        >
          <span className="absolute left-1/2 top-1/2 h-12 w-px -translate-x-1/2 -translate-y-1/2 rounded-full bg-line transition-colors group-hover:bg-primary-500" />
        </div>
      )}
      <SidebarTabBar
        tabs={tabs}
        activeId={activeId}
        appMode={appMode}
        canClose={canClose}
        onActivate={onActivate}
        onClose={onCloseTab}
        onNew={onNewTab}
        onRename={onRenameTab}
        trailing={
          <>
            <button
              type="button"
              onClick={onToggleFullscreen}
              aria-label={fullscreen ? "退出面板全屏" : "面板全屏"}
              title={fullscreen ? "退出面板全屏" : "面板全屏"}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
            >
              {fullscreen ? (
                <Minimize2 size={14} aria-hidden />
              ) : (
                <Maximize2 size={14} aria-hidden />
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭面板"
              title="关闭面板"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
            >
              <PanelRight size={14} aria-hidden />
            </button>
          </>
        }
      />
      <div className="relative min-h-0 flex-1">
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={`absolute inset-0 flex flex-col ${
              tab.id === activeId ? "" : "hidden"
            }`}
          >
            <SidebarTabBody
              tab={tab}
              sessionId={sessionId}
              view={view}
              model={model}
              active={tab.id === activeId}
              appMode={appMode}
              onOpen={onOpenTab}
              onRenameTab={onRenameTab}
              onNavigateView={onNavigateView}
              workspace={workspace}
              onInsertInput={onInsertInput}
              onAddDocuments={onAddDocuments}
              onWorkspaceChange={onWorkspaceChange}
              treeExpanded={treeExpanded}
              onTreeExpandedChange={onTreeExpandedChange}
            />
          </div>
        ))}
      </div>
    </aside>
  );
}

export default RightSidebar;
