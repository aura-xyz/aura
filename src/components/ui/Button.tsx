/**
 * 按钮（Design System §7.1）。
 *
 * 四种语义：Primary 主操作 / Secondary 次操作 / Ghost 低权重 / Danger 破坏操作。
 * 高度 28/32/36，圆角 8px（rounded-md），字重 500；只吃语义 Token，不写死色值。
 */
import type { ButtonHTMLAttributes } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

const VARIANT: Record<ButtonVariant, string> = {
  primary: "bg-primary-500 text-inverse hover:bg-primary-600",
  secondary:
    "border border-default bg-elevated text-primary hover:bg-subtle",
  ghost: "bg-transparent text-secondary hover:bg-subtle hover:text-primary",
  danger:
    "border border-danger-border bg-danger-bg text-danger hover:bg-danger/10",
};

const SIZE: Record<ButtonSize, string> = {
  sm: "h-7 px-2.5 text-xs",
  md: "h-8 px-3 text-sm",
  lg: "h-9 px-4 text-base",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export default function Button({
  variant = "secondary",
  size = "md",
  type = "button",
  className = "",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 disabled:pointer-events-none disabled:opacity-40 ${VARIANT[variant]} ${SIZE[size]} ${className}`}
      {...rest}
    />
  );
}
