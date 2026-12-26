/**
 * 通用设置 · 集成终端 Shell（v0.10.0 第 4 批）。
 *
 * 列出后端探测到的本机可用 Shell，保存为设置页默认值；终端不可用时后端
 * 会回退系统默认 Shell 并给出提示，这里也会提前标出已保存但当前不存在的项。
 */
import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import {
  getTerminalShell,
  listShells,
  rememberShell,
  setTerminalShell,
  type ShellProfile,
} from "../lib/terminal";
import { notify } from "../lib/notices";

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return "操作失败，请重试";
}

function shellLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export default function TerminalShellSetting() {
  const [shells, setShells] = useState<ShellProfile[]>([]);
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [list, saved] = await Promise.all([
        listShells(),
        getTerminalShell().catch(() => ""),
      ]);
      setShells(Array.isArray(list) ? list : []);
      setValue(typeof saved === "string" ? saved : "");
    } catch (e) {
      setShells([]);
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const stale = value !== "" && !shells.some((s) => s.path === value);

  async function choose(next: string) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = await setTerminalShell(next);
      setValue(saved);
      rememberShell(saved);
      notify(
        "ok",
        saved
          ? `默认终端 Shell 已设为 ${shellLabel(saved)}`
          : "已恢复系统默认终端 Shell",
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-base font-medium text-primary">集成终端 Shell</p>
          <p className="mt-1 text-sm leading-relaxed text-secondary">
            右侧工作台新建终端时默认使用的 Shell；探测本机可用的
            PowerShell / cmd / bash / zsh 等。所选 Shell 不可用时会自动回退系统默认并提示。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading || saving}
          aria-label="重新检测 Shell"
          title="重新检测可用 Shell"
          className="flex shrink-0 items-center gap-1 rounded-md border border-default bg-elevated px-2 py-1 text-xs text-secondary transition-colors hover:bg-subtle hover:text-primary disabled:opacity-40"
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} aria-hidden />
          重新检测
        </button>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <select
          value={value}
          onChange={(e) => void choose(e.target.value)}
          disabled={loading || saving}
          aria-label="集成终端 Shell"
          className="h-8 min-w-[240px] max-w-full rounded-md border border-default bg-elevated px-2 text-sm text-primary outline-none transition-colors focus:border-primary-500/45 disabled:opacity-50"
        >
          <option value="">系统默认（自动检测）</option>
          {stale && (
            <option value={value}>
              {shellLabel(value)}（当前不可用，将回退系统默认）
            </option>
          )}
          {shells.map((s) => (
            <option key={s.path} value={s.path}>
              {s.name} · {s.kind}
            </option>
          ))}
        </select>
        {value && !stale && (
          <span
            className="min-w-0 max-w-full truncate font-mono text-xs text-tertiary"
            title={value}
          >
            {value}
          </span>
        )}
      </div>

      {loading && (
        <p className="mt-2 text-xs text-secondary">正在探测可用的 Shell…</p>
      )}
      {!loading && shells.length === 0 && !error && (
        <p className="mt-2 text-xs text-secondary">
          没有探测到可选 Shell，打开终端时会使用系统默认。
        </p>
      )}
      {stale && (
        <p role="status" className="mt-2 text-xs text-warning">
          已保存的 Shell「{shellLabel(value)}」当前不存在，打开终端时会回退系统默认。
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
