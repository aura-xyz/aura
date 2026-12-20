/**
 * 侧栏条目（Design System §7.4）。
 *
 * 高度 32（h-8）、圆角 8（rounded-md）；hover 走 bg-subtle，激活态
 * primary-50 + primary-500 文字/图标 + 左侧 2px 主色指示条。
 */
import type { ButtonHTMLAttributes, ReactNode } from "react";

export interface SidebarItemProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  active?: boolean;
  icon?: ReactNode;
  label: ReactNode;
  meta?: ReactNode;
}

export default function SidebarItem({
  active = false,
  icon,
  label,
  meta,
  type = "button",
  className = "",
  ...rest
}: SidebarItemProps) {
  return (
    <button
      type={type}
      aria-current={active ? "page" : undefined}
      className={`group relative flex h-9 w-full items-center gap-2 rounded-md px-2.5 text-left text-sm transition-colors duration-150 ${
        active
          ? "bg-primary-50 font-medium text-primary-500"
          : "text-secondary hover:bg-subtle hover:text-primary"
      } ${className}`}
      {...rest}
    >
      {active && (
        <span
          aria-hidden="true"
          className="absolute left-0 top-2 h-5 w-0.5 rounded-full bg-primary-500"
        />
      )}
      {icon && (
        <span className="shrink-0" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {meta && (
        <span className="ml-auto shrink-0 text-xs text-tertiary">{meta}</span>
      )}
    </button>
  );
}
