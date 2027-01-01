/**
 * 插件声明的图标名 → lucide 组件（白名单映射）。
 *
 * 清单里的 `icon` 只是字符串，不能直接 `import * as icons`（会把全部图标打进
 * 包）；这里显式列出插件可用的图标，未知或缺失一律回退 `Puzzle`。
 */
import {
  Boxes,
  Briefcase,
  Folder,
  Globe,
  LayoutGrid,
  ListTodo,
  NotebookPen,
  Package,
  Palette,
  Plug,
  Puzzle,
  Sparkles,
  Store,
  Terminal,
  type LucideIcon,
} from "lucide-react";

export const PLUGIN_ICONS: Record<string, LucideIcon> = {
  Briefcase,
  Store,
  Puzzle,
  Plug,
  Sparkles,
  Globe,
  Folder,
  Terminal,
  Boxes,
  Package,
  Palette,
  LayoutGrid,
  ListTodo,
  NotebookPen,
};

/** 未知名称回退到通用拼图图标。 */
export function pluginIcon(name?: string | null): LucideIcon {
  if (!name) return Puzzle;
  return PLUGIN_ICONS[name] ?? Puzzle;
}
