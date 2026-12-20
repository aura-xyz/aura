/**
 * 工具调用折叠条（Design System §7.3）。
 *
 * 圆角 12px（rounded-lg）；默认 bg-subtle + border-subtle，展开态白底 +
 * shadow-xs。左侧图标 + 标题 + 状态，右侧展开箭头；具体调用行由 children 传入。
 */
import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

export interface ToolCallCardProps {
  icon?: ReactNode;
  title: ReactNode;
  /** 标题右侧的状态/计数，如失败数 */
  meta?: ReactNode;
  expanded: boolean;
  onToggle: () => void;
  toggleLabel: string;
  testId?: string;
  children?: ReactNode;
}

export default function ToolCallCard({
  icon,
  title,
  meta,
  expanded,
  onToggle,
  toggleLabel,
  testId,
  children,
}: ToolCallCardProps) {
  return (
    <div
      data-testid={testId}
      data-expanded={expanded}
      className={`w-full rounded-lg border border-subtle transition-colors ${
        expanded ? "bg-elevated shadow-xs" : "bg-subtle"
      }`}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={toggleLabel}
        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors duration-150 hover:bg-subtle/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
      >
        {expanded ? (
          <ChevronDown size={14} className="shrink-0 text-secondary" />
        ) : (
          <ChevronRight size={14} className="shrink-0 text-secondary" />
        )}
        {icon && (
          <span className="shrink-0 text-secondary" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="min-w-0 truncate text-base font-medium text-primary">
          {title}
        </span>
        {meta && (
          <span className="ml-auto flex shrink-0 items-center gap-2 text-xs text-secondary">
            {meta}
          </span>
        )}
      </button>

      {expanded && children != null && (
        <div className="border-t border-subtle px-2.5 py-1.5">{children}</div>
      )}
    </div>
  );
}
