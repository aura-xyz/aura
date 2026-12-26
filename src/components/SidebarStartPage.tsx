/**
 * 右侧工作台开始页（v0.9.0）。
 *
 * 按 Code / Work 应用模式给出不同默认入口：Code 侧重文件、终端、浏览器与
 * 运行观测；Work 侧重文档产物、网页研究、任务清单与技能模板。
 * 工作区路径胶囊支持复制、定位资源管理器与切换目录。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  FilePlus2,
  FileSearch,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  LayoutGrid,
  ListTodo,
  NotebookPen,
  Sparkles,
  Terminal as TerminalIcon,
  type LucideIcon,
} from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import AnchoredMenu from "./AnchoredMenu";
import {
  getWorkspace,
  listWorkspaceDocuments,
  listWorkspaceFiles,
} from "../lib/api";
import { notify } from "../lib/notices";
import {
  listShells,
  preferredShell,
  rememberShell,
  type ShellProfile,
} from "../lib/terminal";
import { formatFileAttachment } from "../lib/workbenchComposer";
import type { AppMode } from "../lib/appMode";
import { useShortcuts } from "../hooks/useShortcuts";
import type { View } from "./Sidebar";

type MoreKind = "todo" | "usage" | "docs" | "research";

interface Props {
  appMode?: AppMode;
  sessionId?: string;
  workspace?: string;
  onWorkspaceChange?: (path: string) => void | Promise<void>;
  onInsertInput?: (text: string) => void;
  /** Work：选择本地办公文档交给附件解析链路 */
  onAddDocuments?: (paths: string[]) => void;
  onOpenFiles: () => void;
  onOpenWeb: () => void;
  onOpenTerminal: (shellPath?: string) => void;
  onOpenMore: (kind: MoreKind) => void;
  onOpenView?: (view: View) => void;
}

interface CardProps {
  icon: LucideIcon;
  title: string;
  description: string;
  shortcut?: string;
  onPick: () => void;
  aside?: ReactNode;
  /** 可展开类卡片（如「更多工具」）的展开态高亮与 aria-expanded */
  expanded?: boolean;
}

function shortcutLabel(raw: string): string {
  return raw.split("+").join(" + ");
}

/**
 * 工作区路径按资源管理器习惯展示：Windows 盘符路径统一用反斜杠
 * （`E:/test/code` → `E:\test\code`），POSIX 路径保持正斜杠。
 * 展示层只改渲染文本，交给后端的仍是原始路径。
 */
export function formatWorkspacePath(path: string): string {
  if (/^[A-Za-z]:\//.test(path)) {
    return path.replace(/\/+/g, "/").replace(/\//g, "\\");
  }
  return path;
}

function GuideCard({
  icon: Icon,
  title,
  description,
  shortcut,
  onPick,
  aside,
  expanded,
}: CardProps) {
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`打开${title}`}
      aria-expanded={expanded}
      data-expanded={expanded ? "true" : undefined}
      onClick={onPick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPick();
        }
      }}
      className={`flex w-full cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors ${
        expanded
          ? "border-default bg-subtle"
          : "border-subtle bg-elevated hover:border-default hover:bg-subtle"
      }`}
    >
      <span
        aria-hidden
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary-50 text-primary-500"
      >
        <Icon size={16} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1">
          <span className="truncate text-base font-medium leading-5 text-primary">
            {title}
          </span>
          {aside}
        </span>
        <span className="mt-0.5 block truncate text-sm leading-5 text-secondary">
          {description}
        </span>
      </span>
      {shortcut && (
        <kbd className="shrink-0 rounded-sm border border-subtle bg-subtle px-1.5 py-0.5 font-mono text-xs text-secondary">
          {shortcut}
        </kbd>
      )}
    </div>
  );
}

export function SidebarStartPage({
  appMode = "code",
  sessionId,
  workspace: workspaceProp,
  onWorkspaceChange,
  onInsertInput,
  onAddDocuments,
  onOpenFiles,
  onOpenWeb,
  onOpenTerminal,
  onOpenMore,
  onOpenView,
}: Props) {
  const [workspace, setWorkspace] = useState(workspaceProp ?? "");
  const [shellOpen, setShellOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreExpanded, setMoreExpanded] = useState(false);
  const [shells, setShells] = useState<ShellProfile[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [recent, setRecent] = useState<{ path: string; name: string }[]>([]);
  const [recentDocs, setRecentDocs] = useState<
    { path: string; name: string; ext: string }[]
  >([]);
  const shellAnchor = useRef<HTMLButtonElement>(null);
  const moreAnchor = useRef<HTMLButtonElement>(null);
  const shortcuts = useShortcuts();

  useEffect(() => {
    if (workspaceProp !== undefined) setWorkspace(workspaceProp);
  }, [workspaceProp]);

  useEffect(() => {
    setSelected(preferredShell());
    if (workspaceProp !== undefined) return;
    void getWorkspace()
      .then((path) => setWorkspace(path ?? ""))
      .catch(() => {});
  }, [workspaceProp]);

  // 最近修改文件：仅 Code 模式且拿到会话时拉一小段，失败静默
  useEffect(() => {
    if (appMode !== "code" || !sessionId || !workspace) {
      setRecent([]);
      return;
    }
    let live = true;
    setRecent([]);
    listWorkspaceFiles(sessionId, "", 5)
      .then((rows) => {
        if (!live) return;
        const files = (Array.isArray(rows) ? rows : [])
          .filter((r) => !r.is_dir)
          .slice(0, 5);
        setRecent(files.map((f) => ({ path: f.path, name: f.name })));
      })
      .catch(() => {
        if (live) setRecent([]);
      });
    return () => {
      live = false;
    };
  }, [appMode, sessionId, workspace]);

  // 最近产物：Work 模式列出工作区内的文档 / 表格 / PDF，失败静默
  useEffect(() => {
    if (appMode !== "work" || !sessionId || !workspace) {
      setRecentDocs([]);
      return;
    }
    let live = true;
    setRecentDocs([]);
    listWorkspaceDocuments(sessionId, 4)
      .then((rows) => {
        if (!live) return;
        const list = Array.isArray(rows) ? rows : [];
        setRecentDocs(
          list.slice(0, 4).map((d) => ({
            path: d.path,
            name: d.name,
            ext: d.ext,
          })),
        );
      })
      .catch(() => {
        if (live) setRecentDocs([]);
      });
    return () => {
      live = false;
    };
  }, [appMode, sessionId, workspace]);

  useEffect(() => {
    if (!shellOpen || shells !== null) return;
    let cancelled = false;
    listShells()
      .then((list) => {
        if (!cancelled) setShells(list);
      })
      .catch(() => {
        if (!cancelled) setShells([]);
      });
    return () => {
      cancelled = true;
    };
  }, [shellOpen, shells]);

  function pickShell(shell: ShellProfile) {
    rememberShell(shell.path);
    setSelected(shell.path);
    setShellOpen(false);
    onOpenTerminal(shell.path);
  }

  async function pickWorkspace() {
    try {
      const picked = await open({ directory: true, multiple: false });
      if (typeof picked !== "string" || !picked) return;
      if (onWorkspaceChange) await onWorkspaceChange(picked);
      setWorkspace(picked);
    } catch (e) {
      notify("error", `选择工作区失败：${String(e)}`);
    }
  }

  async function pickDocuments() {
    try {
      const picked = await open({
        multiple: true,
        filters: [
          {
            name: "办公文档",
            extensions: ["txt", "md", "markdown", "docx", "xlsx", "pdf"],
          },
        ],
      });
      const paths = Array.isArray(picked)
        ? picked.filter((p): p is string => typeof p === "string" && !!p)
        : typeof picked === "string" && picked
          ? [picked]
          : [];
      if (paths.length === 0) return;
      if (onAddDocuments) {
        onAddDocuments(paths);
        notify("ok", `已添加 ${paths.length} 份文档，解析完成后发送即可`);
      } else if (onInsertInput) {
        onInsertInput(formatFileAttachment(paths));
      }
    } catch (e) {
      notify("error", `选择文档失败：${String(e)}`);
    }
  }

  async function copyWorkspace() {
    if (!workspace) return;
    try {
      await navigator.clipboard.writeText(workspace);
      notify("ok", "已复制工作区路径");
    } catch (e) {
      notify("error", `复制失败：${String(e)}`);
    }
  }

  async function revealWorkspace() {
    if (!workspace) return;
    try {
      await revealItemInDir(workspace);
    } catch (e) {
      notify("error", `打开目录失败：${String(e)}`);
    }
  }

  const currentShell = shells?.find((s) => s.path === selected);
  const filesShortcut = shortcutLabel(shortcuts.openFiles);
  const terminalShortcut = shortcutLabel(shortcuts.openTerminal);
  const webShortcut = shortcutLabel(shortcuts.openWeb);

  return (
    <div className="scrollbar-thin flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-4">
      <div className="mx-auto mb-3 flex w-full max-w-[400px] flex-col gap-1.5">
        {workspace ? (
          <div className="flex w-full items-center gap-2 rounded-lg border border-subtle bg-elevated py-1.5 pl-2.5 pr-1.5">
            <FolderOpen size={14} className="shrink-0 text-primary-500" aria-hidden />
            <span
              className="min-w-0 flex-1 truncate font-mono text-sm text-secondary"
              title={formatWorkspacePath(workspace)}
            >
              {formatWorkspacePath(workspace)}
            </span>
            <span className="flex shrink-0 items-center gap-2.5">
              <button
                type="button"
                onClick={() => void copyWorkspace()}
                aria-label="复制工作区路径"
                title="复制工作区路径"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
              >
                <Copy size={12} aria-hidden />
              </button>
              <button
                type="button"
                onClick={() => void revealWorkspace()}
                aria-label="打开工作区目录"
                title="在资源管理器中打开"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
              >
                <ExternalLink size={12} aria-hidden />
              </button>
              <button
                type="button"
                onClick={() => void pickWorkspace()}
                aria-label="切换工作区"
                title="切换工作区"
                className="flex h-6 shrink-0 items-center rounded-md px-2 text-sm text-secondary transition-colors hover:bg-subtle hover:text-primary"
              >
                切换
              </button>
            </span>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void pickWorkspace()}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-default bg-elevated px-3 py-2 text-sm text-secondary transition-colors hover:border-primary-500/45 hover:text-primary"
          >
            <Folder size={13} aria-hidden />
            还没有工作区，选择文件夹开始
          </button>
        )}
      </div>

      <div className="mx-auto flex w-full max-w-[400px] flex-col gap-2">
        {appMode === "work" ? (
          <>
            <GuideCard
              icon={FileSearch}
              title="解析文档"
              description="选择 Word / Excel / PDF / 文本，解析后附加到对话"
              onPick={() => void pickDocuments()}
            />
            <GuideCard
              icon={FilePlus2}
              title="新建文档"
              description="描述文档主题，由 Aura 生成 Markdown 文稿"
              onPick={() =>
                onInsertInput?.("请帮我创建一份文档，主题：")
              }
            />
            <GuideCard
              icon={FileText}
              title="文档产物"
              description="查看本会话与工作区生成的文档产物"
              onPick={() => onOpenMore("docs")}
            />
            <GuideCard
              icon={NotebookPen}
              title="网页研究"
              description="浏览网页、摘录要点并整理成笔记"
              onPick={() => onOpenMore("research")}
            />
            <GuideCard
              icon={ListTodo}
              title="任务清单"
              description="同步计划步骤、勾选进度与重排任务"
              onPick={() => onOpenMore("todo")}
            />
            <GuideCard
              icon={Sparkles}
              title="技能与模板"
              description="浏览已安装技能与可复用模板"
              onPick={() => onOpenView?.("skills")}
            />
            <button
              type="button"
              aria-expanded={moreExpanded}
              onClick={() => setMoreExpanded((v) => !v)}
              className={`mt-1 inline-flex items-center gap-1 self-start rounded-md px-2 py-1 text-sm transition-colors hover:bg-subtle hover:text-primary ${
                moreExpanded ? "bg-subtle text-primary" : "text-secondary"
              }`}
            >
              {moreExpanded ? "收起更多工具" : "更多工具"}
              <ChevronDown
                size={12}
                aria-hidden
                className={`translate-y-px transition-transform ${
                  moreExpanded ? "rotate-180" : ""
                }`}
              />
            </button>
            {moreExpanded && (
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={onOpenWeb}
                  className="rounded-full border border-subtle bg-elevated px-2.5 py-1 text-sm text-secondary transition-colors hover:border-primary-500/45 hover:text-primary"
                >
                  浏览器
                </button>
                <button
                  type="button"
                  onClick={() => onOpenMore("usage")}
                  className="rounded-full border border-subtle bg-elevated px-2.5 py-1 text-sm text-secondary transition-colors hover:border-primary-500/45 hover:text-primary"
                >
                  用量统计
                </button>
              </div>
            )}
            {workspace && recentDocs.length > 0 && (
              <div className="mt-2">
                <div className="mb-1 px-1 text-xs font-semibold text-secondary">
                  最近产物
                </div>
                <div className="space-y-0.5">
                  {recentDocs.map((d) => (
                    <button
                      key={d.path}
                      type="button"
                      onClick={() => onOpenMore("docs")}
                      title={d.path}
                      className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-secondary transition-colors hover:bg-subtle hover:text-primary"
                    >
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-tertiary">
                        <FileText size={13} aria-hidden />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{d.name}</span>
                      <span className="shrink-0 font-mono text-[10px] uppercase text-tertiary">
                        {d.ext}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <GuideCard
              icon={Folder}
              title="工作区文件"
              description="浏览会话工作区的文件"
              shortcut={filesShortcut}
              onPick={onOpenFiles}
            />
            <GuideCard
              icon={TerminalIcon}
              title="新建终端"
              description="在会话工作区运行命令"
              shortcut={terminalShortcut}
              onPick={() => onOpenTerminal(selected ?? undefined)}
              aside={
                <button
                  type="button"
                  ref={shellAnchor}
                  aria-label="选择终端 shell"
                  aria-haspopup="menu"
                  aria-expanded={shellOpen}
                  onClick={(e) => {
                    e.stopPropagation();
                    setShellOpen((v) => !v);
                  }}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center self-center rounded-sm p-0 text-secondary transition-colors hover:bg-subtle hover:text-primary"
                >
                  <ChevronDown size={12} aria-hidden className="translate-y-px" />
                </button>
              }
            />
            <GuideCard
              icon={Globe}
              title="浏览器"
              description="浏览网页并摘录内容"
              shortcut={webShortcut}
              onPick={onOpenWeb}
            />
            <GuideCard
              icon={LayoutGrid}
              title="更多工具"
              description="任务清单、用量统计与时间线"
              expanded={moreExpanded}
              onPick={() => setMoreExpanded((v) => !v)}
              aside={
                <button
                  type="button"
                  ref={moreAnchor}
                  aria-label="展开更多工具"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMoreOpen((v) => !v);
                  }}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center self-center rounded-sm p-0 text-secondary transition-colors hover:bg-subtle hover:text-primary"
                >
                  <ChevronDown size={12} aria-hidden className="translate-y-px" />
                </button>
              }
            />
            {moreExpanded && (
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => onOpenMore("todo")}
                  className="rounded-full border border-subtle bg-elevated px-2.5 py-1 text-sm text-secondary transition-colors hover:border-primary-500/45 hover:text-primary"
                >
                  任务清单
                </button>
                <button
                  type="button"
                  onClick={() => onOpenMore("usage")}
                  className="rounded-full border border-subtle bg-elevated px-2.5 py-1 text-sm text-secondary transition-colors hover:border-primary-500/45 hover:text-primary"
                >
                  用量统计
                </button>
                <button
                  type="button"
                  onClick={() => onOpenView?.("timeline")}
                  className="rounded-full border border-subtle bg-elevated px-2.5 py-1 text-sm text-secondary transition-colors hover:border-primary-500/45 hover:text-primary"
                >
                  操作时间线
                </button>
              </div>
            )}
            {workspace && recent.length > 0 && (
              <div className="mt-2">
                <div className="mb-1 px-1 text-xs font-semibold text-secondary">
                  最近文件
                </div>
                <div className="space-y-0.5">
                  {recent.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => onInsertInput?.(`@${f.path}`)}
                      title={f.path}
                      className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-secondary transition-colors hover:bg-subtle hover:text-primary"
                    >
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-tertiary">
                        <FileText size={13} aria-hidden />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{f.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <AnchoredMenu
        open={shellOpen}
        anchorRef={shellAnchor}
        onClose={() => setShellOpen(false)}
      >
        {shells === null && (
          <p className="px-3 py-1.5 text-sm text-secondary">正在查找可用的 shell…</p>
        )}
        {shells !== null && shells.length === 0 && (
          <p className="px-3 py-1.5 text-sm text-secondary">没有找到可用的 shell</p>
        )}
        {shells?.map((shell) => (
          <button
            key={shell.path}
            type="button"
            role="menuitemradio"
            aria-checked={shell.path === selected}
            onClick={() => pickShell(shell)}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-primary transition-colors hover:bg-subtle"
          >
            <span className="min-w-0 flex-1 truncate">{shell.name}</span>
            {shell.path === selected && (
              <Check size={12} aria-hidden className="shrink-0 text-primary-500" />
            )}
          </button>
        ))}
      </AnchoredMenu>

      <AnchoredMenu
        open={moreOpen}
        anchorRef={moreAnchor}
        onClose={() => setMoreOpen(false)}
      >
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            setMoreOpen(false);
            onOpenMore("todo");
          }}
          className="flex w-full items-center px-3 py-1.5 text-left text-sm text-primary transition-colors hover:bg-subtle"
        >
          任务清单
        </button>
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            setMoreOpen(false);
            onOpenMore("usage");
          }}
          className="flex w-full items-center px-3 py-1.5 text-left text-sm text-primary transition-colors hover:bg-subtle"
        >
          用量统计
        </button>
      </AnchoredMenu>

      {currentShell && (
        <p className="mx-auto mt-3 w-full max-w-[400px] truncate text-center text-sm text-secondary">
          终端默认使用 {currentShell.name}
        </p>
      )}
    </div>
  );
}

export default SidebarStartPage;
