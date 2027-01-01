/**
 * 外观设置区块（v0.9.0 设置页规范 §2.1）。
 *
 * 主题分段器（bg-muted 轨道 + 主色激活胶囊）、强调色色板、三角色字号滑块、
 * 输入框 Markdown 与时间戳两个统一开关行。
 */
import { useEffect, useState, type CSSProperties } from "react";
import {
  ACCENTS,
  ACCENT_IDS,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  normalizeCustomAccent,
} from "../lib/theme";
import SettingsCard from "./ui/SettingsCard";
import HelpTip from "./ui/HelpTip";
import Button from "./ui/Button";
import { saveMarkdownLive } from "../lib/markdownLive";
import { useMarkdownLive } from "../hooks/useMarkdownLive";
import { saveShowSessionTime } from "../lib/sessionTime";
import { useShowSessionTime } from "../hooks/useShowSessionTime";
import { Check, RotateCcw } from "lucide-react";
import Switch from "./Switch";

type ThemeApi = ReturnType<typeof import("../hooks/useTheme").useTheme>;

/**
 * 12px 主题预览小方块：半边亮半边暗，跟随系统用 45° 斜分。
 * 纯 CSS，不引图片；描边用 ring 保证在亮暗两种背景下都能看见边界。
 */
function ThemeSwatch({ id }: { id: ThemeApi["theme"] }) {
  if (id === "system") {
    return (
      <span
        aria-hidden
        className="aura-theme-swatch-system h-3 w-3 shrink-0 rounded-xs ring-1 ring-strong"
      />
    );
  }
  return (
    <span
      aria-hidden
      className="relative h-3 w-3 shrink-0 overflow-hidden rounded-xs ring-1 ring-strong"
    >
      <span className="absolute inset-y-0 left-0 w-1/2 bg-white" />
      <span className="absolute inset-y-0 right-0 w-1/2 bg-zinc-900" />
    </span>
  );
}

const THEMES: { id: ThemeApi["theme"]; label: string }[] = [
  { id: "light", label: "亮色" },
  { id: "dark", label: "暗色" },
  { id: "system", label: "跟随系统" },
];

export default function AppearanceSection({ theme }: { theme: ThemeApi }) {
  const markdownLive = useMarkdownLive();
  const showSessionTime = useShowSessionTime();
  const [hexDraft, setHexDraft] = useState(theme.customAccent ?? "");
  const [hexError, setHexError] = useState("");

  useEffect(() => {
    setHexDraft(theme.customAccent ?? "");
    setHexError("");
  }, [theme.customAccent]);

  const pickerValue =
    theme.customAccent ?? ACCENTS[theme.accent].light.brand;

  function applyCustom(raw: string) {
    const normalized = normalizeCustomAccent(raw);
    if (!normalized) {
      setHexError("请输入有效的十六进制颜色（例如 #339CFF）");
      return false;
    }
    setHexError("");
    setHexDraft(normalized);
    theme.setCustomAccent(normalized);
    return true;
  }
  const fontRows: {
    label: string;
    value: number;
    onChange: (px: number) => void;
  }[] = [
    { label: "正文", value: theme.fontSize, onChange: theme.setFontSize },
    { label: "代码", value: theme.codeFontSize, onChange: theme.setCodeFontSize },
    { label: "终端", value: theme.terminalFontSize, onChange: theme.setTerminalFontSize },
  ];

  return (
    <SettingsCard>
      <h2 className="text-base font-semibold text-primary">外观</h2>

      <div className="mt-4 divide-y divide-subtle">
        <div className="flex items-center justify-between gap-3 pb-4">
          <span className="text-base font-medium text-primary">主题</span>
          <div
            role="group"
            aria-label="主题"
            className="flex items-center gap-0.5 rounded-full bg-muted p-0.5"
          >
            {THEMES.map((t) => {
              const active = theme.theme === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => theme.setTheme(t.id)}
                  aria-pressed={active}
                  className={`flex h-7 items-center gap-1.5 rounded-full px-3 text-sm font-medium transition-colors duration-150 ${
                    active
                      ? "bg-primary-500 text-inverse shadow-xs"
                      : "text-secondary hover:text-primary"
                  }`}
                >
                  <ThemeSwatch id={t.id} />
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* 强调色：五档预设 + 自定义调色盘/hex。预设覆盖 --brand / --link /
            --bubble-user；自定义由 useTheme 派生对比度达标色并以行内变量覆盖。 */}
        <div className="py-4">
          <div className="flex items-center justify-between gap-3">
            <span className="text-base font-medium text-primary">强调色</span>
            <div role="group" aria-label="强调色" className="flex items-center gap-2.5">
              {ACCENT_IDS.map((id) => {
                const selected = !theme.customAccent && theme.accent === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setHexDraft("");
                      setHexError("");
                      theme.setAccent(id);
                    }}
                    aria-label={ACCENTS[id].label}
                    aria-pressed={selected}
                    title={`强调色：${ACCENTS[id].label}`}
                    style={{ backgroundColor: ACCENTS[id].light.brand }}
                    className={`flex h-6 w-6 items-center justify-center rounded-full transition-transform duration-150 hover:scale-110 ${
                      selected
                        ? "ring-2 ring-primary-500 ring-offset-2 ring-offset-elevated"
                        : ""
                    }`}
                  >
                    {selected && (
                      <Check size={12} className="text-inverse" aria-hidden />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-sm text-secondary">自定义</span>
            <label
              className="relative flex h-6 w-9 cursor-pointer overflow-hidden rounded-md border border-default bg-elevated transition-shadow duration-150 focus-within:ring-2 focus-within:ring-primary-500/30 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50"
              title="打开调色盘选择强调色"
            >
              <span
                aria-hidden
                data-testid="custom-accent-preview"
                className="block h-full w-full"
                style={{ backgroundColor: pickerValue }}
              />
              <input
                type="color"
                aria-label="调色盘"
                value={pickerValue}
                onChange={(e) => applyCustom(e.currentTarget.value)}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
              />
            </label>
            <input
              value={hexDraft}
              onChange={(e) => {
                const raw = e.target.value;
                setHexDraft(raw);
                if (!raw.trim()) {
                  setHexError("");
                  return;
                }
                const normalized = normalizeCustomAccent(raw);
                if (normalized) {
                  setHexError("");
                  theme.setCustomAccent(normalized);
                } else {
                  setHexError("请输入有效的十六进制颜色（例如 #339CFF）");
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  applyCustom(hexDraft);
                }
              }}
              placeholder="#339CFF"
              aria-label="自定义强调色 Hex"
              spellCheck={false}
              className="h-7 w-28 rounded-md border border-default bg-elevated px-2 font-mono text-sm text-primary outline-none transition-colors placeholder:text-tertiary focus:border-primary-500/45"
            />
            {theme.customAccent && (
              <span className="text-xs text-secondary">
                已应用自定义颜色
                <span className="ml-1 font-mono text-tertiary">
                  {theme.customAccent}
                </span>
              </span>
            )}
          </div>
          {hexError && (
            <p role="alert" className="mt-2 text-xs text-danger">
              {hexError}
            </p>
          )}
        </div>

        <div className="py-4">
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-1.5 text-base font-medium text-primary">
              字号
              <HelpTip label="正文字号作用于对话消息，代码字号作用于代码块；终端字号作用于工具输出等宽文本。" />
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={theme.resetFontSizes}
              aria-label="恢复默认字号"
              title="恢复默认字号"
            >
              <RotateCcw size={12} aria-hidden />
              恢复默认
            </Button>
          </div>

          <div className="mt-3 flex flex-col gap-3">
            {fontRows.map((row) => {
              const pct =
                ((row.value - FONT_SIZE_MIN) /
                  Math.max(1, FONT_SIZE_MAX - FONT_SIZE_MIN)) *
                100;
              return (
                <label key={row.label} className="flex items-center gap-3 text-sm">
                  <span className="w-20 shrink-0 text-secondary">
                    {row.label}字号
                  </span>
                  <input
                    type="range"
                    min={FONT_SIZE_MIN}
                    max={FONT_SIZE_MAX}
                    step={1}
                    value={row.value}
                    aria-label={`${row.label}字号`}
                    onChange={(e) => row.onChange(Number(e.currentTarget.value))}
                    style={{ "--range-pct": `${pct}%` } as CSSProperties}
                    className="aura-range min-w-0 flex-1"
                  />
                  <span className="w-12 shrink-0 text-right font-mono text-xs tabular-nums text-secondary">
                    {row.value}px
                  </span>
                </label>
              );
            })}
          </div>

        </div>

        <div className="flex items-center justify-between gap-3 py-4">
          <div className="min-w-0">
            <span className="text-base font-medium text-primary">
              输入框 Markdown 实时渲染
            </span>
            <p className="mt-0.5 text-sm leading-relaxed text-secondary">
              输入 #、**、``` 等语法时即时显示排版；关闭后回到纯文本输入。发出的仍是原始 Markdown。
            </p>
          </div>
          <Switch
            checked={markdownLive}
            label="输入框 Markdown 实时渲染"
            onChange={() => saveMarkdownLive(!markdownLive)}
          />
        </div>

        <div className="flex items-center justify-between gap-3 pt-4">
          <div className="min-w-0">
            <span className="text-base font-medium text-primary">
              显示会话时间戳
            </span>
            <p className="mt-0.5 text-sm leading-relaxed text-secondary">
              在侧栏会话行显示相对时间（今天 14:20 / 昨天 / 3 天前）。关闭后列表更紧凑，适合小屏幕与多对话。
            </p>
          </div>
          <Switch
            checked={showSessionTime}
            label="显示会话时间戳"
            onChange={() => saveShowSessionTime(!showSessionTime)}
          />
        </div>
      </div>
    </SettingsCard>
  );
}
