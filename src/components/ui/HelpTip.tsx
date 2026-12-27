/**
 * 说明小字提示（v0.10.0 体验修复）。
 *
 * 页面里大段「说明性小字」会占高度、抢注意力；收进帮助图标后的 hover/focus
 * 气泡里，标题与控件本身保持干净。权限、安全警告与错误原因不适用本组件，
 * 必须保持常显。气泡内容常驻 DOM（`role="tooltip"`），打开后才可见。
 */
import { useId, useState, type ReactNode } from "react";
import { CircleHelp } from "lucide-react";

export interface HelpTipProps {
  /** 气泡中的说明内容 */
  label: ReactNode;
  /** 气泡方位（默认下方；底部空间不足时用上方） */
  side?: "top" | "bottom";
  /** 图标与按钮的无障碍名称，默认「查看说明」 */
  ariaLabel?: string;
  className?: string;
}

export default function HelpTip({
  label,
  side = "bottom",
  ariaLabel = "查看说明",
  className = "",
}: HelpTipProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <span
      className={`relative inline-flex shrink-0 items-center align-middle ${className}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <span
        role="img"
        tabIndex={0}
        aria-label={ariaLabel}
        aria-describedby={id}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="inline-flex h-5 w-5 cursor-help items-center justify-center rounded-full text-tertiary transition-colors duration-150 hover:text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/30"
      >
        <CircleHelp size={13} aria-hidden />
      </span>
      <span
        id={id}
        role="tooltip"
        hidden={!open}
        className={`pointer-events-none absolute left-1/2 z-50 w-max max-w-64 -translate-x-1/2 rounded-md border border-subtle bg-elevated px-2.5 py-1.5 text-xs font-normal leading-relaxed text-secondary shadow-md ${
          side === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5"
        }`}
      >
        {label}
      </span>
    </span>
  );
}
