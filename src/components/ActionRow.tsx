import { useState } from "react";
import {
  BookOpen,
  ChevronRight,
  CircleAlert,
  FileText,
  Info,
  LoaderCircle,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { actionDisplay, type ActionKind } from "../lib/toolCalls";
import DiffView from "./DiffView";

/** 动作类型对应的 14px 线性图标（与文字同色，不额外着色）。 */
export function ActionGlyph({ kind }: { kind: ActionKind }) {
  const common = { size: 14, "aria-hidden": true } as const;
  switch (kind) {
    case "read":
    case "list":
    case "write":
    case "edit":
    case "parse":
      return <FileText {...common} />;
    case "exec":
      return <Terminal {...common} />;
    case "search":
      return <Search {...common} />;
    case "skill":
      return <BookOpen {...common} />;
    default:
      return <Wrench {...common} />;
  }
}

export function ActionRow({
  text,
  ok,
  detail,
  durationMs,
  running,
  diff,
}: {
  text: string;
  ok?: boolean;
  detail?: string;
  /** 本次调用耗时（毫秒）。后端在工具执行完才 emit，运行中没有值 */
  durationMs?: number;
  /** 工具正在执行。成功后端会补发带 ok 与耗时的事件，此处仅覆盖等待期 */
  running?: boolean;
  /** 文件修改的前后内容（v0.7.0），用于差异视图 */
  diff?: { path: string; before: string; after: string };
}) {
  // 失败默认展开，便于直接看到原因；成功默认折叠避免刷屏
  const [open, setOpen] = useState(ok === false);
  const failed = ok === false;
  const hasDetail = Boolean(detail && detail.trim());
  const inFlight = running === true && ok === undefined;
  const display = actionDisplay(text);

  const row = (
    <>
      <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
        {failed ? (
          <span className="size-1.5 rounded-full bg-danger" />
        ) : inFlight ? (
          <LoaderCircle size={12} className="animate-spin text-brand" />
        ) : (
          <span className="size-1.5 rounded-full bg-tertiary" />
        )}
      </span>
      <span className="shrink-0">{display.verb}</span>
      {display.target && (
        <>
          <span className="shrink-0">：</span>
          <span
            className={`min-w-0 truncate font-mono text-[12.5px] ${
              failed ? "text-danger" : "text-secondary"
            }`}
          >
            {display.target}
          </span>
        </>
      )}
      <span className="ml-auto w-12 shrink-0 pl-2 text-right font-mono text-xs tabular-nums text-tertiary">
        {durationMs !== undefined ? formatMs(durationMs) : "—"}
      </span>
    </>
  );

  const rowClass = `flex min-h-6 w-full items-center gap-2 py-0.5 text-[13px] font-normal leading-6 transition-colors duration-150 ${
    failed ? "text-danger" : "text-secondary"
  }${hasDetail ? " hover:text-primary" : ""}`;

  return (
    <div className="font-normal">
      {hasDetail ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={open ? "收起输出" : "展开输出"}
          className={`${rowClass} text-left focus-visible:outline-none`}
        >
          {row}
        </button>
      ) : (
        <div className={rowClass}>{row}</div>
      )}
      {hasDetail && open && (
        <pre className="scrollbar-hidden ml-5 mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs font-normal leading-relaxed text-tertiary">
          {detail}
        </pre>
      )}
      {diff && (
        <div className="ml-5 mt-1">
          <DiffView path={diff.path} before={diff.before} after={diff.after} />
        </div>
      )}
    </div>
  );
}

/** 毫秒 → 人话。内部用，抽成模块级是为了让单测能直接覆盖 */
export function formatMs(ms: number): string {
  // 时钟回拨等极端情况下 elapsed 可能给出负值，显示成 "-5ms" 是错的
  if (ms <= 0) return "0ms";
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
}

export function NoticeRow({ text }: { text: string }) {
  return (
    <div className="flex items-start gap-2 font-mono text-sm leading-relaxed text-secondary">
      <Info size={13} className="mt-1 shrink-0" />
      <span className="min-w-0 break-all">{text}</span>
    </div>
  );
}

export function ErrorRow({ text, detail }: { text: string; detail?: string }) {
  const [open, setOpen] = useState(false);
  const raw = detail?.trim() ?? "";
  // detail 与文案完全相同时不再重复展示（例如旧规则直接回传原文）
  const hasDetail = Boolean(raw && raw !== text.trim());
  return (
    <div className="font-mono text-sm leading-relaxed">
      <div className="flex items-start gap-2 text-danger">
        <CircleAlert size={13} className="mt-1 shrink-0" />
        <span className="min-w-0 break-all">{text}</span>
        {hasDetail && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-label={open ? "收起错误详情" : "展开错误详情"}
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-tag px-1 py-0.5 text-xs text-secondary transition-colors hover:text-primary"
          >
            <ChevronRight
              size={12}
              className={`transition-transform ${open ? "rotate-90" : ""}`}
            />
            详情
          </button>
        )}
      </div>
      {hasDetail && open && (
        <pre className="scrollbar-hidden ml-5 mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-tag border border-line bg-surface-sunken px-2.5 py-2 text-sm leading-relaxed text-secondary">
          {raw}
        </pre>
      )}
    </div>
  );
}