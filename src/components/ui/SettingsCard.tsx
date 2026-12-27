/**
 * 设置卡片（Design System §7.5）。
 *
 * bg-elevated + radius-lg（12px）+ border-subtle；区块标题 text-lg 600，
 * 条目标题 text-base 500，说明 text-sm secondary。右侧控件由调用方排布。
 */
import type { ReactNode } from "react";
import HelpTip from "./HelpTip";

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
      className={`rounded-lg border border-subtle bg-elevated p-5 shadow-xs ${className}`}
    >
      {title && (
        <div className="flex items-center gap-1.5">
          <h2 className="text-base font-semibold text-primary">{title}</h2>
          {description && <HelpTip label={description} />}
        </div>
      )}
      <div className={title ? "mt-4" : ""}>{children}</div>
    </section>
  );
}
