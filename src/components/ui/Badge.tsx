/**
 * Badge / Pill（Design System §7.2）。
 *
 * 全圆角、text-xs；语义色成对使用 `-bg` / `-border`。`mono` 用于版本号、模型名、
 * 快捷键等工程文本。
 */
import type { ReactNode } from "react";

export type BadgeVariant =
  | "neutral"
  | "brand"
  | "success"
  | "warning"
  | "danger"
  | "info";

const VARIANT: Record<BadgeVariant, string> = {
  neutral: "border-subtle bg-subtle text-secondary",
  brand: "border-primary-500/20 bg-primary-50 text-primary-500",
  success: "border-success-border bg-success-bg text-success",
  warning: "border-warning-border bg-warning-bg text-warning",
  danger: "border-danger-border bg-danger-bg text-danger",
  info: "border-info-border bg-info-bg text-info",
};

export interface BadgeProps {
  variant?: BadgeVariant;
  mono?: boolean;
  className?: string;
  title?: string;
  children: ReactNode;
}

export default function Badge({
  variant = "neutral",
  mono = false,
  className = "",
  title,
  children,
}: BadgeProps) {
  return (
    <span
      title={title}
      className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium leading-none ${VARIANT[variant]} ${
        mono ? "font-mono" : ""
      } ${className}`}
    >
      {children}
    </span>
  );
}
