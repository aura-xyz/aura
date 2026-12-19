/**
 * 模态窗（Design System §4 / §5 / §7）。
 *
 * 只负责表面与层级：圆角 xl（16px）+ bg-elevated + border-subtle + shadow-lg。
 * 打开/关闭策略（Esc 浮层栈、焦点等）仍由调用方决定。
 */
import type { ReactNode } from "react";
import { X } from "lucide-react";

export interface ModalProps {
  title: string;
  onClose: () => void;
  /** 关闭/遮罩点击禁用（例如确认框处理中） */
  closeDisabled?: boolean;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  /** 传给遮罩层，兼容既有测试锚点 */
  overlayTestId?: string;
}

export default function Modal({
  title,
  onClose,
  closeDisabled = false,
  footer,
  children,
  className = "",
  overlayTestId,
}: ModalProps) {
  return (
    <div
      data-testid={overlayTestId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-6"
      onClick={() => {
        if (!closeDisabled) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`flex max-h-full w-full max-w-xl flex-col rounded-xl border border-subtle bg-elevated shadow-lg ${className}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 border-b border-subtle px-5 py-4">
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold text-primary">{title}</h3>
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={closeDisabled}
            onClick={onClose}
            className="shrink-0 rounded-md p-1 text-secondary transition-colors hover:text-primary disabled:opacity-40"
          >
            <X size={15} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {children}
        </div>

        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-subtle px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
