import type { ReactNode } from "react";
import { useEffect } from "react";
import { useOverlay } from "../hooks/useOverlay";
import Button from "./ui/Button";
import Modal from "./ui/Modal";

interface ConfirmDialogProps {
  /** 标题 */
  title: string;
  /** 详细内容（可包含任意 JSX） */
  children: ReactNode;
  /** 确认按钮文案，danger=true 时显示为红色 */
  confirmText: string;
  /** 确认按钮是否危险色（红色） */
  danger?: boolean;
  /** 取消按钮文案 */
  cancelText?: string;
  /** 是否正在处理中（禁用按钮、显示加载态） */
  busy?: boolean;
  /** 点击遮罩关闭 */
  onCancel: () => void;
  /** 点击确认 */
  onConfirm: () => void;
}

export default function ConfirmDialog({
  title,
  children,
  confirmText,
  danger = false,
  cancelText = "取消",
  busy = false,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  // busy（正在处理确认）时不进栈：Esc 本就不该关掉一个处理中的模态框。
  // 组件自己的 Esc 监听保留，覆盖「栈为空」时的边界。
  useOverlay("confirm-dialog", !busy, onCancel);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !busy) {
        onCancel();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onCancel]);

  return (
    <Modal
      title={title}
      onClose={onCancel}
      closeDisabled={busy}
      overlayTestId="overlay"
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={busy} onClick={onCancel}>
            {cancelText}
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            size="sm"
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmText}
          </Button>
        </>
      }
    >
      {children}
      {busy && <p className="mt-3 text-xs text-secondary">处理中…</p>}
    </Modal>
  );
}
