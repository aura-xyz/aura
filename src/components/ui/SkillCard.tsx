/**
 * 空状态技能示例卡片（v0.9.0 空状态文档 §3.5）。
 *
 * 3 列等宽网格的一格：白底 bg-elevated + radius-lg(12px) + border-subtle +
 * shadow-xs；去掉旧版顶部蓝色弧线，hover 抬升 1px；描述严格 2 行截断。
 */
import type { ReactNode } from "react";

const TONES = [
  "bg-primary-50 text-primary-500",
  "bg-info-bg text-info",
  "bg-muted text-secondary",
] as const;

export interface SkillCardProps {
  title: string;
  subtitle: string;
  /** 首字/图标徽章内容 */
  initial?: ReactNode;
  /** 轮换的柔和色调锚点，保证同屏卡片有区分但不花哨 */
  toneIndex?: number;
  onClick: () => void;
}

export default function SkillCard({
  title,
  subtitle,
  initial,
  toneIndex = 0,
  onClick,
}: SkillCardProps) {
  const tone = TONES[toneIndex % TONES.length]!;
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-w-0 flex-col items-start gap-1.5 rounded-lg border border-subtle bg-elevated px-3.5 py-3 text-left shadow-xs transition duration-150 hover:-translate-y-px hover:border-default hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/30"
    >
      <span className="flex w-full min-w-0 items-center gap-2">
        {initial != null && (
          <span
            aria-hidden="true"
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-xs font-semibold ${tone}`}
          >
            {initial}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-base font-semibold leading-5 text-primary">
          {title}
        </span>
      </span>
      <span className="line-clamp-2 min-h-9 w-full break-words text-sm text-secondary">
        {subtitle}
      </span>
    </button>
  );
}
