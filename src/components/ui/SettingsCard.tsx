/**
 * 设置卡片（Design System §7.5）。
 *
 * bg-elevated + radius-lg（12px）+ border-subtle；区块标题 text-lg 600，
 * 条目标题 text-base 500，说明 text-sm secondary。右侧控件由调用方排布。
 */
import type { ReactNode } from "react";

export interface SettingsCardProps {
  title?: ReactNode;
  description?: ReactNode;
  className?: string;
  children: ReactNode;
}

export default function SettingsCard({
  title,
  description,
  className = "",
  children,
}: SettingsCardProps) {
  return (
    <section
      className={`rounded-lg border border-subtle bg-elevated p-6 ${className}`}
    >
      {title && (
        <h2 className="text-lg font-semibold text-primary">{title}</h2>
      )}
      {description && (
        <p className="mt-1 text-sm text-secondary">{description}</p>
      )}
      <div className={title || description ? "mt-4" : ""}>{children}</div>
    </section>
  );
}
