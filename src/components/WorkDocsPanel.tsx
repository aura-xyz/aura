/**
 * Work · 文档产物面板（v0.10.0 第 3 批）。
 *
 * 扫描当前会话工作区（与授权目录）里的文档/产物：md、txt、docx、pdf、表格与网页。
 * 支持筛选、预览（文本 / Markdown / 办公格式解析）、在文件夹中显示、
 * 附加到对话（Work 走文档附件解析链路）与重新生成。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Check,
  Copy,
  File as FileIcon,
  FileCode2,
  FileJson,
  FileText,
  FolderOpen,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import Markdown from "./Markdown";
import {
  listWorkspaceDocuments,
  readFileStream,
  type WorkspaceDocument,
} from "../lib/api";
import { FILE_KIND_TINT, fileKindOf } from "../lib/fileIcon";
import { copyText } from "../lib/clipboard";
import { notify } from "../lib/notices";
import { formatFileAttachment } from "../lib/workbenchComposer";
import {
  clearWorkbenchContext,
  publishWorkbenchContext,
} from "../lib/workbenchContext";
import { parseDocument } from "../lib/api";
import type { AppMode } from "../lib/appMode";

interface Props {
  sessionId: string;
  workspace?: string;
  appMode?: AppMode;
  onInsertInput?: (text: string) => void;
  /** Work：把产物路径交给文档附件解析链路 */
  onAddDocuments?: (paths: string[]) => void;
  onOpenResearch?: () => void;
}

const PREVIEWABLE = new Set([
  "md",
  "markdown",
  "txt",
  "json",
  "csv",
  "html",
  "htm",
]);

/** 办公格式走本地解析预览（与第 2 批 parseDocument 链路一致）。 */
const PARSED_PREVIEWABLE = new Set(["docx", "xlsx", "pdf"]);

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function shortTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function DocIcon({ ext }: { ext: string }) {
  const kind = fileKindOf(`x.${ext}`);
  const cls = FILE_KIND_TINT[kind] ?? "text-secondary";
  if (kind === "markdown" || kind === "text") {
    return <FileText size={14} className={`shrink-0 ${cls}`} aria-hidden />;
  }
  if (kind === "code" || kind === "data") {
    return ext === "json" ? (
      <FileJson size={14} className={`shrink-0 ${cls}`} aria-hidden />
    ) : (
      <FileCode2 size={14} className={`shrink-0 ${cls}`} aria-hidden />
    );
  }
  return <FileIcon size={14} className={`shrink-0 ${cls}`} aria-hidden />;
}

export default function WorkDocsPanel({
  sessionId,
  workspace,
  appMode = "code",
  onInsertInput,
  onAddDocuments,
  onOpenResearch,
}: Props) {
  const [docs, setDocs] = useState<WorkspaceDocument[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState<{
    doc: WorkspaceDocument;
    content: string;
    loading: boolean;
    error: string | null;
    /** 办公格式解析预览是否被截断 */
    truncated?: boolean;
    /** 是否来自 parseDocument（docx / xlsx / pdf） */
    parsed?: boolean;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listWorkspaceDocuments(sessionId, 80);
      setDocs(Array.isArray(list) ? list : []);
    } catch (e) {
      setDocs([]);
      setError(typeof e === "string" ? e : "读取文档列表失败");
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (preview) {
      publishWorkbenchContext({
        kind: "docs",
        title: preview.doc.name,
        path: preview.doc.path,
      });
    } else {
      clearWorkbenchContext("docs");
    }
  }, [preview?.doc.path, preview?.doc.name]);
  useEffect(
    () => () => clearWorkbenchContext("docs"),
    [],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return docs;
    return docs.filter(
      (d) =>
        d.name.toLowerCase().includes(q) || d.path.toLowerCase().includes(q),
    );
  }, [docs, query]);

  function attach(doc: WorkspaceDocument) {
    if (appMode === "work" && onAddDocuments) {
      onAddDocuments([doc.absolute_path || doc.path]);
      notify("ok", `已附加 ${doc.name}，解析完成后发送即可`);
      return;
    }
    if (!onInsertInput) {
      notify("error", "当前面板未连接输入框");
      return;
    }
    onInsertInput(formatFileAttachment([doc.path]));
    notify("ok", `已附加 ${doc.name} 到对话`);
  }

  function regenerate(doc: WorkspaceDocument) {
    if (!onInsertInput) {
      notify("error", "当前面板未连接输入框");
      return;
    }
    onInsertInput(
      `请基于文档 ${doc.path} 重新生成一份更完善的版本，保留已有要点并说明改动：`,
    );
    notify("ok", "已插入重新生成指令");
  }

  function createDoc() {
    if (!onInsertInput) {
      notify("error", "当前面板未连接输入框");
      return;
    }
    onInsertInput("请帮我创建一份文档，主题：");
  }

  async function openDoc(doc: WorkspaceDocument) {
    setCopied(false);
    const ext = doc.ext.toLowerCase();
    if (PARSED_PREVIEWABLE.has(ext)) {
      setPreview({ doc, content: "", loading: true, error: null, parsed: true });
      try {
        const parsed = await parseDocument(doc.absolute_path || doc.path);
        const parts: string[] = [];
        if (parsed.text?.trim()) parts.push(parsed.text.trim());
        if (parsed.tables?.trim()) parts.push(parsed.tables.trim());
        setPreview({
          doc,
          content: parts.join("\n\n"),
          loading: false,
          error: null,
          parsed: true,
          truncated: parsed.meta?.truncated ?? false,
        });
      } catch (e) {
        setPreview({
          doc,
          content: "",
          loading: false,
          error: typeof e === "string" ? e : "解析文档失败",
          parsed: true,
        });
      }
      return;
    }
    if (!PREVIEWABLE.has(ext)) {
      setPreview({ doc, content: "", loading: false, error: null });
      return;
    }
    setPreview({ doc, content: "", loading: true, error: null });
    try {
      const result = await readFileStream(sessionId, doc.path);
      setPreview({ doc, content: result.content, loading: false, error: null });
    } catch (e) {
      setPreview({
        doc,
        content: "",
        loading: false,
        error: typeof e === "string" ? e : "读取文档失败",
      });
    }
  }

  function reveal(doc: WorkspaceDocument) {
    void revealItemInDir(doc.absolute_path).catch((e) =>
      notify("error", `无法定位文件：${String(e)}`),
    );
  }

  function copyDoc(doc: WorkspaceDocument) {
    void copyText(doc.path).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  }

  const toolBtn =
    "flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary";

  if (preview) {
    const { doc } = preview;
    const ext = doc.ext.toLowerCase();
    const isMarkdown =
      ext === "md" || ext === "markdown" || (preview.parsed && ext === "xlsx");
    const unsupported =
      !PREVIEWABLE.has(ext) && !PARSED_PREVIEWABLE.has(ext);
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-subtle px-2">
          <button
            type="button"
            onClick={() => setPreview(null)}
            aria-label="返回文档列表"
            title="返回文档列表"
            className={toolBtn}
          >
            <ArrowLeft size={14} aria-hidden />
          </button>
          <DocIcon ext={ext} />
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium text-primary"
            title={doc.path}
          >
            {doc.name}
          </span>
          <button
            type="button"
            onClick={() => attach(doc)}
            aria-label="附加到对话"
            title="附加到对话"
            className="rounded-md px-1.5 py-1 text-xs text-secondary transition-colors hover:bg-subtle hover:text-primary"
          >
            附加
          </button>
          <button
            type="button"
            onClick={() => regenerate(doc)}
            aria-label="重新生成"
            title="重新生成"
            className={toolBtn}
          >
            <RotateCcw size={13} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => reveal(doc)}
            aria-label="在文件夹中显示"
            title="在文件夹中显示"
            className={toolBtn}
          >
            <FolderOpen size={13} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => copyDoc(doc)}
            aria-label="复制路径"
            title="复制路径"
            className={toolBtn}
          >
            {copied ? (
              <Check size={13} className="text-success" aria-hidden />
            ) : (
              <Copy size={13} aria-hidden />
            )}
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-2 border-b border-subtle bg-sidebar px-3 py-1.5 text-xs text-tertiary">
          <span className="min-w-0 truncate font-mono">{doc.path}</span>
          <span className="ml-auto shrink-0 tabular-nums">
            {formatSize(doc.size)}
          </span>
          {doc.modified_ms > 0 && (
            <span className="shrink-0 tabular-nums">
              {shortTime(doc.modified_ms)}
            </span>
          )}
        </div>
        {preview.loading ? (
          <p className="px-3 py-4 text-xs text-secondary">正在读取文档…</p>
        ) : preview.error ? (
          <p className="px-3 py-4 text-xs text-danger">
            无法预览：{preview.error}
          </p>
        ) : unsupported ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <DocIcon ext={ext} />
            <p className="text-sm font-medium text-primary">
              {doc.name}
            </p>
            <p className="max-w-[240px] text-sm leading-relaxed text-secondary">
              {ext.toUpperCase() || "该"} 文件暂不支持内置预览，可在文件夹中打开或附加到对话。
            </p>
            <button
              type="button"
              onClick={() => reveal(doc)}
              className="mt-1 flex items-center gap-1.5 rounded-md border border-default bg-elevated px-2.5 py-1.5 text-xs text-primary transition-colors hover:bg-subtle"
            >
              <FolderOpen size={12} aria-hidden />
              在文件夹中显示
            </button>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {preview.truncated && (
              <p className="shrink-0 border-b border-subtle bg-sidebar px-3 py-1.5 text-xs text-warning">
                文档较长，仅预览前面部分内容。
              </p>
            )}
            {isMarkdown ? (
              <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-3">
                <Markdown content={preview.content} />
              </div>
            ) : (
              <pre className="scrollbar-thin min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-sm leading-[1.65] text-primary">
                {preview.content}
              </pre>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-subtle px-2">
        <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-subtle bg-elevated px-2 transition-colors focus-within:border-primary-500/45">
          <Search size={12} className="shrink-0 text-tertiary" aria-hidden />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选文档…"
            aria-label="筛选文档"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-xs text-primary outline-none placeholder:text-tertiary"
          />
        </div>
        <button
          type="button"
          onClick={createDoc}
          aria-label="新建文档"
          title="新建文档"
          className={toolBtn}
        >
          <Plus size={14} aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => void load()}
          aria-label="刷新文档"
          title="刷新"
          className={toolBtn}
        >
          <RefreshCw
            size={13}
            className={loading ? "animate-spin" : ""}
            aria-hidden
          />
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-subtle px-3 py-1.5 text-xs text-secondary">
        <FileText size={12} className="shrink-0 text-primary-500" aria-hidden />
        <span className="font-medium text-primary">文档产物</span>
        <span className="tabular-nums text-tertiary">{docs.length}</span>
        {workspace && (
          <span
            className="ml-auto min-w-0 truncate font-mono text-xs text-tertiary"
            title={workspace}
          >
            {workspace.split(/[\\/]/).filter(Boolean).pop()}
          </span>
        )}
      </div>

      {error ? (
        <div className="flex flex-col items-start gap-2 px-3 py-3 text-xs text-danger">
          <span>无法读取文档列表：{error}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="rounded-md border border-default bg-elevated px-2 py-1 text-xs text-secondary hover:bg-subtle hover:text-primary"
          >
            重试
          </button>
        </div>
      ) : loading && docs.length === 0 ? (
        <p className="px-3 py-4 text-xs text-secondary">正在扫描工作区文档…</p>
      ) : visible.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-5 py-8 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary-50 text-primary-500">
            <FileText size={20} aria-hidden />
          </div>
          <p className="text-sm font-medium text-primary">
            {query.trim() ? "没有匹配的文档" : "还没有文档产物"}
          </p>
          <p className="max-w-[250px] text-sm leading-relaxed text-secondary">
            {query.trim()
              ? "换个关键词，或清空筛选查看全部文档。"
              : "让 Aura 生成文档或表格，生成的文件会自动汇总在这里。"}
          </p>
          <div className="mt-1 flex items-center gap-2">
            <button
              type="button"
              onClick={createDoc}
              className="flex items-center gap-1 rounded-md bg-primary-500 px-2.5 py-1.5 text-xs font-medium text-inverse transition-colors hover:bg-primary-600"
            >
              <Plus size={12} aria-hidden />
              新建文档
            </button>
            {onOpenResearch && (
              <button
                type="button"
                onClick={onOpenResearch}
                className="rounded-md border border-default bg-elevated px-2.5 py-1.5 text-xs text-primary transition-colors hover:bg-subtle"
              >
                网页研究
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
          <ul className="flex flex-col gap-1">
            {visible.map((doc) => (
              <li
                key={doc.path}
                className="group flex items-center gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-subtle"
              >
                <button
                  type="button"
                  onClick={() => void openDoc(doc)}
                  className="flex min-w-0 flex-1 items-start gap-2 text-left"
                >
                  <span className="mt-0.5">
                    <DocIcon ext={doc.ext} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-sm text-primary">
                        {doc.name}
                      </span>
                      <span className="shrink-0 rounded-xs border border-subtle px-1 font-mono text-[10px] uppercase text-tertiary">
                        {doc.ext || "file"}
                      </span>
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-xs text-tertiary">
                      <span
                        className="min-w-0 truncate font-mono"
                        title={doc.path}
                      >
                        {doc.path}
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {formatSize(doc.size)}
                      </span>
                      {doc.status === "empty" ? (
                        <span className="shrink-0 rounded-tag border border-warning-border bg-warning-bg px-1 text-[10px] text-warning">
                          空文件
                        </span>
                      ) : (
                        <span className="shrink-0 text-[10px] text-success">
                          已完成
                        </span>
                      )}
                      {doc.modified_ms > 0 && (
                        <span className="shrink-0 tabular-nums">
                          {shortTime(doc.modified_ms)}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
                <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                  <button
                    type="button"
                    onClick={() => attach(doc)}
                    aria-label={`附加 ${doc.name}`}
                    title="附加到对话"
                    className="flex h-6 w-6 items-center justify-center rounded-md text-secondary transition-colors hover:bg-elevated hover:text-primary"
                  >
                    <Paperclip size={12} aria-hidden />
                  </button>
                  <button
                    type="button"
                    onClick={() => reveal(doc)}
                    aria-label={`在文件夹中显示 ${doc.name}`}
                    title="在文件夹中显示"
                    className="flex h-6 w-6 items-center justify-center rounded-md text-secondary transition-colors hover:bg-elevated hover:text-primary"
                  >
                    <FolderOpen size={12} aria-hidden />
                  </button>
                  <button
                    type="button"
                    onClick={() => regenerate(doc)}
                    aria-label={`重新生成 ${doc.name}`}
                    title="重新生成"
                    className="flex h-6 w-6 items-center justify-center rounded-md text-secondary transition-colors hover:bg-elevated hover:text-primary"
                  >
                    <RotateCcw size={12} aria-hidden />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
