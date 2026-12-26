/**
 * 首次运行向导（v0.10.0，占位版）。
 *
 * 本轮只把「插件」一步做成真实可操作项，其余步骤标明后续版本——
 * 不假装有完整向导，也不阻塞后续把模型服务/工作区接进来。
 * 勾选「启用插件市场」后结束向导时下载并安装官方插件；不勾选也可在
 * 设置 → 插件 里随时补装。
 */
import { useState } from "react";
import { Check, Puzzle, Sparkles } from "lucide-react";
import Modal from "./ui/Modal";
import Button from "./ui/Button";
import Switch from "./Switch";
import {
  MARKET_PLUGIN_ID,
  errorText,
  installPlugin,
  listPlugins,
  setPluginEnabled,
} from "../lib/plugins";
import { refreshPlugins } from "../lib/pluginRegistry";
import { saveOnboarding } from "../lib/onboarding";

interface Props {
  onClose: () => void;
}

/** 后续版本才会做的向导步骤，只列名占位。 */
const LATER_STEPS = ["模型服务", "工作区与编码工具", "外观与主题"];

export default function OnboardingWizard({ onClose }: Props) {
  const [enablePlugins, setEnablePlugins] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function finish(enable: boolean) {
    saveOnboarding({ version: 1, done: true, enablePlugins: enable });
    setBusy(true);
    setError(null);
    try {
      if (enable) {
        const list = await listPlugins();
        const existing = list.installed.find((p) => p.id === MARKET_PLUGIN_ID);
        if (existing) {
          if (!existing.enabled) await setPluginEnabled(MARKET_PLUGIN_ID, true);
        } else {
          await installPlugin(MARKET_PLUGIN_ID, false, false);
        }
        await refreshPlugins();
      }
      onClose();
    } catch (e) {
      setError(`安装插件市场失败：${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="欢迎使用 Aura"
      onClose={() => void finish(false)}
      closeDisabled={busy}
      overlayTestId="onboarding-wizard"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={() => void finish(false)}>
            跳过
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void finish(enablePlugins)}
          >
            {busy ? "正在准备…" : "完成并开始"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-sm leading-relaxed text-secondary">
          这是首次运行的快速设置。本轮只提供插件一步，其余设置可稍后随时在
          「设置」里调整。
        </p>

        <div className="rounded-lg border border-subtle bg-surface p-4">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-brand/10 text-brand">
              <Puzzle size={15} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-primary">
                启用插件市场
              </div>
              <p className="mt-1 text-xs leading-relaxed text-secondary">
                安装官方「插件市场」插件后，可浏览、安装与更新插件。不启用也
                不影响使用，之后可以在「设置 → 插件」里补装。
              </p>
              <div className="mt-3 flex items-center gap-2">
                <Switch
                  checked={enablePlugins}
                  disabled={busy}
                  label="启用插件市场"
                  onChange={() => setEnablePlugins((v) => !v)}
                />
                <span className="text-xs text-secondary">
                  {enablePlugins ? "将下载并安装官方插件" : "暂不安装"}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div className="rounded-lg border border-subtle bg-surface p-4">
          <div className="flex items-center gap-2 text-sm font-medium text-primary">
            <Sparkles size={14} aria-hidden className="text-secondary" />
            后续版本提供
          </div>
          <ul className="mt-2 flex flex-col gap-1.5">
            {LATER_STEPS.map((s) => (
              <li key={s} className="flex items-center gap-2 text-xs text-secondary">
                <Check size={12} aria-hidden className="text-subtle" />
                {s}
                <span className="rounded-sm border border-subtle px-1 text-[10px] text-tertiary">
                  占位
                </span>
              </li>
            ))}
          </ul>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-xs text-danger"
          >
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
