/**
 * 设置 · 关于（v0.9.0 Argus 式信息结构）。
 *
 * 顶部主信息卡 → 官网 / GitHub 双列链接卡 → 项目与支持列表 → 应用退出区。
 * 更新检查主职责已迁到独立的「更新」分区，这里只保留快捷入口。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getVersion } from "@tauri-apps/api/app";
import {
  Activity,
  ArrowDownToLine,
  BookOpen,
  Bug,
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  FolderOpen,
  Globe,
  MessagesSquare,
  Power,
  ScrollText,
} from "lucide-react";
import { quitApp } from "../lib/api";
import { notify } from "../lib/notices";
import Button from "../components/ui/Button";
import ThirdPartyNoticesDialog from "../components/ThirdPartyNoticesDialog";
import UserAvatar from "../components/UserAvatar";
import { useProfile } from "../lib/profile";
import {
  DEVELOPER_UNLOCK_CLICKS,
  toggleDeveloperMode,
  useDeveloperMode,
} from "../lib/developerMode";

const REPO_URL = "https://github.com/aura-xyz/aura";
const SITE_URL = "https://aura-xyz.github.io/";
const ISSUES_URL = `${REPO_URL}/issues`;
const RELEASES_URL = `${REPO_URL}/releases`;
const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;

/** 右侧浅底小按钮（28px 高、6px 圆角、白底浅描边、hover 主色）。 */
const ACTION_BTN =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-sm border border-default bg-elevated px-2.5 text-xs text-secondary transition-colors duration-150 hover:border-primary-500/40 hover:text-primary-500";

/** 项目与支持列表的一行：独立白底圆角卡片 + 固定图标槽 + 右侧小按钮。 */
function SupportRow({
  icon,
  title,
  desc,
  value,
  actionLabel,
  actionIcon,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  desc: string;
  value?: string;
  actionLabel: string;
  actionIcon?: ReactNode;
  onClick: () => void;
}) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-subtle bg-elevated px-3.5 py-3 shadow-xs transition-colors duration-150 hover:border-default">
      <span
        className="flex h-6 w-6 shrink-0 items-center justify-center text-secondary"
        aria-hidden
      >
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-base font-medium leading-5 text-primary">
          {title}
        </div>
        <p className="mt-0.5 text-xs leading-[1.5] text-tertiary">{desc}</p>
      </div>
      {value && (
        <span className="hidden shrink-0 font-mono text-xs font-normal text-secondary sm:inline">
          {value}
        </span>
      )}
      <button type="button" onClick={onClick} className={ACTION_BTN}>
        {actionIcon}
        {actionLabel}
      </button>
    </div>
  );
}

/** 打开本机日志与会话数据库所在目录（app data dir）。 */
async function openDataDir() {
  try {
    const [{ appDataDir }, { openPath }] = await Promise.all([
      import("@tauri-apps/api/path"),
      import("@tauri-apps/plugin-opener"),
    ]);
    const dir = await appDataDir();
    await openPath(dir);
  } catch (e) {
    notify("error", `打开目录失败：${String(e)}`);
  }
}

/** 复制版本与运行环境信息，方便问题反馈时附上。 */
async function copyDiagnostics(version: string) {
  const text = [
    `Aura ${version || "未知版本"}`,
    `运行环境：${navigator.userAgent}`,
    `日志与数据目录：请在「设置 → 关于 → 日志与数据目录」中打开`,
  ].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    notify("ok", "已复制诊断信息");
  } catch (e) {
    notify("error", `复制失败：${String(e)}`);
  }
}

export default function AboutSection({
  onOpenUpdate,
}: {
  /** 跳到设置内的「更新」分区 */
  onOpenUpdate?: () => void;
} = {}) {
  const [version, setVersion] = useState("");
  const [noticesOpen, setNoticesOpen] = useState(false);
  const profile = useProfile();
  const developerMode = useDeveloperMode();
  const versionClicks = useRef(0);
  const clickResetTimer = useRef<number | null>(null);

  useEffect(() => {
    getVersion()
      .then(setVersion)
      .catch(() => setVersion("未知"));
  }, []);

  useEffect(
    () => () => {
      if (clickResetTimer.current !== null) {
        window.clearTimeout(clickResetTimer.current);
      }
    },
    [],
  );

  /** 版本号连续点击 7 次切换开发者模式（中间停顿超时则重新计数）。 */
  function onVersionClick() {
    versionClicks.current += 1;
    if (clickResetTimer.current !== null) {
      window.clearTimeout(clickResetTimer.current);
    }
    if (versionClicks.current >= DEVELOPER_UNLOCK_CLICKS) {
      versionClicks.current = 0;
      const on = toggleDeveloperMode();
      notify("ok", on ? "开发者模式已开启" : "开发者模式已关闭");
      return;
    }
    clickResetTimer.current = window.setTimeout(() => {
      versionClicks.current = 0;
      clickResetTimer.current = null;
    }, 1500);
  }

  const channel = /-rc\./i.test(version) ? "预发布" : "稳定版";

  return (
    <div className="flex flex-col gap-5">
      {/* 1. 顶部主信息卡 */}
      <section className="rounded-lg border border-subtle bg-elevated p-4 shadow-xs">
        <div className="flex flex-wrap items-center gap-4">
          <img
            src="/logo.png"
            alt="Aura"
            className="h-12 w-12 shrink-0 select-none"
            draggable={false}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-bold leading-6 tracking-[-0.02em] text-primary">
                Aura
              </h2>
              <button
                type="button"
                onClick={onVersionClick}
                data-developer-mode={developerMode ? "on" : "off"}
                title="连续点击 7 次可切换开发者模式"
                aria-label={`版本 v${version || "—"} · ${channel}（连续点击 ${DEVELOPER_UNLOCK_CLICKS} 次切换开发者模式）`}
                className="inline-flex items-center rounded-full border border-transparent bg-subtle px-2 py-0.5 font-mono text-xs font-normal leading-none text-secondary transition-colors hover:border-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/30"
              >
                v{version || "—"} · {channel}
              </button>
              {developerMode && (
                <span
                  className="inline-flex items-center rounded-full border border-warning-border bg-warning-bg px-2 py-0.5 text-xs leading-none text-warning"
                  data-testid="developer-mode-badge"
                >
                  开发者模式
                </span>
              )}
            </div>
            <p className="mt-1.5 text-sm leading-[1.5] text-secondary">
              本地优先的桌面 AI Agent，会话与密钥仅存本机。
            </p>
            <p className="mt-1 font-mono text-xs font-normal leading-4 text-tertiary">
              Apache-2.0 · © 2026 Aura contributors
            </p>
            <p className="mt-1.5 flex items-center gap-1.5 text-xs text-secondary">
              <UserAvatar name={profile.nickname} avatar={profile.avatar} size={16} />
              <span className="truncate">{profile.nickname}</span>
              <span className="text-tertiary">· 仅保存在本机</span>
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2 self-center">
            {onOpenUpdate && (
              <Button variant="secondary" size="sm" onClick={onOpenUpdate}>
                查看更新
              </Button>
            )}
            <button
              type="button"
              onClick={() => openUrl(SITE_URL)}
              className="inline-flex h-7 items-center gap-1.5 rounded-sm border border-default bg-elevated px-2.5 text-xs text-secondary transition-colors duration-150 hover:border-primary-500/40 hover:text-primary-500"
            >
              官网
              <ExternalLink size={13} aria-hidden />
            </button>
          </div>
        </div>
      </section>

      {/* 2. 双列链接卡：官网 / GitHub 仓库 */}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-lg border border-subtle bg-elevated p-4 shadow-xs transition-colors duration-150 hover:border-default">
          <button
            type="button"
            onClick={() => openUrl(SITE_URL)}
            className="group flex w-full items-start justify-between gap-3 text-left"
          >
            <span className="flex min-w-0 items-start gap-2.5">
              <Globe
                size={18}
                className="mt-0.5 shrink-0 text-secondary"
                aria-hidden
              />
              <span className="min-w-0">
                <span className="block text-base font-medium text-primary">
                  官方网站
                </span>
                <span className="mt-0.5 block truncate font-mono text-xs font-normal text-secondary">
                  aura-xyz.github.io
                </span>
              </span>
            </span>
            <ExternalLink
              size={14}
              className="mt-0.5 shrink-0 text-tertiary transition-colors group-hover:text-primary-500"
              aria-hidden
            />
          </button>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-subtle pt-2.5">
            <button
              type="button"
              onClick={() => openUrl(SITE_URL)}
              className="inline-flex items-center gap-1.5 text-xs text-secondary transition-colors hover:text-primary"
            >
              <BookOpen size={14} className="text-tertiary" aria-hidden />
              使用指南
            </button>
            <button
              type="button"
              onClick={() => openUrl(RELEASES_URL)}
              className="inline-flex items-center gap-1.5 text-xs text-secondary transition-colors hover:text-primary"
            >
              <ScrollText size={14} className="text-tertiary" aria-hidden />
              更新日志
            </button>
          </div>
        </div>

        <div className="rounded-lg border border-subtle bg-elevated p-4 shadow-xs transition-colors duration-150 hover:border-default">
          <button
            type="button"
            onClick={() => openUrl(REPO_URL)}
            className="group flex w-full items-start justify-between gap-3 text-left"
          >
            <span className="flex min-w-0 items-start gap-2.5">
              <FileCode2
                size={18}
                className="mt-0.5 shrink-0 text-secondary"
                aria-hidden
              />
              <span className="min-w-0">
                <span className="block text-base font-medium text-primary">
                  GitHub 仓库
                </span>
                <span className="mt-0.5 block truncate font-mono text-xs font-normal text-secondary">
                  github.com/aura-xyz/aura
                </span>
              </span>
            </span>
            <ExternalLink
              size={14}
              className="mt-0.5 shrink-0 text-tertiary transition-colors group-hover:text-primary-500"
              aria-hidden
            />
          </button>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-subtle pt-2.5">
            <button
              type="button"
              onClick={() => openUrl(ISSUES_URL)}
              className="inline-flex items-center gap-1.5 text-xs text-secondary transition-colors hover:text-primary"
            >
              <Bug size={14} className="text-tertiary" aria-hidden />
              问题反馈
            </button>
            <button
              type="button"
              onClick={() => openUrl(`${REPO_URL}/discussions`)}
              className="inline-flex items-center gap-1.5 text-xs text-secondary transition-colors hover:text-primary"
            >
              <MessagesSquare size={14} className="text-tertiary" aria-hidden />
              讨论区
            </button>
            <button
              type="button"
              onClick={() => openUrl(RELEASES_URL)}
              className="inline-flex items-center gap-1.5 text-xs text-secondary transition-colors hover:text-primary"
            >
              <ArrowDownToLine
                size={14}
                className="text-tertiary"
                aria-hidden
              />
              发行版
            </button>
          </div>
        </div>
      </div>

      {/* 3. 项目与支持列表（已删除与上方双卡重复的官网/反馈/仓库入口） */}
      <section>
        <h3 className="mb-2.5 text-sm font-semibold text-secondary">
          项目与支持
        </h3>
        <div className="space-y-2">
          <SupportRow
            icon={<ArrowDownToLine size={16} />}
            title="历史版本下载"
            desc="获取过往版本的安装包与发行说明"
            value="Releases"
            actionLabel="查看"
            actionIcon={<ExternalLink size={13} aria-hidden />}
            onClick={() => openUrl(RELEASES_URL)}
          />
          <SupportRow
            icon={<FileText size={16} />}
            title="开源许可证"
            desc="Aura 以 Apache License 2.0 开源发布"
            value="Apache-2.0"
            actionLabel="查看"
            actionIcon={<ExternalLink size={13} aria-hidden />}
            onClick={() => openUrl(LICENSE_URL)}
          />
          <SupportRow
            icon={<ScrollText size={16} />}
            title="第三方组件声明"
            desc="前端与 Rust 依赖的开源许可与致谢"
            actionLabel="查看"
            onClick={() => setNoticesOpen(true)}
          />
          <SupportRow
            icon={<FolderOpen size={16} />}
            title="日志与数据目录"
            desc="打开本机日志与会话数据所在目录"
            actionLabel="打开目录"
            actionIcon={<FolderOpen size={13} aria-hidden />}
            onClick={() => void openDataDir()}
          />
          <SupportRow
            icon={<Activity size={16} />}
            title="诊断信息"
            desc="复制版本与运行环境信息，便于反馈问题时附上"
            actionLabel="复制诊断信息"
            actionIcon={<Copy size={13} aria-hidden />}
            onClick={() => void copyDiagnostics(version)}
          />
        </div>
      </section>

      {/* 4. 应用区 */}
      <section className="rounded-lg border border-subtle bg-elevated p-4 shadow-xs">
        <h3 className="text-sm font-semibold text-secondary">应用</h3>
        <p className="mt-2 text-sm leading-[1.5] text-secondary">
          关闭窗口只是最小化到系统托盘，Aura
          会在后台继续运行（长任务跑完仍能收到系统通知）。要完全退出请用下面的按钮，或在托盘图标上右键选择「退出
          Aura」。
        </p>
        <div className="mt-4 flex justify-end">
          <Button
            variant="danger"
            size="md"
            onClick={() => void quitApp()}
            className="border-danger-border/80 bg-danger-bg/80 text-danger/85 hover:bg-danger-bg"
          >
            <Power size={14} />
            退出 Aura
          </Button>
        </div>
      </section>

      {noticesOpen && (
        <ThirdPartyNoticesDialog onClose={() => setNoticesOpen(false)} />
      )}
    </div>
  );
}
