/**
 * 设置 · 更新（v0.9.0 从「关于」拆出的独立分区）。
 *
 * 当前版本卡 + 检查更新主流程 + 更新设置/镜像说明 + 更新日志入口。
 * 所有版本号、时间、来源地址用等宽字体；检查/下载逻辑保持不变。
 */
import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getVersion } from "@tauri-apps/api/app";
import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  ExternalLink,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import {
  checkForUpdate,
  describeInstallError,
  downloadAndInstall,
  restartApp,
  type UpdateCheckResult,
} from "../lib/updater";
import Badge from "./ui/Badge";
import Button from "./ui/Button";
import SettingsCard from "./ui/SettingsCard";

const REPO_URL = "https://github.com/aura-xyz/aura";

type CheckState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "checked"; result: UpdateCheckResult }
  | {
      kind: "downloading";
      downloaded: number;
      total: number | null;
      /** 实际使用的下载源 */
      source?: string;
    }
  | { kind: "installed" }
  | { kind: "error"; message: string };

/** 字节数转可读体积。 */
function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function nowStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours(),
  )}:${pad(d.getMinutes())}`;
}

/**
 * 更新失败的兜底出口：浏览器打开最新发布页。
 *
 * 内置更新要经 GitHub 的发布资产域名（release-assets.githubusercontent.com），
 * 该域名在国内常被阻断且多数加速工具未覆盖——此时应用内检查/下载必然失败，
 * 而用户浏览器往往能正常访问。给一条可见的出路，好过只留一句报错。
 */
function BrowserFallback({ className = "" }: { className?: string }) {
  return (
    <button
      type="button"
      onClick={() => openUrl(`${REPO_URL}/releases/latest`)}
      className={`flex items-center gap-1 self-start text-xs text-primary-500 transition-opacity hover:underline ${className}`}
    >
      <ExternalLink size={12} className="shrink-0" />
      在浏览器中打开下载页
    </button>
  );
}

export default function UpdateSection() {
  const [version, setVersion] = useState("");
  const [lastChecked, setLastChecked] = useState("");
  const [state, setState] = useState<CheckState>({ kind: "idle" });

  useEffect(() => {
    getVersion()
      .then(setVersion)
      .catch(() => setVersion("未知"));
  }, []);

  async function handleCheck() {
    if (!version) return;
    setState({ kind: "checking" });
    const result = await checkForUpdate();
    setLastChecked(nowStamp());
    // 三种成功结局 + 两种失败结局，UI 分别提示，见 lib/updater.ts
    setState({ kind: "checked", result });
  }

  /**
   * 安装。后端会复用检查阶段存下的那个 `Update`——前端不持句柄，
   * 也就不会出现「句柄过期 / 重新检查多一次网络往返」这类失败理由。
   */
  async function handleInstall() {
    setState({ kind: "downloading", downloaded: 0, total: null });
    try {
      await downloadAndInstall((downloaded, total, source) => {
        setState({ kind: "downloading", downloaded, total, source });
      });
      setState({ kind: "installed" });
      await restartApp();
    } catch (e) {
      setState({ kind: "error", message: describeInstallError(e) });
    }
  }

  const busy =
    state.kind === "checking" ||
    state.kind === "downloading" ||
    state.kind === "installed";

  const available =
    state.kind === "checked" && state.result.kind === "available"
      ? state.result
      : null;

  const channel = /-rc\./i.test(version) ? "预发布" : "稳定版";

  return (
    <div className="flex flex-col gap-4">
      {/* 1. 当前版本卡 */}
      <SettingsCard>
        <div className="flex flex-wrap items-center gap-3">
          <img
            src="/logo.png"
            alt="Aura"
            className="h-10 w-10 shrink-0 select-none"
            draggable={false}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-base font-semibold text-primary">Aura</span>
              <Badge variant="neutral" mono>
                v{version || "—"} · {channel}
              </Badge>
            </div>
            <p className="mt-1 text-sm text-secondary">
              当前版本与更新通道；更新完成后会自动重启应用。
            </p>
          </div>
          <span
            className="shrink-0 font-mono text-xs text-tertiary"
            title={lastChecked ? `上次检查：${lastChecked}` : undefined}
          >
            上次检查：{lastChecked || "尚未检查"}
          </span>
        </div>
      </SettingsCard>

      {/* 2. 检查更新区 */}
      <SettingsCard title="检查更新">
        <div className="flex flex-col gap-3">
          {state.kind === "checked" && state.result.kind === "up-to-date" && (
            <p className="flex items-center gap-2 text-sm text-secondary">
              <Check size={14} className="text-primary-500" />
              已是最新版本
            </p>
          )}

          {available && (
            <>
              <p className="text-sm text-primary">
                发现新版本 {available.info.version}
                <span className="ml-2 font-mono text-xs text-secondary">
                  当前 {version || "—"}
                </span>
              </p>
              {available.info.notes && (
                <p className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-md border border-subtle bg-subtle/50 p-3 text-sm leading-relaxed text-secondary">
                  {available.info.notes}
                </p>
              )}
              <Button
                variant="primary"
                size="md"
                onClick={() => handleInstall()}
                disabled={busy}
                className="self-start"
              >
                <ArrowDownToLine size={14} />
                下载并安装
              </Button>
            </>
          )}

          {state.kind === "checked" && state.result.kind === "unavailable" && (
            <div className="flex flex-col gap-1">
              <p className="flex items-start gap-2 text-sm text-secondary">
                <TriangleAlert size={14} className="mt-0.5 shrink-0 text-warning" />
                <span>
                  更新服务暂不可用（新版本可能刚发布，清单尚未上传完成），请稍后重试。
                </span>
              </p>
              <BrowserFallback className="ml-6 mt-0.5" />
            </div>
          )}

          {state.kind === "checked" && state.result.kind === "failed" && (
            <div className="flex flex-col gap-1">
              <p className="flex items-start gap-2 break-all text-sm text-secondary">
                <TriangleAlert size={14} className="mt-0.5 shrink-0 text-warning" />
                <span>{state.result.reason}</span>
              </p>
              <BrowserFallback className="ml-6 mt-0.5" />
            </div>
          )}

          {state.kind === "checking" && (
            <p className="text-sm text-secondary">
              检查可能需要 20 秒以上（本地证书验证较慢），请耐心等待。
            </p>
          )}

          {state.kind === "downloading" && (
            <div className="flex flex-col gap-1.5">
              <p className="text-sm text-secondary">
                正在下载更新…
                {state.total
                  ? ` ${fmtSize(state.downloaded)} / ${fmtSize(state.total)}`
                  : ""}
                {state.source ? (
                  <span className="ml-1 font-mono text-xs">{state.source}</span>
                ) : (
                  ""
                )}
              </p>
              <div className="h-1 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary-500 transition-all"
                  style={{
                    width: state.total
                      ? `${Math.min(100, (state.downloaded / state.total) * 100)}%`
                      : "30%",
                  }}
                />
              </div>
              <p className="text-xs text-secondary">下载完成后应用会自动重启</p>
            </div>
          )}

          {state.kind === "installed" && (
            <p className="text-sm text-secondary">更新已安装，正在重启…</p>
          )}

          {state.kind === "error" && (
            <div className="flex flex-col gap-1.5">
              <p className="flex items-start gap-2 text-sm text-danger">
                <TriangleAlert size={14} className="mt-0.5 shrink-0" />
                <span>安装失败：{state.message}</span>
              </p>
              <BrowserFallback className="ml-6" />
            </div>
          )}

          {state.kind === "idle" && (
            <p className="text-sm text-secondary">
              检查是否有新版本。更新会在下载完成后自动重启应用。
            </p>
          )}

          <Button
            variant="primary"
            size="md"
            onClick={handleCheck}
            disabled={busy || !version}
            className="self-start"
          >
            <RefreshCw
              size={14}
              className={state.kind === "checking" ? "animate-spin" : ""}
            />
            {state.kind === "checking" ? "检查中…" : "检查更新"}
          </Button>
        </div>
      </SettingsCard>

      {/* 3. 更新设置：通道 + 镜像说明 */}
      <SettingsCard title="更新设置">
        <div className="flex items-center justify-between gap-3 border-b border-subtle pb-3">
          <div className="min-w-0">
            <p className="text-base font-medium text-primary">更新通道</p>
            <p className="mt-0.5 text-sm text-secondary">
              跟随 GitHub Releases 更新清单，正式版与预发布按版本号区分。
            </p>
          </div>
          <Badge variant="neutral" mono>
            {channel === "稳定版" ? "stable" : "prerelease"}
          </Badge>
        </div>

        <details className="group mt-3">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm font-medium text-primary [&::-webkit-details-marker]:hidden">
            <ChevronDown
              size={14}
              className="shrink-0 text-secondary transition-transform group-open:rotate-180"
              aria-hidden
            />
            内置镜像与加速说明
          </summary>
          <p className="mt-2 pl-5 text-sm leading-relaxed text-secondary">
            官方清单内置 7 家镜像源并发测速，优先走最快节点；镜像全部失败时自动
            直连 GitHub。下载源信息会随进度显示在上方状态里，地址不写死在本地。
          </p>
        </details>

        <div className="mt-4 border-t border-subtle pt-3">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => openUrl(`${REPO_URL}/releases`)}
          >
            <ExternalLink size={14} />
            查看完整更新历史
          </Button>
        </div>
      </SettingsCard>
    </div>
  );
}
