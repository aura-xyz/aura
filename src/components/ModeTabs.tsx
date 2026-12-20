import { MODES, MODE_HINT, MODE_LABEL, type Mode } from "../lib/mode";

interface Props {
  mode: Mode;
  onChange: (m: Mode) => void;
  disabled?: boolean;
}

/**
 * 模式切换分段控件（v0.9.0：bg-muted 轨道 + 主色实心激活项）。
 *
 * 语义是「下一次发送采用哪个模式」，而非锁定当前会话——
 * 用户可以在同一个会话里先规划、再执行，中途改主意是合法的。
 */
export default function ModeTabs({ mode, onChange, disabled }: Props) {
  return (
    <div
      role="tablist"
      aria-label="会话模式"
      className="flex shrink-0 items-center gap-0.5 rounded-full bg-muted p-0.5"
    >
      {MODES.map((m) => {
        const active = m === mode;
        return (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={active}
            title={MODE_HINT[m]}
            disabled={disabled}
            onClick={() => onChange(m)}
            className={[
              "h-6 rounded-full px-2.5 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/30",
              active
                ? "bg-primary-500 text-inverse shadow-xs"
                : "text-secondary hover:text-primary",
              disabled ? "cursor-not-allowed opacity-50" : "",
            ].join(" ")}
          >
            {MODE_LABEL[m]}
          </button>
        );
      })}
    </div>
  );
}
