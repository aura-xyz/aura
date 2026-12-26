import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Minus, Search, Square, X } from "lucide-react";
import { useEffect, useState } from "react";
import { APP_VERSION } from "../lib/version";
import { resolveDesktop, type Desktop } from "../lib/platform";
import Badge from "./ui/Badge";

const appWindow = getCurrentWindow();

// 平台判定已抽到 lib/platform.ts（根样式也要按平台分支）。
// 这里 re-export，保持既有测试与调用方的导入路径不变。
export { resolveDesktop, resetDesktopCache } from "../lib/platform";

export default function TitleBar({ onSearch }: { onSearch?: () => void }) {
  // 首帧直接用构建期常量（同源自 package.json），避免先闪一个空的 "v"。
  const [version, setVersion] = useState(APP_VERSION);
  const [desktop] = useState<Desktop>(resolveDesktop);

  useEffect(() => {
    getVersion()
      .then((v) => setVersion(v))
      // 运行时版本读不出来就明说 "dev"，不要再兜底一个可能早已过期的版本号。
      .catch(() => setVersion("dev"));
  }, []);

  const isRc = /-rc\./i.test(version);
  const darwin = desktop === "darwin";
  // Linux 的窗口按钮由桌面环境统一管理风格，用淡色悬停而不是整块红。
  const linux = desktop === "linux";
  const height = darwin ? "h-10" : "h-9";
  // 右侧不留内边距：无边框窗口的关闭按钮必须贴到窗口边缘。
  // 原先的 pr-2 让红色按钮右边空出 8px（实测反馈），看着像被滚动条顶开。

  return (
    <header
      data-tauri-drag-region
      data-platform={desktop}
      className={`relative flex shrink-0 select-none items-center justify-between ${height} pl-4`}
      style={{
        backgroundColor: "var(--chrome-bg)",
        color: "var(--dsw-alias-label-primary)",
      }}
    >
      <div data-tauri-drag-region className="flex items-baseline gap-2">
        <span className="text-sm font-semibold tracking-[-0.02em]">
          Aura
        </span>
        <span
          className="max-w-[12rem] truncate font-mono text-xs text-secondary"
          title={`Aura · ${version === "dev" ? "dev" : `v${version}`}`}
        >
          {version === "dev" ? "dev" : `v${version}`}
        </span>
        {/* rc 期标出来：预发布通道的用户该知道自己在哪条通道上 */}
        {isRc && (
          <Badge variant="brand" mono>
            RC
          </Badge>
        )}
      </div>

      {/* 中部搜索位：把 Ctrl+K 这个隐藏快捷键变成看得见的入口。
          窄窗口下藏起来，否则会和右侧窗口按钮挤在一起。 */}
      {onSearch && (
        <button
          type="button"
          onClick={onSearch}
          data-spotlight="command-palette"
          title="搜索会话 · Ctrl + K"
          className="absolute left-1/2 hidden -translate-x-1/2 items-center gap-2 rounded-full border border-line bg-surface px-3 py-1 text-sm text-secondary transition-colors hover:border-brand hover:text-primary md:flex"
        >
          <Search size={12} aria-hidden />
          <span>搜索会话、技能与命令</span>
          <kbd className="rounded border border-line px-1 text-xs leading-[14px]">
            Ctrl K
          </kbd>
        </button>
      )}

      <div className="flex h-full gap-0.5">
        <button
          type="button"
          onClick={() => appWindow.minimize()}
          aria-label="最小化"
          className="flex h-full w-10 items-center justify-center text-secondary transition-colors hover:bg-bubble hover:text-primary"
        >
          <Minus size={13} />
        </button>
        <button
          type="button"
          onClick={() => appWindow.toggleMaximize()}
          aria-label="最大化"
          className="flex h-full w-10 items-center justify-center text-secondary transition-colors hover:bg-bubble hover:text-primary"
        >
          <Square size={11} />
        </button>
        <button
          type="button"
          onClick={() => appWindow.close()}
          aria-label="关闭"
          className={`flex h-full w-10 items-center justify-center text-secondary transition-colors ${
            linux
              ? "hover:bg-danger/15 hover:text-danger"
              : "hover:bg-danger hover:text-white dark:hover:text-surface"
          }`}
        >
          <X size={13} />
        </button>
      </div>
    </header>
  );
}
