/**
 * 插件通用外观面板（v0.10.0 appearance-plus）。
 *
 * 宿主只实现通用能力：读取插件下发的 appearance.json（预设主题、背景色板、
 * 上传图片约束、高级控件），渲染设置卡片、读写按插件隔离的本地状态并应用
 * 到根元素。所有具体预设、令牌与文案来自插件资源，主包不硬编码插件内容。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ImagePlus,
  Palette,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-react";
import Button from "./ui/Button";
import HelpTip from "./ui/HelpTip";
import SettingsCard from "./ui/SettingsCard";
import type { PluginRuntime } from "../lib/plugins";
import {
  applyPluginAppearance,
  clampControlValue,
  defaultAppearanceState,
  fileToAppearanceImage,
  formatControlDisplay,
  loadAppearanceState,
  normalizeAppearanceConfig,
  saveAppearanceState,
  validateAppearanceImageFile,
  type PluginAppearanceConfig,
  type PluginAppearanceState,
  type ThemeLike,
} from "../lib/pluginAppearance";

interface Props {
  runtime: PluginRuntime;
  settingId: string;
  theme: ThemeLike;
}

function sameState(a: PluginAppearanceState, b: PluginAppearanceState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export default function PluginAppearancePanel({ runtime, settingId, theme }: Props) {
  const config = useMemo<PluginAppearanceConfig | null>(
    () => normalizeAppearanceConfig(runtime.appearanceConfig),
    [runtime.appearanceConfig],
  );
  const [state, setState] = useState<PluginAppearanceState | null>(() =>
    config ? loadAppearanceState(runtime.id, config) : null,
  );
  const [imageError, setImageError] = useState<string | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const settingLabel =
    runtime.settings.find((s) => s.id === settingId)?.label || runtime.name;

  // 插件切换（或配置变化）时重新读取对应插件的本地状态
  useEffect(() => {
    if (!config) {
      setState(null);
      return;
    }
    setState(loadAppearanceState(runtime.id, config));
    setImageError(null);
  }, [runtime.id, config]);

  // 状态或解析后的主题变化时即时也能预览（App 级同步负责常驻）
  useEffect(() => {
    if (!config || !state) return;
    applyPluginAppearance(runtime.id, config, state, theme.resolved);
  }, [runtime.id, config, state, theme.resolved]);

  if (!config || !state) {
    return (
      <SettingsCard
        title={
          <span className="flex items-center gap-2">
            <Palette size={15} aria-hidden className="text-secondary" />
            {settingLabel}
          </span>
        }
      >
        <p role="alert" className="text-sm text-danger">
          外观配置无效：插件提供的 appearance 配置无法解析。请重新安装插件或联系插件作者。
        </p>
      </SettingsCard>
    );
  }

  function update(next: PluginAppearanceState) {
    saveAppearanceState(runtime.id, next);
    setState(next);
  }

  function choosePreset(id: string) {
    if (!config || !state) return;
    const preset = config.presets.find((p) => p.id === id);
    if (!preset) return;
    if (preset.theme) theme.setTheme(preset.theme);
    update({ ...state, preset: id });
  }

  function chooseColor(color: string | null) {
    if (!config || !state) return;
    update({
      ...state,
      background: { ...state.background, color },
    });
  }

  function setControl(controlId: string, raw: number) {
    if (!config || !state) return;
    const control = config.controls.find((c) => c.id === controlId);
    if (!control) return;
    update({
      ...state,
      values: {
        ...state.values,
        [controlId]: clampControlValue(control, raw),
      },
    });
  }

  async function onPickImage(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !config?.background || !state) return;
    const error = validateAppearanceImageFile(file, config.background.image);
    if (error) {
      setImageError(error);
      return;
    }
    setImageError(null);
    setImageBusy(true);
    try {
      const dataUrl = await fileToAppearanceImage(file, config.background.image);
      update({
        ...state,
        background: { ...state.background, image: dataUrl },
      });
    } catch (err) {
      setImageError(err instanceof Error ? err.message : String(err));
    } finally {
      setImageBusy(false);
    }
  }

  const defaults = defaultAppearanceState(config);
  const isDefault = sameState(state, defaults);
  const resolved = theme.resolved;

  return (
    <div className="flex flex-col gap-5">
      <SettingsCard
        title={
          <span className="flex items-center gap-2">
            <Palette size={15} aria-hidden className="text-secondary" />
            {config.title}
          </span>
        }
        description={config.description}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-secondary">
            当前插件：<span className="text-primary">{runtime.name}</span>
            <span className="ml-2 font-mono text-tertiary">v{runtime.version}</span>
          </p>
          <Button
            variant="secondary"
            size="sm"
            disabled={isDefault}
            onClick={() => {
              setImageError(null);
              update(defaultAppearanceState(config));
            }}
          >
            <RotateCcw size={12} aria-hidden className="mr-1" />
            恢复默认
          </Button>
        </div>

        {/* 预设主题 */}
        <section className="mt-5 border-t border-subtle pt-4">
          <div className="flex items-center gap-1.5">
            <h3 className="text-sm font-semibold text-primary">预设主题</h3>
            <HelpTip label="一键切换全局表面、边框与文字令牌；不会覆盖你的强调色与用户气泡配色。" />
          </div>
          <div
            role="group"
            aria-label="预设主题"
            className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3"
          >
            {config.presets.map((preset) => {
              const active = state.preset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => choosePreset(preset.id)}
                  className={`flex min-w-0 flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/30 ${
                    active
                      ? "border-primary-500 bg-primary-50"
                      : "border-subtle bg-surface hover:border-default hover:bg-subtle/60"
                  }`}
                >
                  <span className="flex w-full items-center gap-1.5">
                    <span className="text-sm font-medium text-primary">
                      {preset.name}
                    </span>
                    {active && (
                      <Check
                        size={13}
                        aria-hidden
                        className="ml-auto shrink-0 text-primary-500"
                      />
                    )}
                  </span>
                  {preset.description && (
                    <span className="line-clamp-2 text-xs leading-relaxed text-secondary">
                      {preset.description}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </section>

        {/* 背景自定义 */}
        {config.background && (
          <section className="mt-5 border-t border-subtle pt-4">
            <div className="flex items-center gap-1.5">
              <h3 className="text-sm font-semibold text-primary">
                {config.background.label}
              </h3>
              {config.background.description && (
                <HelpTip label={config.background.description} />
              )}
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              {config.background.colors.map((color) => {
                const active = state.background.color === color && !state.background.image;
                return (
                  <button
                    key={color}
                    type="button"
                    aria-label={`背景色 ${color}`}
                    aria-pressed={active}
                    title={color}
                    onClick={() => chooseColor(color)}
                    style={{ backgroundColor: color }}
                    className={`relative flex h-7 w-7 items-center justify-center rounded-full border border-default transition-transform duration-150 hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/30 ${
                      active
                        ? "ring-2 ring-primary-500 ring-offset-2 ring-offset-elevated"
                        : ""
                    }`}
                  >
                    {active && (
                      <Check
                        size={12}
                        aria-hidden
                        className={
                          color.toLowerCase() === "#ffffff" ||
                          color.toLowerCase() === "#f6f7fb" ||
                          color.toLowerCase() === "#f2f7f1" ||
                          color.toLowerCase() === "#f7f1e8" ||
                          color.toLowerCase() === "#eef3f9"
                            ? "text-primary"
                            : "text-inverse"
                        }
                      />
                    )}
                  </button>
                );
              })}
              <button
                type="button"
                aria-pressed={!state.background.color && !state.background.image}
                onClick={() => chooseColor(null)}
                className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  !state.background.color && !state.background.image
                    ? "border-primary-500 bg-primary-50 text-primary"
                    : "border-subtle text-secondary hover:border-default hover:text-primary"
                }`}
              >
                默认背景
              </button>
              <label className="flex items-center gap-2 text-xs text-secondary">
                <span>自定义</span>
                <input
                  type="color"
                  aria-label="自定义背景色"
                  value={state.background.color ?? "#ffffff"}
                  onChange={(e) => chooseColor(e.currentTarget.value)}
                  className="h-6 w-9 cursor-pointer rounded-md border border-default bg-elevated p-0.5"
                />
              </label>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <input
                ref={fileRef}
                type="file"
                aria-label="上传背景图片"
                accept={config.background.image.accept.join(",")}
                onChange={(e) => void onPickImage(e)}
                className="sr-only"
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={imageBusy}
                onClick={() => fileRef.current?.click()}
              >
                <Upload size={12} aria-hidden className="mr-1" />
                {imageBusy ? "正在压缩…" : "上传图片"}
              </Button>
              {state.background.image && (
                <>
                  <div
                    role="img"
                    aria-label="背景预览"
                    title="当前背景图片（已保存在本机）"
                    style={{ backgroundImage: `url("${state.background.image}")` }}
                    className="h-9 w-16 rounded-md border border-subtle bg-cover bg-center"
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      if (!state) return;
                      update({
                        ...state,
                        background: { ...state.background, image: null },
                      });
                    }}
                  >
                    <Trash2 size={12} aria-hidden className="mr-1" />
                    移除图片
                  </Button>
                </>
              )}
              <span className="inline-flex items-center gap-1 text-xs text-tertiary">
                <ImagePlus size={12} aria-hidden />
                支持 PNG / JPEG / WebP，自动压缩后保存本机
              </span>
            </div>
            {imageError && (
              <p role="alert" className="mt-2 text-xs text-danger">
                {imageError}
              </p>
            )}
          </section>
        )}

        {/* 高级外观 */}
        {config.controls.length > 0 && (
          <section className="mt-5 border-t border-subtle pt-4">
            <h3 className="text-sm font-semibold text-primary">高级外观</h3>
            <div className="mt-3 flex flex-col gap-4">
              {config.controls.map((control) => {
                const value = state.values[control.id] ?? control.default;
                return (
                  <label key={control.id} className="block">
                    <span className="flex items-center gap-1.5 text-sm text-primary">
                      {control.label}
                      {control.description && <HelpTip label={control.description} />}
                      <span
                        className="ml-auto font-mono text-xs tabular-nums text-secondary"
                        data-testid={`appearance-value-${control.id}`}
                      >
                        {formatControlDisplay(control, value)}
                      </span>
                    </span>
                    <input
                      type="range"
                      aria-label={control.label}
                      min={control.min}
                      max={control.max}
                      step={control.step}
                      value={value}
                      onChange={(e) =>
                        setControl(control.id, Number(e.currentTarget.value))
                      }
                      style={
                        {
                          "--range-pct": `${
                            ((value - control.min) / Math.max(1e-6, control.max - control.min)) *
                            100
                          }%`,
                        } as React.CSSProperties
                      }
                      className="aura-range mt-2 w-full"
                    />
                  </label>
                );
              })}
            </div>
          </section>
        )}
      </SettingsCard>

      {isDefault && (
        <p className="px-1 text-xs text-tertiary" data-active-scheme={resolved}>
          当前为默认外观，未修改主题与背景。
        </p>
      )}
    </div>
  );
}
