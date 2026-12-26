/**
 * 首次运行向导（v0.10.0 第 7 批，正式版）。
 *
 * 应用内覆盖层（不另开窗口），5 步：欢迎（模式/昵称/头像）→ 模型配置 →
 * 插件市场 → 外观 → 结束。模式、主题、资料选择即时生效；完成/跳过/关闭
 * 都会写 `onboarding_completed`（后端 settings 表 + localStorage 镜像），
 * 之后不再自动弹出，设置里的「重新运行首次向导」可再次打开。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Cloud,
  Laptop,
  Monitor,
  Moon,
  Puzzle,
  RefreshCw,
  Sun,
  Upload,
  X,
  type LucideIcon,
} from "lucide-react";
import Button from "./ui/Button";
import Input from "./ui/Input";
import Select from "./Select";
import Switch from "./Switch";
import UserAvatar from "./UserAvatar";
import { useOverlay } from "../hooks/useOverlay";
import type { useTheme } from "../hooks/useTheme";
import { useStore } from "../store";
import { APP_MODE_DESC, APP_MODE_LABEL, useAppMode, type AppMode } from "../lib/appMode";
import { presetById } from "../lib/providers";
import {
  getModels,
  getProviderStatuses,
  getProviders,
  refreshProviderModels,
  setProviders,
  type ProviderConfig,
} from "../lib/api";
import { AVATAR_ACCEPT, AVATAR_MAX_SOURCE_BYTES, compressAvatar } from "../lib/avatar";
import {
  DEFAULT_NICKNAME,
  NICKNAME_MAX,
  normalizeNickname,
  saveProfile,
  useProfile,
  validAvatarDataUrl,
} from "../lib/profile";
import { markOnboardingCompleted } from "../lib/onboarding";
import {
  MARKET_PLUGIN_ID,
  errorText,
  installPlugin,
  listPlugins,
  setPluginEnabled,
  type PluginProgress,
} from "../lib/plugins";
import { stageLabel } from "../lib/plugin";
import { refreshPlugins } from "../lib/pluginRegistry";

interface Props {
  theme: ReturnType<typeof useTheme>;
  onClose: () => void;
}

type StepId = "welcome" | "model" | "plugins" | "appearance" | "done";
const STEPS: StepId[] = ["welcome", "model", "plugins", "appearance", "done"];
const STEP_TITLES: Record<StepId, string> = {
  welcome: "欢迎",
  model: "模型服务",
  plugins: "插件",
  appearance: "外观",
  done: "完成",
};

/** 向导只列常用云厂商；完整清单与自定义端点留给 设置 → 模型服务。 */
const CLOUD_PRESET_IDS = [
  "deepseek",
  "openai",
  "openrouter",
  "kimi",
  "zhipu",
  "siliconflow",
  "dashscope",
];
const LOCAL_PRESET_IDS = ["ollama", "llamacpp"];

type ThemePref = "light" | "dark" | "system";
const THEME_OPTIONS: Array<{ id: ThemePref; label: string; hint: string; icon: LucideIcon }> = [
  { id: "light", label: "浅色", hint: "明亮清爽的浅色界面", icon: Sun },
  { id: "dark", label: "深色", hint: "低光环境更护眼", icon: Moon },
  { id: "system", label: "跟随系统", hint: "跟随系统外观自动切换", icon: Monitor },
];
const THEME_LABEL: Record<ThemePref, string> = {
  light: "浅色",
  dark: "深色",
  system: "跟随系统",
};

type ModelChoice = "cloud" | "local" | "later";
type ModelOutcome = { ok: boolean; label: string; detail: string };
type PluginState = "idle" | "installing" | "installed" | "failed" | "skipped";

const MODE_ICONS: Record<AppMode, LucideIcon> = { code: Laptop, work: Puzzle };

export default function OnboardingWizard({ theme, onClose }: Props) {
  const [mode, setAppMode] = useAppMode();
  const profile = useProfile();
  const { refreshModels, setModel: selectModel } = useStore();

  const [stepIdx, setStepIdx] = useState(0);
  const step = STEPS[stepIdx];
  const [exiting, setExiting] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ── 1. 欢迎页：昵称 / 头像 ──
  const [nickname, setNickname] = useState(profile.nickname);
  const [avatar, setAvatar] = useState<string | null>(profile.avatar);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);

  // ── 2. 模型配置 ──
  const [modelChoice, setModelChoice] = useState<ModelChoice>("cloud");
  const [cloudPreset, setCloudPreset] = useState(CLOUD_PRESET_IDS[0]);
  const [cloudKey, setCloudKey] = useState("");
  const [localPreset, setLocalPreset] = useState(LOCAL_PRESET_IDS[0]);
  const [localUrl, setLocalUrl] = useState(
    () => presetById(LOCAL_PRESET_IDS[0])?.baseUrl ?? "http://127.0.0.1:11434",
  );
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelResult, setModelResult] = useState<ModelOutcome | null>(null);

  // ── 3. 插件市场 ──
  const [wantPlugin, setWantPlugin] = useState(true);
  const [pluginState, setPluginState] = useState<PluginState>("idle");
  const [pluginVersion, setPluginVersion] = useState("");
  const [pluginProgress, setPluginProgress] = useState("");
  const [pluginError, setPluginError] = useState<string | null>(null);
  const installingRef = useRef(false);

  // Esc = 跳过向导（浮层栈里只关最上层）
  useOverlay("onboarding-wizard", true, () => void finish());

  // 安装进度：只认向导自己发起的那次安装
  useEffect(() => {
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void listen<PluginProgress>("plugin:progress", (event) => {
      const p = event.payload;
      if (!p || !installingRef.current) return;
      setPluginProgress(`${stageLabel(p.stage)}：${p.message}`);
    })
      .then((un) => {
        if (cancelled) un();
        else dispose = un;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  // 已有安装状态（重跑向导时回填，不重复安装；被禁用的会在进入插件步后重新启用）
  useEffect(() => {
    let cancelled = false;
    void listPlugins()
      .then((list) => {
        if (cancelled) return;
        const hit = list.installed.find((p) => p.id === MARKET_PLUGIN_ID);
        if (!hit) return;
        setPluginVersion(hit.version);
        if (hit.enabled) setPluginState("installed");
      })
      .catch(() => {
        /* 读不到已安装列表按未安装处理 */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function startInstall() {
    if (installingRef.current) return;
    installingRef.current = true;
    setPluginState("installing");
    setPluginError(null);
    setPluginProgress("准备安装…");
    try {
      const list = await listPlugins();
      const hit = list.installed.find((p) => p.id === MARKET_PLUGIN_ID);
      let version = hit?.version ?? "";
      if (hit) {
        if (!hit.enabled) await setPluginEnabled(MARKET_PLUGIN_ID, true);
      } else {
        const summary = await installPlugin(MARKET_PLUGIN_ID, false, false);
        version = summary.version;
      }
      await refreshPlugins();
      if (!mountedRef.current) return;
      setPluginVersion(version);
      setPluginState("installed");
      setPluginProgress("");
    } catch (e) {
      if (!mountedRef.current) return;
      setPluginState("failed");
      setPluginProgress("");
      setPluginError(errorText(e));
    } finally {
      installingRef.current = false;
    }
  }

  function toggleWant(next: boolean) {
    if (pluginState === "installing" || pluginState === "installed") return;
    setWantPlugin(next);
    setPluginError(null);
    setPluginProgress("");
    setPluginState("idle");
  }

  function laterPlugin() {
    setWantPlugin(false);
    setPluginError(null);
    setPluginProgress("");
    setPluginState("skipped");
  }

  async function onPickAvatar(file: File | undefined) {
    if (!file || avatarBusy) return;
    setAvatarBusy(true);
    setAvatarError(null);
    try {
      setAvatar(await compressAvatar(file));
    } catch (e) {
      setAvatarError(errorText(e));
    } finally {
      setAvatarBusy(false);
    }
  }

  /** 保存资料并标记完成后退出向导（跳过/关闭/进入 Aura 共用）。 */
  async function finish() {
    if (exiting) return;
    setExiting(true);
    try {
      saveProfile({ nickname: normalizeNickname(nickname), avatar });
      await markOnboardingCompleted(true);
    } finally {
      if (mountedRef.current) setExiting(false);
      onClose();
    }
  }

  /**
   * 插件步的主按钮：勾选且未安装时先走真实安装链路（留在本步看进度/结果），
   * 装完或选择跳过后再点一次才进入下一步；失败后主按钮仍可继续（不阻断）。
   */
  function goNext() {
    if (step === "plugins") {
      if (pluginState === "installing") return;
      if (wantPlugin && pluginState === "idle") {
        void startInstall();
        return;
      }
    }
    setStepIdx((i) => Math.min(STEPS.length - 1, i + 1));
  }

  function goBack() {
    setStepIdx((i) => Math.max(0, i - 1));
  }

  /** 保存模型供应商并探测连通性（云厂商填 Key；本地填端点地址）。 */
  async function configureModel() {
    if (modelBusy) return;
    setModelError(null);
    setModelResult(null);
    const isLocal = modelChoice === "local";
    const preset = presetById(isLocal ? localPreset : cloudPreset);
    if (!preset) {
      setModelError("请选择要配置的模型来源");
      return;
    }
    const key = cloudKey.trim();
    if (!isLocal && !key) {
      setModelError("请先填入 API Key");
      return;
    }
    const baseUrl = isLocal ? localUrl.trim() : preset.baseUrl;
    if (isLocal && !/^https?:\/\//i.test(baseUrl)) {
      setModelError("本地端点需以 http:// 或 https:// 开头");
      return;
    }
    setModelBusy(true);
    try {
      const providers = await getProviders();
      const idx = providers.findIndex((p) => p.preset === preset.id || p.id === preset.id);
      let providerId: string;
      if (idx >= 0) {
        const cur = providers[idx];
        providerId = cur.id;
        const next: ProviderConfig = {
          ...cur,
          preset: preset.id,
          kind: preset.kind,
          name: cur.name.trim() || preset.label,
          base_url: baseUrl,
          api_key: isLocal ? cur.api_key : key,
          models_path: preset.modelsPath ?? null,
          enabled: true,
        };
        providers[idx] = next;
      } else {
        let unique = preset.id;
        let n = 2;
        while (providers.some((p) => p.id === unique)) unique = `${preset.id}-${n++}`;
        providerId = unique;
        providers.push({
          id: unique,
          preset: preset.id,
          kind: preset.kind,
          name: preset.label,
          base_url: baseUrl,
          api_key: isLocal ? "" : key,
          headers: {},
          models_path: preset.modelsPath ?? null,
          deployment: null,
          api_version: null,
          enabled: true,
        });
      }
      await setProviders(providers);

      // 拉模型列表：部分厂商不提供列表接口，失败只记提示不阻断
      let note = "";
      try {
        await refreshProviderModels(providerId);
      } catch {
        note = "（模型列表未拉取到，稍后可在 设置 → 模型服务 手动添加）";
      }
      await refreshModels();
      try {
        const models = await getModels();
        const mine = models.filter((m) => m.provider === providerId);
        if (mine.length > 0) {
          await selectModel(mine.find((m) => m.pinned)?.key ?? mine[0].key);
        }
      } catch {
        /* 选模型失败不影响连通性判断 */
      }

      const statuses = await getProviderStatuses();
      const st = statuses.find((s) => s.id === providerId);
      setModelResult(
        st?.ok
          ? {
              ok: true,
              label: preset.label,
              detail: `连接正常${st.latency_ms > 0 ? ` · ${st.latency_ms}ms` : ""}${note}`,
            }
          : {
              ok: false,
              label: preset.label,
              detail: `${st?.message || "连接失败"}${note}`,
            },
      );
    } catch (e) {
      setModelError(`配置失败：${errorText(e)}`);
    } finally {
      setModelBusy(false);
    }
  }

  function pickModelChoice(next: ModelChoice) {
    setModelChoice(next);
    setModelError(null);
    setModelResult(null);
  }

  function pickLocalPreset(id: string) {
    setLocalPreset(id);
    const p = presetById(id);
    if (p) setLocalUrl(p.baseUrl);
    setModelError(null);
    setModelResult(null);
  }

  const previewName = normalizeNickname(nickname);
  const modelSummary =
    modelChoice === "later" || !modelResult
      ? "稍后配置（设置 → 模型服务）"
      : modelResult.ok
        ? `已连接 ${modelResult.label}`
        : `${modelResult.label} · 已保存，连通性待确认`;
  const pluginSummary =
    pluginState === "installed"
      ? `已安装${pluginVersion ? ` v${pluginVersion}` : ""}`
      : "未安装（可在设置 → 插件补装）";
  const canNext = !(step === "plugins" && pluginState === "installing");
  const nextLabel =
    step === "plugins" && wantPlugin && pluginState === "idle"
      ? "安装插件市场"
      : step === "plugins" && pluginState === "installing"
        ? "正在安装…"
        : "下一步";
  const isLast = step === "done";

  return (
    <div
      data-testid="onboarding-wizard"
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-6"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="首次运行向导"
        className="flex max-h-[90vh] min-h-[420px] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-subtle bg-elevated shadow-lg"
      >
        {/* 头部：标题 + 进度点 + 关闭 */}
        <header className="flex items-center gap-3 border-b border-subtle px-6 py-4">
          <img
            src="/logo.png"
            alt="Aura"
            draggable={false}
            className="h-6 w-6 shrink-0 select-none"
          />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-primary">
              首次运行向导
              <span className="ml-2 text-xs font-normal text-tertiary">
                {stepIdx + 1} / {STEPS.length} · {STEP_TITLES[step]}
              </span>
            </h2>
          </div>
          <div className="flex shrink-0 items-center gap-1.5" aria-hidden>
            {STEPS.map((s, i) => (
              <span
                key={s}
                className={`h-1.5 rounded-full transition-all ${
                  i === stepIdx
                    ? "w-4 bg-brand"
                    : i < stepIdx
                      ? "w-1.5 bg-brand/50"
                      : "w-1.5 bg-subtle"
                }`}
              />
            ))}
          </div>
          <button
            type="button"
            aria-label="关闭向导"
            disabled={exiting}
            onClick={() => void finish()}
            className="shrink-0 rounded-md p-1 text-secondary transition-colors hover:text-primary disabled:opacity-40"
          >
            <X size={15} />
          </button>
        </header>

        {/* 主体 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {step === "welcome" && (
            <WelcomeStep
              mode={mode}
              onMode={(next) => setAppMode(next)}
              nickname={nickname}
              onNickname={setNickname}
              avatar={avatar}
              avatarBusy={avatarBusy}
              avatarError={avatarError}
              onPickAvatar={(f) => void onPickAvatar(f)}
              onClearAvatar={() => setAvatar(null)}
            />
          )}

          {step === "model" && (
            <section className="flex flex-col gap-4">
              <StepHeading
                title="配置模型服务"
                desc="选一个常用云厂商填 API Key，或连接本地端点；详细配置（多供应商、自定义模型）请到「设置 → 模型服务」。"
              />

              <div className="flex flex-wrap gap-2" role="group" aria-label="模型来源">
                <ChoiceChip
                  active={modelChoice === "cloud"}
                  icon={Cloud}
                  label="云厂商"
                  onClick={() => pickModelChoice("cloud")}
                />
                <ChoiceChip
                  active={modelChoice === "local"}
                  icon={Laptop}
                  label="本地端点"
                  onClick={() => pickModelChoice("local")}
                />
                <ChoiceChip
                  active={modelChoice === "later"}
                  label="稍后配置"
                  onClick={() => pickModelChoice("later")}
                />
              </div>

              {modelChoice === "later" ? (
                <p className="rounded-lg border border-subtle bg-surface px-4 py-3 text-xs leading-relaxed text-secondary">
                  稍后可在「设置 → 模型服务」配置模型供应商；未配置前无法发送对话。
                </p>
              ) : (
                <div className="flex flex-col gap-3 rounded-lg border border-subtle bg-surface p-4">
                  {modelChoice === "cloud" ? (
                    <>
                      <Field label="厂商">
                        <Select
                          aria-label="云厂商"
                          value={cloudPreset}
                          options={CLOUD_PRESET_IDS.map((id) => ({
                            value: id,
                            label: presetById(id)?.label ?? id,
                          }))}
                          onChange={(v) => {
                            setCloudPreset(v);
                            setModelError(null);
                            setModelResult(null);
                          }}
                        />
                      </Field>
                      <Field label="API Key">
                        <Input
                          mono
                          type="password"
                          aria-label="API Key"
                          value={cloudKey}
                          onChange={(e) => setCloudKey(e.target.value)}
                          placeholder="粘贴厂商控制台申请的 API Key"
                        />
                      </Field>
                      <p className="text-[11px] leading-relaxed text-tertiary">
                        Key 只保存在本机（加密存储），不会上传到任何第三方。
                      </p>
                    </>
                  ) : (
                    <>
                      <Field label="本地服务">
                        <Select
                          aria-label="本地服务"
                          value={localPreset}
                          options={LOCAL_PRESET_IDS.map((id) => ({
                            value: id,
                            label: presetById(id)?.label ?? id,
                          }))}
                          onChange={pickLocalPreset}
                        />
                      </Field>
                      <Field label="端点地址">
                        <Input
                          mono
                          aria-label="本地端点地址"
                          value={localUrl}
                          onChange={(e) => setLocalUrl(e.target.value)}
                          placeholder="http://127.0.0.1:11434"
                        />
                      </Field>
                      <p className="text-[11px] leading-relaxed text-tertiary">
                        本地服务无需 API Key；确认服务已启动后再测试连接。
                      </p>
                    </>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={modelBusy}
                      onClick={() => void configureModel()}
                    >
                      {modelBusy ? "正在测试…" : "保存并测试连接"}
                    </Button>
                    {modelResult && (
                      <span
                        role="status"
                        className={`min-w-0 flex-1 break-words text-xs ${
                          modelResult.ok ? "text-success" : "text-danger"
                        }`}
                      >
                        {modelResult.ok ? "✓ " : "✕ "}
                        {modelResult.detail}
                        {!modelResult.ok && "（可跳过，稍后在设置里调整）"}
                      </span>
                    )}
                  </div>
                  {modelError && (
                    <p role="alert" className="break-words text-xs text-danger">
                      {modelError}
                    </p>
                  )}
                </div>
              )}
            </section>
          )}

          {step === "plugins" && (
            <section className="flex flex-col gap-4">
              <StepHeading
                title="启用插件市场"
                desc="官方「插件市场」以独立插件分发，安装后可从侧栏入口浏览、安装与更新插件。不启用也可以，之后可在「设置 → 插件」随时补装。"
              />

              <div className="flex flex-col gap-3 rounded-lg border border-subtle bg-surface p-4">
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-brand/10 text-brand">
                    <Puzzle size={16} aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-primary">
                      启用并安装「插件市场」
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-secondary">
                      勾选后点击下方「安装插件市场」：从官方源下载并做 sha256 校验与静态审查后安装，完成后侧栏会出现「插件市场」入口。
                    </p>
                  </div>
                  <Switch
                    checked={wantPlugin}
                    disabled={
                      pluginState === "installing" || pluginState === "installed"
                    }
                    label="启用插件市场"
                    onChange={() => toggleWant(!wantPlugin)}
                  />
                </div>

                {wantPlugin && pluginState === "installing" && (
                  <p role="status" className="text-xs text-secondary">
                    {pluginProgress || "正在安装插件市场…"}
                  </p>
                )}

                {wantPlugin && pluginState === "installed" && (
                  <p role="status" className="flex items-center gap-1.5 text-xs text-success">
                    <Check size={13} aria-hidden />
                    已安装并启用「插件市场」{pluginVersion ? ` v${pluginVersion}` : ""}
                  </p>
                )}

                {wantPlugin && pluginState === "failed" && (
                  <div
                    role="alert"
                    className="rounded-md border border-danger-border bg-danger-bg px-3 py-2.5"
                  >
                    <p className="break-words text-xs leading-relaxed text-danger">
                      安装失败：{pluginError || "未知错误"}。请检查网络连接后重试；也可以先稍后补装，在「设置 → 插件」里随时安装。
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setPluginState("idle");
                          setPluginError(null);
                          void startInstall();
                        }}
                      >
                        <RefreshCw size={12} aria-hidden className="mr-1" />
                        重试
                      </Button>
                      <Button variant="ghost" size="sm" onClick={laterPlugin}>
                        稍后补装
                      </Button>
                    </div>
                  </div>
                )}

                {(!wantPlugin || pluginState === "skipped") && (
                  <p className="text-xs leading-relaxed text-secondary">
                    将跳过安装；之后可在「设置 → 插件」随时安装插件市场。
                  </p>
                )}
              </div>
            </section>
          )}

          {step === "appearance" && (
            <section className="flex flex-col gap-4">
              <StepHeading
                title="选择外观"
                desc="选一个喜欢的主题，随时可在「设置 → 外观」里切换或微调强调色与字号。"
              />
              <div className="grid gap-2 sm:grid-cols-3" role="group" aria-label="主题">
                {THEME_OPTIONS.map((opt) => {
                  const Icon = opt.icon;
                  const active = theme.theme === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => theme.setTheme(opt.id)}
                      className={`flex flex-col items-start gap-2 rounded-lg border px-4 py-3 text-left transition-colors ${
                        active
                          ? "border-brand bg-brand/5 text-primary"
                          : "border-subtle bg-surface text-secondary hover:border-default"
                      }`}
                    >
                      <Icon size={18} aria-hidden className={active ? "text-brand" : ""} />
                      <span className="text-sm font-medium">{opt.label}</span>
                      <span className="text-[11px] leading-relaxed text-tertiary">
                        {opt.hint}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {step === "done" && (
            <section className="flex flex-col items-center gap-4 text-center">
              <UserAvatar
                name={previewName}
                avatar={validAvatarDataUrl(avatar) ? avatar : null}
                size={64}
              />
              <div>
                <h3 className="text-xl font-semibold tracking-[-0.02em] text-primary">
                  Hi，{previewName}
                </h3>
                <p className="mt-1 text-sm text-secondary">准备就绪，随时可以开始。</p>
              </div>

              <ul className="w-full max-w-md divide-y divide-subtle rounded-lg border border-subtle bg-surface px-4 text-left">
                <SummaryRow label="应用模式" value={APP_MODE_LABEL[mode]} />
                <SummaryRow label="模型服务" value={modelSummary} />
                <SummaryRow label="插件市场" value={pluginSummary} />
                <SummaryRow label="外观主题" value={THEME_LABEL[theme.theme]} />
              </ul>

              <p className="text-xs leading-relaxed text-tertiary">
                小提示：左上角可随时切换 Aura Code / Aura Work；昵称、头像、模型与插件都能在「设置」里修改。
              </p>
            </section>
          )}
        </div>

        {/* 底部操作区 */}
        <footer className="flex items-center gap-2 border-t border-subtle px-6 py-3">
          {!isLast && (
            <Button
              variant="ghost"
              size="sm"
              disabled={exiting}
              onClick={() => void finish()}
            >
              跳过
            </Button>
          )}
          <span className="flex-1" />
          {stepIdx > 0 && (
            <Button variant="secondary" size="sm" disabled={exiting} onClick={goBack}>
              <ArrowLeft size={13} aria-hidden className="mr-1" />
              上一步
            </Button>
          )}
          {isLast ? (
            <Button
              variant="primary"
              size="sm"
              disabled={exiting}
              onClick={() => void finish()}
            >
              {exiting ? "正在保存…" : "进入 Aura"}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              disabled={exiting || !canNext}
              onClick={goNext}
            >
              {nextLabel}
              {!nextLabel.startsWith("安装") && !nextLabel.startsWith("正在") && (
                <ArrowRight size={13} aria-hidden className="ml-1" />
              )}
            </Button>
          )}
        </footer>
      </div>
    </div>
  );
}

function StepHeading({ title, desc }: { title: string; desc: string }) {
  return (
    <div>
      <h3 className="text-base font-semibold text-primary">{title}</h3>
      <p className="mt-1 text-sm leading-relaxed text-secondary">{desc}</p>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-secondary">{label}</span>
      {children}
    </label>
  );
}

function ChoiceChip({
  active,
  icon: Icon,
  label,
  onClick,
}: {
  active: boolean;
  icon?: LucideIcon;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm transition-colors ${
        active
          ? "border-brand bg-brand/5 text-primary"
          : "border-subtle bg-surface text-secondary hover:border-default"
      }`}
    >
      {Icon && <Icon size={14} aria-hidden />}
      {label}
    </button>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <li className="flex items-center justify-between gap-3 py-2.5 text-sm">
      <span className="shrink-0 text-secondary">{label}</span>
      <span className="min-w-0 truncate text-right text-primary">{value}</span>
    </li>
  );
}

function WelcomeStep({
  mode,
  onMode,
  nickname,
  onNickname,
  avatar,
  avatarBusy,
  avatarError,
  onPickAvatar,
  onClearAvatar,
}: {
  mode: AppMode;
  onMode: (next: AppMode) => void;
  nickname: string;
  onNickname: (v: string) => void;
  avatar: string | null;
  avatarBusy: boolean;
  avatarError: string | null;
  onPickAvatar: (file: File | undefined) => void;
  onClearAvatar: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const previewName = normalizeNickname(nickname);
  return (
    <section className="flex flex-col gap-5">
      <div className="flex flex-col items-center text-center">
        <img
          src="/logo.png"
          alt="Aura"
          draggable={false}
          className="h-10 w-10 select-none"
        />
        <h3 className="mt-3 text-xl font-bold tracking-[-0.02em] text-primary">
          欢迎使用 Aura
        </h3>
        <p className="mt-1 text-sm text-secondary">
          先花一分钟完成初始设置，之后都能在「设置」里修改。
        </p>
      </div>

      {/* 初始模式偏好 */}
      <div>
        <p className="text-xs font-medium text-secondary">初始模式偏好</p>
        <div
          className="mt-2 grid gap-2 sm:grid-cols-2"
          role="group"
          aria-label="初始模式偏好"
        >
          {(["code", "work"] as const).map((m) => {
            const Icon = MODE_ICONS[m];
            const active = mode === m;
            return (
              <button
                key={m}
                type="button"
                aria-pressed={active}
                onClick={() => onMode(m)}
                className={`flex items-start gap-3 rounded-lg border px-3.5 py-3 text-left transition-colors ${
                  active
                    ? "border-brand bg-brand/5"
                    : "border-subtle bg-surface hover:border-default"
                }`}
              >
                <span
                  className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${
                    active ? "bg-brand/15 text-brand" : "bg-subtle text-secondary"
                  }`}
                >
                  <Icon size={15} aria-hidden />
                </span>
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5 text-sm font-medium text-primary">
                    {APP_MODE_LABEL[m]}
                    <span className="text-[11px] font-normal text-tertiary">
                      {m === "code" ? "我是开发者" : "我是办公用户"}
                    </span>
                  </span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-secondary">
                    {APP_MODE_DESC[m]}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 昵称 + 头像 */}
      <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
        <div>
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-secondary">昵称</span>
            <Input
              aria-label="昵称"
              value={nickname}
              maxLength={NICKNAME_MAX}
              placeholder={DEFAULT_NICKNAME}
              onChange={(e) => onNickname(e.target.value)}
            />
          </label>
          <p className="mt-1 text-[11px] leading-relaxed text-tertiary">
            仅保存在本机、只用于界面问候；不会进入对话请求或会话标题。
          </p>
        </div>

        <div className="flex items-center gap-3 sm:flex-col sm:items-center">
          <UserAvatar
            name={previewName}
            avatar={validAvatarDataUrl(avatar) ? avatar : null}
            size={56}
          />
          <div className="flex flex-col items-start gap-1">
            <input
              ref={fileRef}
              type="file"
              accept={AVATAR_ACCEPT}
              className="hidden"
              aria-label="上传头像文件"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                onPickAvatar(f);
              }}
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={avatarBusy}
              onClick={() => fileRef.current?.click()}
            >
              <Upload size={12} aria-hidden className="mr-1" />
              {avatarBusy ? "处理中…" : "上传头像"}
            </Button>
            {avatar && (
              <button
                type="button"
                onClick={onClearAvatar}
                className="text-[11px] text-secondary hover:underline"
              >
                恢复默认头像
              </button>
            )}
          </div>
        </div>
      </div>
      {avatarError && (
        <p role="alert" className="break-words text-xs text-danger">
          {avatarError}
        </p>
      )}
      <p className="-mt-2 text-[11px] leading-relaxed text-tertiary">
        支持 PNG / JPG / WebP，源图不超过{" "}
        {Math.round(AVATAR_MAX_SOURCE_BYTES / 1024 / 1024)}MB，自动裁剪压缩为 128×128
        本地保存。
      </p>
    </section>
  );
}
