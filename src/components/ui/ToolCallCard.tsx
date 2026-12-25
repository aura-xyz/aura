/**
 * 工具调用折叠条（v0.10.0，WorkBuddy 式无边框文本流）。
 *
 * 无卡片、无边框、无背景色块、无阴影；左侧 14px 箭头 150ms 旋转 +
 * 紧凑摘要，整行可点击切换。展开态直接铺开子行（无分隔线/底色块）。
 */
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";

export interface ToolCallCardProps {
  icon?: ReactNode;
  title: ReactNode;
  /** 标题右侧的状态/计数（如失败数、总耗时） */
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
      className="group w-full text-[13px] font-normal leading-6 text-secondary"
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={toggleLabel}
        className="flex h-6 w-full items-center gap-1.5 p-0 text-left text-[13px] font-normal leading-6 text-secondary transition-colors duration-150 hover:text-primary focus-visible:outline-none"
      >
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={`shrink-0 transition-transform duration-150 ${
            expanded ? "rotate-90" : ""
          }`}
        />
        {icon && (
          <span className="shrink-0" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-[13px] font-normal">
          {title}
        </span>
        {meta && (
          <span className="ml-auto flex shrink-0 items-center gap-2 font-normal text-xs text-tertiary">
            {meta}
          </span>
        )}
      </button>

      {expanded && children != null && (
        <div className="mt-1 pl-5">{children}</div>
      )}
    </div>
  );
}
