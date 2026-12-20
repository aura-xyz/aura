/**
 * 快捷键设置分区（v0.8.1）。
 *
 * 键位表由 lib/shortcuts 持久化，这里只负责「看 / 录 / 校验 / 恢复」。
 * 录制用捕获阶段监听并 stopImmediatePropagation：按下 Ctrl+K 时不能让
 * 全局快捷键顺手把命令面板也打开，Esc 也不能把整个设置页关掉。
 */
import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { useShortcuts } from "../hooks/useShortcuts";
import SettingsCard from "./ui/SettingsCard";
import Button from "./ui/Button";
import { useOverlay } from "../hooks/useOverlay";
import {
  SHORTCUT_ACTIONS,
  comboFromEvent,
  formatShortcut,
  resetShortcuts,
  saveShortcuts,
  validateBinding,
  type ShortcutId,
} from "../lib/shortcuts";

const GROUPS = ["对话", "导航", "面板"] as const;

type Notice = { kind: "ok" | "error"; text: string } | null;

export default function ShortcutsSection() {
  const bindings = useShortcuts();
  const [recording, setRecording] = useState<ShortcutId | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  // 录制态也压进浮层栈并置顶：Esc 先取消录制，再按一次才关设置页，
  // 否则在设置页里按 Esc 想取消录制会整页退回对话。
  useOverlay("shortcut-recording", recording !== null, () => setRecording(null));

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      // 不止 stopPropagation：同一 window 上还有 App 的全局快捷键与设置页
      // 的 Escape 监听，必须把它们一并挡掉，否则录一次键会连带触发动作。
      e.stopImmediatePropagation();
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        setRecording(null);
        setNotice(null);
        return;
      }
      if (e.isComposing) return;
      const combo = comboFromEvent(e);
      if (!combo) return; // 只按了修饰键，继续等主键
      const binding = formatShortcut(combo);
      const error = validateBinding(recording, binding, bindings);
      if (error) {
        // 保留录制态，用户可以直接换一个组合重试
        setNotice({ kind: "error", text: error });
        return;
      }
      saveShortcuts({ ...bindings, [recording]: binding });
      setRecording(null);
      setNotice({ kind: "ok", text: "键位已更新，立即生效" });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, bindings]);

  function toggleRecord(id: ShortcutId) {
    setNotice(null);
    setRecording((cur) => (cur === id ? null : id));
  }

  function resetOne(id: ShortcutId) {
    const def = SHORTCUT_ACTIONS.find((a) => a.id === id)?.default;
    if (!def) return;
    const error = validateBinding(id, def, bindings);
    if (error) {
      setNotice({ kind: "error", text: error });
      return;
    }
    saveShortcuts({ ...bindings, [id]: def });
    setNotice({ kind: "ok", text: "已恢复该动作的默认键位" });
  }

  function resetAll() {
    resetShortcuts();
    setRecording(null);
    setNotice({ kind: "ok", text: "已恢复全部默认键位" });
  }

  return (
    <SettingsCard>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-primary">键盘快捷键</h2>
          <p className="mt-1 text-sm leading-relaxed text-secondary">
            点击「更改」后直接按下想要的组合键，Esc 取消。修改立即生效并保存在本机。
            为避免影响输入与系统操作，纯按键以及 Ctrl+C / V / A / Z、Ctrl+R
            等常用组合不可绑定；刷新与开发者工具拦截是固定保护，不在此列。
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={resetAll} className="shrink-0">
          <RotateCcw size={14} aria-hidden />
          恢复默认
        </Button>
      </div>

      {notice && (
        <p
          role={notice.kind === "error" ? "alert" : "status"}
          className={`mt-4 rounded-tag px-3 py-2 text-xs ${
            notice.kind === "error"
              ? "bg-danger/10 text-danger"
              : "bg-success/10 text-success"
          }`}
        >
          {notice.text}
        </p>
      )}

      {GROUPS.map((group) => (
        <div key={group} className="mt-6">
          <h3 className="px-0.5 text-sm font-medium text-secondary">{group}</h3>
          <div className="mt-1">
            {SHORTCUT_ACTIONS.filter((a) => a.group === group).map((a) => {
              const value = bindings[a.id];
              const isRecording = recording === a.id;
              return (
                <div
                  key={a.id}
                  className="flex items-center justify-between gap-3 rounded-md border-b border-subtle px-1 py-2.5 transition-colors last:border-b-0 hover:bg-subtle/40"
                >
                  <span className="min-w-0 text-sm">{a.label}</span>
                  <div className="flex shrink-0 items-center gap-2">
                    {/* 键帽列固定 120px 右对齐：所有「更改」按钮落在同一条竖线上 */}
                    <span className="flex w-[120px] shrink-0 justify-end">
                      {isRecording ? (
                        <span className="rounded-sm border border-primary-500 px-2 py-1 text-xs text-primary-500">
                          请按下组合键…
                        </span>
                      ) : (
                        <kbd className="rounded-sm border border-subtle bg-subtle px-2 py-1 text-center font-mono text-xs text-primary">
                          {value}
                        </kbd>
                      )}
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => toggleRecord(a.id)}
                      aria-pressed={isRecording}
                      className="w-12 px-0 text-xs"
                    >
                      {isRecording ? "取消" : "更改"}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => resetOne(a.id)}
                      disabled={value === a.default}
                      aria-label={`恢复「${a.label}」的默认键位`}
                      title="恢复默认键位"
                      className="w-7 px-0 text-secondary"
                    >
                      <RotateCcw size={14} />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </SettingsCard>
  );
}
