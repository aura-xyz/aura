import { open } from "@tauri-apps/plugin-dialog";
import { ChevronDown, Folder, FolderOpen } from "lucide-react";
import { useState } from "react";

interface Props {
  /** 当前对话已绑定的目录；空串表示还没选 */
  workspace: string;
  onChange: (path: string) => Promise<void>;
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/**
 * 输入区的工作区选择（独立胶囊控件，v0.9.0 空状态文档 §3.2）。
 *
 * 与 ModelSelect 并列但**语义独立**：这里只表达「在哪个目录工作」，不承载模型信息。
 * 新建对话先落到一个空目录，等在这里选定后才算定了归属。
 */
export default function WorkspaceSelect({ workspace, onChange }: Props) {
  const [busy, setBusy] = useState(false);
  const unset = !workspace;

  async function pick() {
    setBusy(true);
    try {
      const dir = await open({ directory: true, title: "选择工作区目录" });
      if (typeof dir === "string") await onChange(dir);
    } catch {
      /* 用户取消或目录无效时静默 */
    } finally {
      setBusy(false);
    }
  }

  const Icon = unset ? Folder : FolderOpen;

  return (
    <button
      type="button"
      onClick={pick}
      disabled={busy}
      aria-label={unset ? "选择工作区目录" : `工作区：${basename(workspace)}`}
      title={workspace || "选择工作区目录"}
      // shrink-0 + 内部 truncate：工作区名要能被截断，但不能把图标压扁。
      className="flex min-w-0 shrink-0 items-center gap-1 rounded-full px-2 py-1.5 text-sm text-secondary transition-colors duration-150 hover:bg-muted hover:text-primary disabled:opacity-60"
    >
      <Icon size={14} className="shrink-0" aria-hidden />
      <span className="max-w-28 truncate">
        {unset ? "选择工作区" : basename(workspace)}
      </span>
      <ChevronDown size={12} className="shrink-0 text-tertiary" aria-hidden />
    </button>
  );
}
