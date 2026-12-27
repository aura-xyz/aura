/**
 * 右侧文件面板（v0.9.0 工作台重构）。
 *
 * - 双视图：路径下钻 / 树形懒加载（展开状态可持久化）；
 * - 当前目录筛选 + 工作区全文搜索（后端 search_workspace_files，命中高亮）；
 * - 预览：Markdown / 代码行号 / 图片 / 纯文本，截断提示保留；
 * - 右键自定义菜单：打开、资源管理器显示、复制路径/相对路径、附加到对话、
 *   重命名、删除（重命名/删除经后端审批）；
 * - 多选（Ctrl/⌘ 点击）附加到对话，行可拖拽到输入框（application/x-aura-path）；
 * - 权限外路径报错时展示只读提示。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  File as FileIcon,
  FileCode2,
  FileJson,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  MoreHorizontal,
  RefreshCw,
  Search,
  WrapText,
  X,
} from "lucide-react";
import HelpTip from "./ui/HelpTip";
import {
  createWorkspaceFile,
  deleteWorkspaceEntry,
  listDirectory,
  readFileStream,
  renameWorkspaceEntry,
  searchWorkspaceFiles,
  type DirEntry,
  type SearchHit,
} from "../lib/api";
import { directoryNotice, truncationNotice } from "../lib/filePreview";
import { notify } from "../lib/notices";
import { copyText } from "../lib/clipboard";
import { formatCodeQuote, formatFileAttachment } from "../lib/workbenchComposer";
import {
  clearWorkbenchContext,
  publishWorkbenchContext,
} from "../lib/workbenchContext";
import Markdown from "./Markdown";
import ContextMenu, { type MenuState } from "./ContextMenu";
import { assetUrl } from "../lib/assetUrl";
import {
  FILE_KIND_TINT,
  fileKindOf,
  sortEntries,
  type FileKind,
} from "../lib/fileIcon";

interface Props {
  sessionId: string;
  workspace?: string;
  treeExpanded?: string[];
  onTreeExpandedChange?: (paths: string[]) => void;
  onInsertInput?: (text: string) => void;
}

interface Crumb {
  path: string;
  name: string;
}

interface PreviewState {
  name: string;
  path: string;
  content: string;
  absolute_path?: string;
  total_bytes?: number;
  sent_bytes?: number;
}

function formatSize(bytes: number): string {
  if (bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function shortTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const KIND_ICON = {
  markdown: FileText,
  code: FileCode2,
  data: FileJson,
  image: ImageIcon,
  style: FileCode2,
  text: FileIcon,
} as const;

function KindIcon({ kind, size = 14 }: { kind: FileKind; size?: number }) {
  const Icon = KIND_ICON[kind];
  return <Icon size={size} className={`shrink-0 ${FILE_KIND_TINT[kind]}`} />;
}

function highlight(text: string, query: string) {
  const q = query.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const ql = q.toLowerCase();
  const out: ReactNode[] = [];
  let from = 0;
  let idx = lower.indexOf(ql);
  let key = 0;
  while (idx >= 0) {
    if (idx > from) out.push(text.slice(from, idx));
    out.push(
      <mark
        key={key++}
        className="rounded-xs bg-warning-bg px-0.5 text-primary"
      >
        {text.slice(idx, idx + q.length)}
      </mark>,
    );
    from = idx + q.length;
    idx = lower.indexOf(ql, from);
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

export function FileBrowserPanel({
  sessionId,
  workspace,
  treeExpanded: treeExpandedProp,
  onTreeExpandedChange,
  onInsertInput,
}: Props) {
  const hasWorkspace = Boolean(workspace && workspace.trim());
  const [mode, setMode] = useState<"tree" | "breadcrumb">("breadcrumb");
  const [stack, setStack] = useState<Crumb[]>([{ path: "/", name: "工作区" }]);

  const [localExpanded, setLocalExpanded] = useState<Set<string>>(
    () => new Set(treeExpandedProp ?? []),
  );
  const [treeChildren, setTreeChildren] = useState<Record<string, DirEntry[]>>({});
  const [treeLoading, setTreeLoading] = useState<Set<string>>(new Set());
  const treeExpanded = treeExpandedProp
    ? new Set(treeExpandedProp)
    : localExpanded;

  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [dirTotal, setDirTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [query, setQuery] = useState("");
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(
    null,
  );
  const [searchMode, setSearchMode] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [opBusy, setOpBusy] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const newInputRef = useRef<HTMLInputElement>(null);
  // 会话/工作区切换后让在途请求失效，避免旧工作区的列表回填到新状态
  const loadSeqRef = useRef(0);

  const current = stack[stack.length - 1];

  async function load(path: string) {
    if (!hasWorkspace) {
      setEntries([]);
      setDirTotal(0);
      return;
    }
    setLoading(true);
    setError(null);
    const seq = loadSeqRef.current;
    try {
      const listing = await listDirectory(sessionId, path);
      if (seq !== loadSeqRef.current) return;
      setEntries(listing.entries);
      setDirTotal(listing.total);
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setEntries([]);
      setDirTotal(0);
      setError(typeof e === "string" ? e : "读取目录失败");
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }

  async function loadTreeNode(nodePath: string) {
    if (!hasWorkspace) return;
    const seq = loadSeqRef.current;
    setTreeLoading((s) => new Set(s).add(nodePath));
    try {
      const listing = await listDirectory(sessionId, nodePath);
      if (seq !== loadSeqRef.current) return;
      setTreeChildren((c) => ({ ...c, [nodePath]: listing.entries }));
    } catch {
      if (seq === loadSeqRef.current) {
        setTreeChildren((c) => ({ ...c, [nodePath]: [] }));
      }
    } finally {
      setTreeLoading((s) => {
        const n = new Set(s);
        n.delete(nodePath);
        return n;
      });
    }
  }

  function refresh() {
    if (mode === "tree") {
      setTreeChildren({});
      void loadTreeNode("/");
      for (const p of treeExpanded) void loadTreeNode(p);
    } else {
      void load(current.path);
    }
  }

  // 切换会话或工作区（含变为未选）时清空旧目录状态，避免残留上一工作区的列表项与预览。
  // 放在加载 effect 之前：先递增序号让在途请求失效，再发起新目录加载。
  useEffect(() => {
    loadSeqRef.current += 1;
    setStack([{ path: "/", name: "工作区" }]);
    setEntries([]);
    setDirTotal(0);
    setTreeChildren({});
    setPreview(null);
    setSelected(new Set());
    setSearchHits(null);
    setQuery("");
    setSearchQuery("");
    setSearchMode(false);
    setRenaming(null);
    setCreating(false);
    setError(null);
    clearWorkbenchContext("files");
  }, [sessionId, workspace]);

  useEffect(() => {
    if (!hasWorkspace) {
      setEntries([]);
      setDirTotal(0);
      setTreeChildren({});
      setLoading(false);
      setError(null);
      return;
    }
    if (mode === "breadcrumb") {
      void load(current.path);
      setPreview(null);
    } else {
      void loadTreeNode("/");
      const expanded = treeExpandedProp ?? [...localExpanded];
      for (const p of expanded) void loadTreeNode(p);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, workspace, hasWorkspace, mode, current.path]);

  useEffect(() => {
    if (renaming) renameInputRef.current?.focus();
  }, [renaming]);

  // 预览文件时登记工作台上下文，供命令面板「附加当前上下文」使用
  useEffect(() => {
    if (preview) {
      publishWorkbenchContext({
        kind: "files",
        title: preview.name,
        path: preview.path,
      });
    } else {
      clearWorkbenchContext("files");
    }
  }, [preview?.path, preview?.name]);
  useEffect(
    () => () => clearWorkbenchContext("files"),
    [],
  );
  useEffect(() => {
    if (creating) newInputRef.current?.focus();
  }, [creating]);

  function updateExpanded(next: Set<string>) {
    if (onTreeExpandedChange) onTreeExpandedChange([...next]);
    else setLocalExpanded(next);
  }

  function enterDir(entry: DirEntry) {
    setStack((s) => [...s, { path: entry.path, name: entry.name }]);
    setQuery("");
  }
  function goUp() {
    setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
  }

  function toggleTreeNode(entry: DirEntry) {
    const next = new Set(treeExpanded);
    if (next.has(entry.path)) {
      next.delete(entry.path);
    } else {
      next.add(entry.path);
      if (!treeChildren[entry.path]) void loadTreeNode(entry.path);
    }
    updateExpanded(next);
  }

  async function openFile(entry: DirEntry | SearchHit) {
    const path = entry.path;
    const name = path.split("/").filter(Boolean).pop() ?? path;
    const kind = fileKindOf(name);
    setWrap(kind === "markdown" || kind === "text");
    setCopied(false);
    setImgFailed(false);
    if (kind === "image") {
      if ("absolute_path" in entry && entry.absolute_path) {
        setPreview({
          name,
          path,
          content: "",
          absolute_path: entry.absolute_path,
        });
      } else {
        try {
          const result = await readFileStream(sessionId, path);
          setPreview({ name, path, content: result.content });
        } catch {
          setPreview({
            name,
            path,
            content: "图片预览需要绝对路径，请从目录列表打开",
          });
        }
      }
      return;
    }
    try {
      const result = await readFileStream(sessionId, path);
      setPreview({
        name,
        path,
        content: result.content,
        total_bytes: result.total_bytes,
        sent_bytes: result.sent_bytes,
      });
    } catch (e) {
      setPreview({
        name,
        path,
        content: `无法预览：${typeof e === "string" ? e : String(e)}`,
      });
    }
  }

  async function runSearch() {
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    setSearching(true);
    try {
      const hits = await searchWorkspaceFiles(sessionId, q, 40);
      setSearchHits(Array.isArray(hits) ? hits : []);
    } catch (e) {
      notify("error", `搜索失败：${String(e)}`);
      setSearchHits([]);
    } finally {
      setSearching(false);
    }
  }

  async function commitRename(entry: DirEntry) {
    const value = renaming?.value.trim() ?? "";
    setRenaming(null);
    if (!value || value === entry.name) return;
    setOpBusy(true);
    try {
      await renameWorkspaceEntry(sessionId, entry.path, value);
      refresh();
    } catch (e) {
      notify("error", `重命名失败：${String(e)}`);
    } finally {
      setOpBusy(false);
    }
  }

  async function removeEntry(entry: DirEntry) {
    setOpBusy(true);
    try {
      await deleteWorkspaceEntry(sessionId, entry.path);
      if (preview?.path === entry.path) setPreview(null);
      refresh();
    } catch (e) {
      notify("error", `删除失败：${String(e)}`);
    } finally {
      setOpBusy(false);
    }
  }

  async function commitCreate() {
    const name = newName.trim();
    setCreating(false);
    if (!name) return;
    const base = mode === "breadcrumb" ? current.path : "/";
    const target = `${base.replace(/\/$/, "")}/${name}`;
    setOpBusy(true);
    try {
      await createWorkspaceFile(sessionId, target, "");
      setNewName("");
      refresh();
    } catch (e) {
      notify("error", `新建文件失败：${String(e)}`);
    } finally {
      setOpBusy(false);
    }
  }

  function attachPaths(paths: string[]) {
    if (!onInsertInput) {
      notify("error", "当前面板未连接输入框");
      return;
    }
    const text = formatFileAttachment(paths);
    if (!text) return;
    onInsertInput(text);
    notify("ok", paths.length > 1 ? `已附加 ${paths.length} 个文件到对话` : "已附加到对话");
    setSelected(new Set());
  }

  function entryMenu(entry: DirEntry, x: number, y: number) {
    const items = [
      {
        label: entry.is_dir ? "打开目录" : "预览",
        onClick: () => (entry.is_dir ? enterDir(entry) : void openFile(entry)),
      },
      ...(entry.absolute_path
        ? [
            {
              label: "在资源管理器中显示",
              onClick: () => {
                void import("@tauri-apps/plugin-opener")
                  .then(({ revealItemInDir }) =>
                    revealItemInDir(entry.absolute_path as string),
                  )
                  .catch((e) => notify("error", `打开目录失败：${String(e)}`));
              },
            },
          ]
        : []),
      {
        label: "复制路径",
        onClick: () => void copyText(entry.absolute_path || entry.path),
      },
      {
        label: "复制相对路径",
        onClick: () => void copyText(entry.path),
      },
      {
        label: "附加到对话",
        onClick: () => attachPaths([entry.path]),
      },
      {
        label: "重命名",
        onClick: () => setRenaming({ path: entry.path, value: entry.name }),
      },
      {
        label: "删除",
        danger: true,
        onClick: () => void removeEntry(entry),
      },
    ];
    setMenu({ x, y, items });
  }

  const previewKind = preview ? fileKindOf(preview.name) : "text";
  const lineCount = preview ? preview.content.split("\n").length : 0;

  if (!hasWorkspace) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-sidebar px-6 text-center">
        <FolderOpen size={22} className="text-tertiary" aria-hidden />
        <div className="flex items-center gap-1.5">
          <p className="text-sm text-secondary">尚未选择工作区</p>
          <HelpTip label="在开始页或输入框旁选择文件夹后，这里会列出工作区文件" />
        </div>
      </div>
    );
  }
  const previewNotice = preview
    ? truncationNotice(preview.total_bytes ?? 0, preview.sent_bytes ?? 0)
    : null;
  const dirNotice = directoryNotice(dirTotal, entries.length);
  const visible = sortEntries(entries).filter((e) =>
    query.trim() ? e.name.toLowerCase().includes(query.trim().toLowerCase()) : true,
  );

  function copyPreview() {
    if (!preview) return;
    const text =
      previewKind === "image" ? (preview.absolute_path ?? "") : preview.content;
    if (!text) return;
    void copyText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  }

  function quoteSelection() {
    if (!preview) return;
    const selectedText = window.getSelection()?.toString().trim() ?? "";
    if (!selectedText) {
      notify("error", "请先在预览中选中要引用的内容");
      return;
    }
    if (!onInsertInput) {
      notify("error", "当前面板未连接输入框");
      return;
    }
    onInsertInput(formatCodeQuote({ path: preview.path, content: selectedText }));
    notify("ok", "已引用选中内容到输入框");
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-sidebar">
      {/* 工具栏：树形/路径视图、筛选/搜索、新建、刷新 */}
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-subtle px-2">
        <div className="flex items-center rounded-md border border-subtle bg-subtle p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMode("tree")}
            aria-pressed={mode === "tree"}
            className={`rounded-sm px-2 py-0.5 transition-colors ${
              mode === "tree"
                ? "bg-elevated text-primary shadow-xs"
                : "text-secondary hover:text-primary"
            }`}
          >
            树形
          </button>
          <button
            type="button"
            onClick={() => setMode("breadcrumb")}
            aria-pressed={mode === "breadcrumb"}
            className={`rounded-sm px-2 py-0.5 transition-colors ${
              mode === "breadcrumb"
                ? "bg-elevated text-primary shadow-xs"
                : "text-secondary hover:text-primary"
            }`}
          >
            路径
          </button>
        </div>
        <div className="relative flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md border border-subtle bg-elevated px-2">
          <Search size={12} className="shrink-0 text-tertiary" aria-hidden />
          <input
            value={searchMode ? searchQuery : query}
            onChange={(e) =>
              searchMode ? setSearchQuery(e.target.value) : setQuery(e.target.value)
            }
            onKeyDown={(e) => {
              if (searchMode && e.key === "Enter") void runSearch();
            }}
            placeholder={searchMode ? "搜索工作区内容…" : "筛选当前目录…"}
            aria-label={searchMode ? "搜索工作区内容" : "筛选当前目录"}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-xs text-primary outline-none placeholder:text-tertiary"
          />
          {(searchMode ? searchQuery : query) && (
            <button
              type="button"
              onClick={() => {
                if (searchMode) {
                  setSearchQuery("");
                  setSearchHits(null);
                } else setQuery("");
              }}
              aria-label="清除筛选"
              className="shrink-0 rounded-sm p-0.5 text-secondary hover:bg-subtle hover:text-primary"
            >
              <X size={11} />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => {
            setSearchMode((v) => {
              const next = !v;
              if (!next) setSearchHits(null);
              return next;
            });
            setPreview(null);
          }}
          aria-label="全文搜索"
          aria-pressed={searchMode}
          title="搜索工作区内容"
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-subtle hover:text-primary ${
            searchMode ? "bg-primary-50 text-primary-500" : "text-secondary"
          }`}
        >
          <Search size={14} />
        </button>
        <button
          type="button"
          onClick={() => {
            setCreating(true);
            setNewName("");
            setPreview(null);
          }}
          aria-label="新建文件"
          title="新建文件"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
        >
          <FilePlus2 size={14} />
        </button>
        <button
          type="button"
          onClick={refresh}
          aria-label="刷新"
          title="刷新"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
        >
          <RefreshCw
            size={14}
            className={
              mode === "tree"
                ? treeLoading.has("/")
                  ? "animate-spin"
                  : ""
                : loading
                  ? "animate-spin"
                  : ""
            }
          />
        </button>
      </div>

      {/* 路径模式：面包屑导航 */}
      {mode === "breadcrumb" && !preview && !searchMode && (
        <div className="flex shrink-0 items-center gap-1 border-b border-subtle px-2 py-1 text-xs text-secondary">
          {stack.length > 1 && (
            <button
              type="button"
              onClick={goUp}
              aria-label="返回上一级"
              title="返回上一级"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-subtle hover:text-primary"
            >
              <FolderOpen size={13} />
            </button>
          )}
          <nav className="flex min-w-0 items-center gap-0.5" aria-label="路径">
            {stack.map((crumb, i) => (
              <span key={i} className="flex items-center gap-0.5">
                {i > 0 && <ChevronRight size={11} className="shrink-0" />}
                <button
                  type="button"
                  onClick={() => setStack((s) => s.slice(0, i + 1))}
                  aria-current={i === stack.length - 1 ? "location" : undefined}
                  className={`max-w-[10rem] truncate rounded-sm px-1 hover:text-primary ${
                    i === stack.length - 1 ? "font-medium text-primary" : ""
                  }`}
                >
                  {crumb.name}
                </button>
              </span>
            ))}
          </nav>
        </div>
      )}

      {/* 多选操作条 */}
      {selected.size > 0 && !preview && !searchMode && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-subtle bg-primary-50/60 px-3 py-1.5 text-xs">
          <span className="text-secondary">已选 {selected.size} 项</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => attachPaths([...selected])}
              className="rounded-md bg-primary-500 px-2 py-0.5 text-xs font-medium text-inverse transition-colors hover:bg-primary-600"
            >
              附加到对话
            </button>
            <button
              type="button"
              onClick={() => setSelected(new Set())}
              className="rounded-md px-1.5 py-0.5 text-xs text-secondary hover:bg-subtle hover:text-primary"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* 新建文件输入条 */}
      {creating && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-subtle bg-elevated px-2 py-1.5">
          <FilePlus2 size={13} className="shrink-0 text-secondary" aria-hidden />
          <input
            ref={newInputRef}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitCreate();
              if (e.key === "Escape") setCreating(false);
            }}
            placeholder="新文件名（如 notes.md）"
            aria-label="新文件名"
            spellCheck={false}
            className="h-7 min-w-0 flex-1 rounded-md border border-subtle bg-sidebar px-2 text-xs text-primary outline-none focus:border-primary-500/45"
          />
          <button
            type="button"
            onClick={() => void commitCreate()}
            disabled={opBusy || !newName.trim()}
            className="rounded-md bg-primary-500 px-2 py-1 text-xs font-medium text-inverse disabled:opacity-40"
          >
            创建
          </button>
          <button
            type="button"
            onClick={() => setCreating(false)}
            aria-label="取消新建"
            className="rounded-md p-1 text-secondary hover:bg-subtle hover:text-primary"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {preview ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-1.5 border-b border-subtle bg-elevated px-2 py-1.5 text-xs">
            <KindIcon kind={previewKind} size={13} />
            <span
              className="min-w-0 flex-1 truncate font-medium text-primary"
              title={preview.path}
            >
              {preview.name}
            </span>
            {previewKind !== "image" && (
              <span className="shrink-0 tabular-nums text-secondary">
                {lineCount} 行
              </span>
            )}
            {previewKind !== "markdown" && previewKind !== "image" && (
              <button
                type="button"
                onClick={() => setWrap((v) => !v)}
                aria-pressed={wrap}
                aria-label="自动换行"
                title={wrap ? "关闭自动换行" : "开启自动换行"}
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-subtle ${
                  wrap ? "text-primary" : "text-secondary"
                }`}
              >
                <WrapText size={13} />
              </button>
            )}
            {previewKind !== "image" && (
              <button
                type="button"
                onClick={quoteSelection}
                aria-label="引用选中内容"
                title="引用选中内容到输入框"
                className="shrink-0 rounded-md px-1.5 py-1 text-xs text-secondary transition-colors hover:bg-subtle hover:text-primary"
              >
                引用
              </button>
            )}
            <button
              type="button"
              onClick={() => attachPaths([preview.path])}
              aria-label="附加到对话"
              title="附加到对话"
              className="shrink-0 rounded-md px-1.5 py-1 text-xs text-secondary transition-colors hover:bg-subtle hover:text-primary"
            >
              附加
            </button>
            <button
              type="button"
              onClick={copyPreview}
              aria-label="复制内容"
              title="复制内容"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
            >
              {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
            </button>
            <button
              type="button"
              onClick={() => setPreview(null)}
              aria-label="关闭预览"
              title="关闭预览"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
            >
              <X size={13} />
            </button>
          </div>

          {previewNotice && (
            <div className="shrink-0 border-b border-subtle bg-warning-bg/60 px-3 py-1.5 text-xs text-secondary">
              {previewNotice}
            </div>
          )}

          {previewKind === "image" && preview.absolute_path ? (
            imgFailed ? (
              <div className="scrollbar-thin min-h-0 flex-1 overflow-auto p-3 text-xs text-danger">
                图片加载失败：可能不在已授权目录内，或后端资产协议未启用。
              </div>
            ) : (
              <div className="scrollbar-thin flex min-h-0 flex-1 items-center justify-center overflow-auto bg-surface-sunken p-3">
                <img
                  src={assetUrl(preview.absolute_path)}
                  alt={preview.name}
                  className="max-h-full max-w-full object-contain"
                  onError={() => setImgFailed(true)}
                />
              </div>
            )
          ) : previewKind === "markdown" ? (
            <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-3">
              <Markdown content={preview.content} />
            </div>
          ) : wrap ? (
            <pre className="scrollbar-thin min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-sm leading-[1.65] text-primary">
              {preview.content}
            </pre>
          ) : (
            <div className="scrollbar-thin flex min-h-0 flex-1 overflow-auto font-mono text-sm leading-[1.65]">
              <div
                aria-hidden
                className="shrink-0 select-none border-r border-subtle bg-surface-sunken px-2 py-2 text-right tabular-nums text-secondary"
              >
                {Array.from({ length: lineCount }, (_, i) => (
                  <div key={i}>{i + 1}</div>
                ))}
              </div>
              <pre className="min-w-0 flex-1 px-3 py-2 text-primary">
                {preview.content}
              </pre>
            </div>
          )}
        </div>
      ) : searchMode ? (
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
          {!searchQuery.trim() ? (
            <p className="px-2 py-3 text-xs text-secondary">
              输入关键词后按 Enter 搜索工作区内容
            </p>
          ) : searching ? (
            <p className="px-2 py-3 text-xs text-secondary">搜索中…</p>
          ) : searchHits === null ? (
            <p className="px-2 py-3 text-xs text-secondary">按 Enter 开始搜索</p>
          ) : searchHits.length === 0 ? (
            <p className="px-2 py-3 text-xs text-secondary">
              没有匹配「{searchQuery.trim()}」的内容
            </p>
          ) : (
            <div className="space-y-0.5">
              <div className="px-2 pb-1 text-xs text-secondary">
                找到 {searchHits.length} 处命中
              </div>
              {searchHits.map((hit, i) => (
                <button
                  key={`${hit.path}:${hit.line}:${i}`}
                  type="button"
                  onClick={() => void openFile(hit)}
                  title={hit.path}
                  className="flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-subtle"
                >
                  <span className="flex items-center gap-1.5 text-xs text-primary">
                    <FolderOpen size={12} className="shrink-0 text-tertiary" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-mono">
                      {hit.path}
                    </span>
                    <span className="shrink-0 font-mono text-xs text-tertiary">
                      L{hit.line}
                    </span>
                  </span>
                  <span className="truncate pl-4 text-xs text-secondary">
                    {highlight(hit.snippet, searchQuery)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : mode === "tree" ? (
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-1 pb-2">
          {treeLoading.has("/") ? (
            <p className="px-2 py-2 text-xs text-secondary">加载中…</p>
          ) : treeChildren["/"] ? (
            sortEntries(treeChildren["/"]).map((entry) => (
              <TreeNode
                key={entry.path}
                entry={entry}
                depth={0}
                expanded={treeExpanded}
                childrenMap={treeChildren}
                loading={treeLoading}
                onToggle={toggleTreeNode}
                onOpen={(e) => void openFile(e)}
                onMenu={(e, x, y) => entryMenu(e, x, y)}
                renamingPath={renaming?.path ?? null}
                renameInputRef={renameInputRef}
                renameValue={renaming?.value ?? ""}
                onRenameChange={(v) => setRenaming({ path: entry.path, value: v })}
                onRenameCommit={() => void commitRename(entry)}
                onRenameCancel={() => setRenaming(null)}
                selected={selected}
              />
            ))
          ) : (
            <p className="px-2 py-2 text-xs text-secondary">空目录</p>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-1 pb-2 pt-1">
            {error && (
              <div className="mx-1 mb-1 rounded-md border border-danger-border bg-danger-bg px-2 py-1.5 text-xs text-danger">
                只读 / 无法访问：{error}
              </div>
            )}
            {dirNotice && (
              <p className="px-2 py-1.5 text-xs text-secondary">{dirNotice}</p>
            )}
            {!error && !loading && visible.length === 0 && (
              <p className="px-2 py-2 text-xs text-secondary">
                {query ? `没有匹配「${query}」的条目` : "空目录"}
              </p>
            )}
            {visible.map((entry) => {
              const isRenaming = renaming?.path === entry.path;
              const isSelected = selected.has(entry.path);
              return (
                <div
                  key={entry.path}
                  draggable={!isRenaming}
                  onDragStart={(e) => {
                    const paths = selected.has(entry.path)
                      ? [...selected]
                      : [entry.path];
                    e.dataTransfer?.setData("application/x-aura-path", paths.join("\n"));
                    e.dataTransfer?.setData("text/plain", paths.map((p) => `@${p}`).join(" "));
                    e.dataTransfer!.effectAllowed = "copy";
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!selected.has(entry.path)) setSelected(new Set([entry.path]));
                    entryMenu(entry, e.clientX, e.clientY);
                  }}
                  className={`group flex h-[30px] items-center gap-2 rounded-md px-2 text-sm text-primary transition-colors hover:bg-subtle ${
                    isSelected ? "bg-primary-50" : ""
                  }`}
                >
                  {isRenaming ? (
                    <>
                      {entry.is_dir ? (
                        <Folder size={14} className="shrink-0 text-primary-500" />
                      ) : (
                        <KindIcon kind={fileKindOf(entry.name)} />
                      )}
                      <input
                        ref={renameInputRef}
                        value={renaming.value}
                        onChange={(e) =>
                          setRenaming({ path: entry.path, value: e.target.value })
                        }
                        onBlur={() => void commitRename(entry)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void commitRename(entry);
                          if (e.key === "Escape") setRenaming(null);
                        }}
                        aria-label="新名称"
                        spellCheck={false}
                        className="h-6 min-w-0 flex-1 rounded-sm border border-primary-500/45 bg-elevated px-1.5 text-sm text-primary outline-none"
                      />
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={(e) => {
                        if (e.ctrlKey || e.metaKey) {
                          const next = new Set(selected);
                          if (next.has(entry.path)) next.delete(entry.path);
                          else next.add(entry.path);
                          setSelected(next);
                          return;
                        }
                        if (entry.is_dir) enterDir(entry);
                        else void openFile(entry);
                      }}
                      title={`${entry.path}${entry.modified_ms ? ` · ${shortTime(entry.modified_ms)}` : ""}`}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      {entry.is_dir ? (
                        <Folder size={14} className="shrink-0 text-primary-500" />
                      ) : (
                        <KindIcon kind={fileKindOf(entry.name)} />
                      )}
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                      {!entry.is_dir && (
                        <span className="shrink-0 font-mono text-xs tabular-nums text-secondary">
                          {formatSize(entry.size)}
                        </span>
                      )}
                    </button>
                  )}
                  {!isRenaming && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        entryMenu(entry, e.clientX, e.clientY);
                      }}
                      aria-label={`更多操作 ${entry.name}`}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-tertiary opacity-0 transition-opacity hover:bg-subtle hover:text-primary group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <MoreHorizontal size={13} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      <ContextMenu state={menu} onClose={() => setMenu(null)} />
    </div>
  );
}

function TreeNode({
  entry,
  depth,
  expanded,
  childrenMap,
  loading,
  onToggle,
  onOpen,
  onMenu,
  renamingPath,
  renameInputRef,
  renameValue,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
  selected,
}: {
  entry: DirEntry;
  depth: number;
  expanded: Set<string>;
  childrenMap: Record<string, DirEntry[]>;
  loading: Set<string>;
  onToggle: (e: DirEntry) => void;
  onOpen: (e: DirEntry) => void;
  onMenu: (e: DirEntry, x: number, y: number) => void;
  renamingPath: string | null;
  renameInputRef: React.RefObject<HTMLInputElement | null>;
  renameValue: string;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  selected: Set<string>;
}) {
  const isOpen = expanded.has(entry.path);
  const children = childrenMap[entry.path];
  const loadingNode = loading.has(entry.path);
  const kind = fileKindOf(entry.name);
  const indent = 8 + depth * 12;
  const isRenaming = renamingPath === entry.path;

  return (
    <div>
      <div
        draggable={!isRenaming}
        onDragStart={(e) => {
          e.dataTransfer?.setData("application/x-aura-path", entry.path);
          e.dataTransfer?.setData("text/plain", `@${entry.path}`);
          e.dataTransfer!.effectAllowed = "copy";
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onMenu(entry, e.clientX, e.clientY);
        }}
        className={`group flex h-[30px] items-center gap-1.5 rounded-md pr-1 text-sm text-primary transition-colors hover:bg-subtle ${
          selected.has(entry.path) ? "bg-primary-50" : ""
        }`}
        style={{ paddingLeft: indent }}
      >
        {isRenaming ? (
          <>
            <span className="w-3 shrink-0" />
            <input
              ref={renameInputRef}
              value={renameValue}
              onChange={(e) => onRenameChange(e.target.value)}
              onBlur={onRenameCommit}
              onKeyDown={(e) => {
                if (e.key === "Enter") onRenameCommit();
                if (e.key === "Escape") onRenameCancel();
              }}
              aria-label="新名称"
              spellCheck={false}
              className="h-6 min-w-0 flex-1 rounded-sm border border-primary-500/45 bg-elevated px-1.5 text-sm text-primary outline-none"
            />
          </>
        ) : (
          <button
            type="button"
            onClick={() => (entry.is_dir ? onToggle(entry) : onOpen(entry))}
            title={`${entry.path}${entry.modified_ms ? ` · ${shortTime(entry.modified_ms)}` : ""}`}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            {entry.is_dir ? (
              isOpen ? (
                <ChevronDown size={12} className="shrink-0 text-secondary" />
              ) : (
                <ChevronRight size={12} className="shrink-0 text-secondary" />
              )
            ) : (
              <span className="w-3 shrink-0" />
            )}
            {entry.is_dir ? (
              isOpen ? (
                <FolderOpen size={14} className="shrink-0 text-primary-500" />
              ) : (
                <Folder size={14} className="shrink-0 text-primary-500" />
              )
            ) : (
              <KindIcon kind={kind} />
            )}
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            {!entry.is_dir && (
              <span className="shrink-0 pr-1 font-mono text-xs tabular-nums text-secondary">
                {formatSize(entry.size)}
              </span>
            )}
          </button>
        )}
        {!isRenaming && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onMenu(entry, e.clientX, e.clientY);
            }}
            aria-label={`更多操作 ${entry.name}`}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-tertiary opacity-0 transition-opacity hover:bg-subtle hover:text-primary group-hover:opacity-100"
          >
            <MoreHorizontal size={13} />
          </button>
        )}
      </div>
      {entry.is_dir && isOpen && (
        <div>
          {loadingNode ? (
            <div className="py-1 text-xs text-secondary" style={{ paddingLeft: indent + 16 }}>
              加载中…
            </div>
          ) : children && children.length > 0 ? (
            sortEntries(children).map((c) => (
              <TreeNode
                key={c.path}
                entry={c}
                depth={depth + 1}
                expanded={expanded}
                childrenMap={childrenMap}
                loading={loading}
                onToggle={onToggle}
                onOpen={onOpen}
                onMenu={onMenu}
                renamingPath={renamingPath}
                renameInputRef={renameInputRef}
                renameValue={renameValue}
                onRenameChange={onRenameChange}
                onRenameCommit={onRenameCommit}
                onRenameCancel={onRenameCancel}
                selected={selected}
              />
            ))
          ) : (
            <div className="py-1 text-xs text-secondary" style={{ paddingLeft: indent + 16 }}>
              空目录
            </div>
          )}
        </div>
      )}
    </div>
  );
}
