/**
 * 模式切换器（Aura Code / Aura Work）。
 *
 * 复用设计系统下拉 Select；当前阶段切换仅改状态与品牌文案，两端界面完全一致。
 */
import Select from "./Select";
import { APP_MODE_LABEL, useAppMode, type AppMode } from "../lib/appMode";

const OPTIONS = [
  { value: "code", label: APP_MODE_LABEL.code },
  { value: "work", label: APP_MODE_LABEL.work },
];

export default function ModeSwitcher({ className = "" }: { className?: string }) {
  const [mode, setMode] = useAppMode();
  return (
    <Select
      value={mode}
      options={OPTIONS}
      onChange={(v) => setMode(v as AppMode)}
      aria-label="应用模式"
      className={className}
    />
  );
}
