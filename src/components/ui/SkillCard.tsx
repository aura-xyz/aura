/**
 * 空状态技能示例卡片（v0.9.0 空状态文档 §3.5，按反馈降重）。
 *
 * 线性文件/技能图标（14–16px）+ 标题 + 最多两行描述；去掉单字母方块与顶部装饰。
 * bg-elevated + radius-lg(12px) + border-subtle + shadow-xs，hover 轻抬升。
 */
import {
  FileCode2,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Presentation,
  Sparkles,
  type LucideIcon,
} from "lucide-react";

function skillIcon(name: string): LucideIcon {
  const n = name.toLowerCase();
  if (/ppt|slide|present/.test(n)) return Presentation;
  if (/xls|excel|csv|sheet|table/.test(n)) return FileSpreadsheet;
  if (/img|image|photo|ocr/.test(n)) return ImageIcon;
  if (/code|script|dev|skill-creator/.test(n)) return FileCode2;
  if (/doc|word|pdf|text|report/.test(n)) return FileText;
  return Sparkles;
}

export interface SkillCardProps {
  title: string;
  subtitle: string;
  onClick: () => void;
}

export default function SkillCard({ title, subtitle, onClick }: SkillCardProps) {
  const Icon = skillIcon(title);
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-w-0 flex-col items-start gap-1 rounded-lg border border-subtle bg-elevated px-3 py-2.5 text-left shadow-xs transition duration-150 hover:-translate-y-px hover:border-default hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/30"
    >
      <span className="flex w-full min-w-0 items-center gap-1.5">
        <Icon
          size={15}
          aria-hidden="true"
          className="shrink-0 text-secondary transition-colors duration-150 group-hover:text-primary"
        />
        <span className="min-w-0 flex-1 truncate text-base font-semibold leading-5 text-primary">
          {title}
        </span>
      </span>
      <span className="line-clamp-2 min-h-[41px] w-full break-words text-sm leading-[1.55] text-secondary">
        {subtitle}
      </span>
    </button>
  );
}
