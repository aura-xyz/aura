import { open } from "@tauri-apps/plugin-dialog";
import { ChevronDown, Folder, FolderOpen, FolderPlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAnchoredPanel } from "../hooks/useAnchoredPanel";
import { useOverlay } from "../hooks/useOverlay";
import { createTempWorkspace } from "../lib/api";
import { notify } from "../lib/notices";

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
 * 输入区的工作区选择（独立胶囊控件，v0.9.0 空状态文档 §3.2；v0.10.0 增「无工作区」）。
 *
 * 与 ModelSelect 并列但**语义独立**：这里只表达「在哪个目录工作」，不承载模型信息。
 * 点开菜单有两个选项：
 * - 选择文件夹…：原生目录选择（原有流程）；
 * - 无工作区（临时目录）：在用户主目录 `Aura/` 下按时间戳建目录并绑定，
 *   后端只建空目录，后续读写仍走现有路径白名单与 AccessScope 安全校验。
 */
export default function WorkspaceSelect({ workspace, onChange }: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelStyle = useAnchoredPanel(triggerRef, panelRef, menuOpen, "top");
  useOverlay("workspace-select-menu", menuOpen, () => setMenuOpen(false));

  useEffect(() => {
    if (!menuOpen) return;
    function onDown(e: MouseEvent) {
      const t = e.target as Node | null;
      if (!t) return;
      if (triggerRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setMenuOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  const unset = !workspace;

  async function pickFolder() {
    setMenuOpen(false);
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

  async function pickTemp() {
    setMenuOpen(false);
    setBusy(true);
    try {
      const path = await createTempWorkspace();
      await onChange(path);
    } catch (e) {
      notify("error", `创建临时工作区失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const Icon = unset ? Folder : FolderOpen;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setMenuOpen((v) => !v)}
        disabled={busy}
        aria-label={unset ? "选择工作区目录" : `工作区：${basename(workspace)}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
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

      {menuOpen &&
        createPortal(
          <div
            ref={panelRef}
            role="menu"
            aria-label="工作区选项"
            style={panelStyle}
            className="w-64 rounded-lg border border-subtle bg-elevated p-1.5 shadow-md"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => void pickFolder()}
              className="flex w-full items-start gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-primary-50"
            >
              <Folder size={14} aria-hidden className="mt-0.5 shrink-0 text-secondary" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-primary">
                  选择文件夹…
                </span>
                <span className="mt-0.5 block text-xs text-tertiary">
                  用已有的本地目录作为工作区
                </span>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => void pickTemp()}
              className="flex w-full items-start gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-primary-50"
            >
              <FolderPlus
                size={14}
                aria-hidden
                className="mt-0.5 shrink-0 text-secondary"
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-primary">
                  无工作区（临时目录）
                </span>
                <span className="mt-0.5 block text-xs text-tertiary">
                  在用户目录 Aura/ 下按时间自动新建目录存放产物
                </span>
              </span>
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
