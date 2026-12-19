/**
 * 设置 · 关于（v0.9.0 Argus 式信息结构）。
 *
 * 顶部主信息卡 → 官网 / GitHub 双列链接卡 → 项目与支持列表 → 应用退出区。
 * 更新检查主职责已迁到独立的「更新」分区，这里只保留快捷入口。
 */
import { useEffect, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getVersion } from "@tauri-apps/api/app";
import {
  ArrowDownToLine,
  Bug,
  ExternalLink,
  FileCode2,
  FileText,
  FolderOpen,
  Globe,
  Power,
  ScrollText,
} from "lucide-react";
import { quitApp } from "../lib/api";
import { notify } from "../lib/notices";
import Badge from "../components/ui/Badge";
import Button from "../components/ui/Button";
import SettingsCard from "../components/ui/SettingsCard";

const REPO_URL = "https://github.com/aura-xyz/aura";
const SITE_URL = "https://aura-xyz.github.io/";
const ISSUES_URL = `${REPO_URL}/issues`;
const RELEASES_URL = `${REPO_URL}/releases`;
const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;

/** 项目与支持列表的一行：24px 图标槽 + 标题/说明 + 右侧值/外链。 */
function SupportRow({
  icon,
  title,
  desc,
  value,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  desc: string;
  value?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-150 hover:bg-subtle/60"
    >
      <span className="flex h-6 w-6 shrink-0 items-center justify-center text-secondary">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-primary">{title}</span>
        <span className="mt-0.5 block truncate text-xs text-secondary">
          {desc}
        </span>
      </span>
      {value && (
        <span className="hidden shrink-0 font-mono text-xs text-secondary sm:block">
          {value}
        </span>
      )}
      <ExternalLink size={13} className="shrink-0 text-tertiary" aria-hidden />
    </button>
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

export default function AboutSection({
  onOpenUpdate,
}: {
  /** 跳到设置内的「更新」分区 */
  onOpenUpdate?: () => void;
} = {}) {
  const [version, setVersion] = useState("");

  useEffect(() => {
    getVersion()
      .then(setVersion)
      .catch(() => setVersion("未知"));
  }, []);

  const channel = /-rc\./i.test(version) ? "预发布" : "稳定版";

  return (
    <div className="flex flex-col gap-5">
      {/* 1. 顶部主信息卡 */}
      <section className="rounded-lg border border-subtle bg-elevated p-5 shadow-xs">
        <div className="flex flex-wrap items-start gap-4">
          <img
            src="/logo.png"
            alt="Aura"
            className="h-14 w-14 shrink-0 select-none"
            draggable={false}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-bold tracking-[-0.02em] text-primary">
                Aura
              </h2>
              <Badge variant="neutral" mono>
                v{version || "—"} · {channel}
              </Badge>
            </div>
            <p className="mt-1.5 text-sm text-secondary">
              本地优先的桌面 AI Agent，会话与密钥仅存本机。
            </p>
            <p className="mt-1 font-mono text-xs text-tertiary">
              Apache-2.0 · © 2026 Aura contributors
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {onOpenUpdate && (
              <Button variant="secondary" size="sm" onClick={onOpenUpdate}>
                查看更新
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openUrl(SITE_URL)}
            >
              <Globe size={14} />
              官网
            </Button>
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
            <span className="min-w-0">
              <span className="block text-base font-semibold text-primary">
                官方网站
              </span>
              <span className="mt-0.5 block truncate font-mono text-xs text-secondary">
                aura-xyz.github.io
              </span>
            </span>
            <ExternalLink
              size={14}
              className="mt-0.5 shrink-0 text-tertiary transition-colors group-hover:text-primary-500"
              aria-hidden
            />
          </button>
          <div className="mt-3 flex items-center gap-3 border-t border-subtle pt-2.5 text-xs text-secondary">
            <button
              type="button"
              onClick={() => openUrl(SITE_URL)}
              className="transition-colors hover:text-primary"
            >
              使用指南
            </button>
            <span aria-hidden className="text-tertiary">
              ·
            </span>
            <button
              type="button"
              onClick={() => openUrl(RELEASES_URL)}
              className="transition-colors hover:text-primary"
            >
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
                <span className="block text-base font-semibold text-primary">
                  GitHub 仓库
                </span>
                <span className="mt-0.5 block truncate font-mono text-xs text-secondary">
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
          <div className="mt-3 flex flex-wrap items-center gap-2.5 border-t border-subtle pt-2.5 text-xs text-secondary">
            <button
              type="button"
              onClick={() => openUrl(ISSUES_URL)}
              className="transition-colors hover:text-primary"
            >
              问题反馈
            </button>
            <span aria-hidden className="text-tertiary">
              ·
            </span>
            <button
              type="button"
              onClick={() => openUrl(`${REPO_URL}/discussions`)}
              className="transition-colors hover:text-primary"
            >
              讨论区
            </button>
            <span aria-hidden className="text-tertiary">
              ·
            </span>
            <button
              type="button"
              onClick={() => openUrl(RELEASES_URL)}
              className="transition-colors hover:text-primary"
            >
              发行版
            </button>
          </div>
        </div>
      </div>

      {/* 3. 项目与支持列表 */}
      <section className="overflow-hidden rounded-lg border border-subtle bg-elevated shadow-xs">
        <div className="border-b border-subtle px-4 py-3">
          <h3 className="text-base font-semibold text-primary">项目与支持</h3>
        </div>
        <div className="divide-y divide-subtle">
          <SupportRow
            icon={<Globe size={16} />}
            title="官方网站"
            desc="访问产品主页、使用指南与更新日志"
            value="aura-xyz.github.io"
            onClick={() => openUrl(SITE_URL)}
          />
          <SupportRow
            icon={<Bug size={16} />}
            title="问题反馈"
            desc="在 GitHub Issues 报告问题或提出建议"
            value="GitHub Issues"
            onClick={() => openUrl(ISSUES_URL)}
          />
          <SupportRow
            icon={<FileCode2 size={16} />}
            title="源代码仓库"
            desc="查看源码、提交 PR 与参与社区讨论"
            value="github.com/aura-xyz/aura"
            onClick={() => openUrl(REPO_URL)}
          />
          <SupportRow
            icon={<ArrowDownToLine size={16} />}
            title="历史版本下载"
            desc="获取过往版本的安装包与发行说明"
            value="Releases"
            onClick={() => openUrl(RELEASES_URL)}
          />
          <SupportRow
            icon={<FileText size={16} />}
            title="开源许可证"
            desc="Aura 以 Apache License 2.0 开源发布"
            value="Apache-2.0"
            onClick={() => openUrl(LICENSE_URL)}
          />
          <SupportRow
            icon={<ScrollText size={16} />}
            title="第三方组件声明"
            desc="前端与 Rust 依赖的开源许可与致谢"
            value="查看"
            onClick={() => openUrl(REPO_URL)}
          />
          <SupportRow
            icon={<FolderOpen size={16} />}
            title="日志与数据目录"
            desc="打开本机日志与会话数据所在目录"
            value="打开目录"
            onClick={() => void openDataDir()}
          />
        </div>
      </section>

      {/* 4. 应用区 */}
      <SettingsCard title="应用">
        <p className="text-sm leading-relaxed text-secondary">
          关闭窗口只是最小化到系统托盘，Aura 会在后台继续运行（长任务跑完仍能收到系统通知）。
          要完全退出请用下面的按钮，或在托盘图标上右键选择「退出 Aura」。
        </p>
        <div className="mt-4 flex justify-end">
          <Button variant="danger" size="md" onClick={() => void quitApp()}>
            <Power size={14} />
            退出 Aura
          </Button>
        </div>
      </SettingsCard>
    </div>
  );
}
