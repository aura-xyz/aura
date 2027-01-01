/**
 * 「在…中打开」拆分按钮（v0.8.0，v0.10.0 扩展）。
 *
 * 左半边直接用记住的应用打开，右半边 chevron 才展开菜单。
 * - Code 模式：文件资源管理器 / 系统默认 + 本机探测到的 IDE / 编辑器；
 * - Work 模式：独立的办公/系统打开方式列表（文件资源管理器 / 系统默认 / Word / Excel / WPS 等）；
 * - 默认方式按 Code / Work 分别记忆，互不串用；
 * - 菜单底部可刷新探测（不关闭菜单），列表为空或打开失败均给出提示。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppWindow, ChevronDown, RefreshCw } from "lucide-react";
import ideaUrl from "@jetbrains/logos/intellij-idea/intellij-idea.svg?url";
import pycharmUrl from "@jetbrains/logos/pycharm/pycharm.svg?url";
import webstormUrl from "@jetbrains/logos/webstorm/webstorm.svg?url";
import riderUrl from "@jetbrains/logos/rider/rider.svg?url";
import clionUrl from "@jetbrains/logos/clion/clion.svg?url";
import golandUrl from "@jetbrains/logos/goland/goland.svg?url";
import phpstormUrl from "@jetbrains/logos/phpstorm/phpstorm.svg?url";
import datagripUrl from "@jetbrains/logos/datagrip/datagrip.svg?url";
import androidStudioUrl from "@jetbrains/logos/android-studio/android-studio.svg?url";
import { listOpenApps, openInApp, type OpenApp } from "../lib/api";
import {
  loadOpenAppChoice,
  normalizeOpenAppMode,
  normalizeOpenApps,
  saveOpenAppChoice,
  type OpenAppMode,
} from "../lib/openApps";
import { useAnchoredPanel } from "../hooks/useAnchoredPanel";

export const APP_ICONS: Record<string, string> = {
  explorer: "/icons/explorer.ico",
  vscode: "/icons/vscode.svg",
  idea: ideaUrl,
  pycharm: pycharmUrl,
  webstorm: webstormUrl,
  rider: riderUrl,
  clion: clionUrl,
  goland: golandUrl,
  phpstorm: phpstormUrl,
  datagrip: datagripUrl,
  androidstudio: androidStudioUrl,
};

/**
 * 应用图标：有映射用映射，没有就退中性图标。
 *
 * 不能再用 `APP_ICONS.explorer` 当兜底——Linux 下编辑器 id（如 code/subl）
 * 没有映射时会显示成 Windows 资源管理器图标，看起来像图标没加载。
 */
function AppGlyph({ id }: { id: string }) {
  const url = APP_ICONS[id];
  if (url) {
    return <img src={url} alt="" className="h-4 w-4 shrink-0" draggable={false} />;
  }
  return <AppWindow size={16} className="shrink-0 text-secondary" aria-hidden />;
}

interface Props {
  sessionId: string;
  /** 当前会话工作区；未选定时按钮禁用 */
  workspace: string;
  /** 应用模式：决定打开方式列表与默认方式记忆的命名空间 */
  appMode?: OpenAppMode;
}

export default function OpenInMenu({ sessionId, workspace, appMode }: Props) {
  const mode = normalizeOpenAppMode(appMode);
  const [apps, setApps] = useState<OpenApp[]>([]);
  const [choice, setChoice] = useState(() => loadOpenAppChoice(mode));
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPanel(anchorRef, panelRef, open, "bottom");

  // 切换 Code/Work：换用对应模式的默认方式并关闭旧菜单，列表随模式重载
  useEffect(() => {
    setChoice(loadOpenAppChoice(mode));
    setOpen(false);
    setError(null);
  }, [mode]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setListError(null);
    Promise.resolve(listOpenApps(mode))
      .then((list) => {
        if (cancelled) return;
        setApps(normalizeOpenApps(list ?? []));
      })
      .catch((e) => {
        if (cancelled) return;
        setApps(normalizeOpenApps([]));
        setListError(typeof e === "string" ? e : "读取应用列表失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, refreshTick]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        !anchorRef.current?.contains(target) &&
        !panelRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  /** 记住的选择失效（应用被卸载/当前模式列表不含它）时回退到列表第一个。 */
  const preferred = useMemo(
    () => apps.find((a) => a.id === choice) ?? apps[0],
    [apps, choice],
  );
  const mainDisabled = !workspace || !preferred;
  const chevronDisabled = !workspace;

  async function openWith(id: string) {
    setOpen(false);
    setError(null);
    try {
      await openInApp(id, sessionId);
    } catch (e) {
      setError(typeof e === "string" ? e : "打开失败，请检查应用是否已安装");
    }
  }

  function choose(app: OpenApp) {
    saveOpenAppChoice(mode, app.id);
    setChoice(app.id);
    void openWith(app.id);
  }

  const refresh = useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  return (
    <div ref={anchorRef} className="relative shrink-0">
      <div className="inline-flex h-7 items-center text-secondary">
        <button
          type="button"
          disabled={mainDisabled}
          onClick={() => preferred && void openWith(preferred.id)}
          aria-label={preferred ? `用 ${preferred.name} 打开` : "在…中打开"}
          title={
            workspace
              ? preferred
                ? `用 ${preferred.name} 打开当前工作区`
                : "在…中打开当前工作区"
              : "请先选择工作区"
          }
          className="flex h-7 w-7 items-center justify-center rounded-md transition-colors enabled:hover:bg-subtle enabled:hover:text-primary disabled:opacity-40"
        >
          <AppGlyph id={preferred?.id ?? ""} />
        </button>
        <span className="h-4 w-px bg-line" aria-hidden />
        <button
          type="button"
          disabled={chevronDisabled}
          onClick={() => setOpen((v) => !v)}
          aria-label="选择打开方式"
          title="选择打开方式"
          aria-haspopup="menu"
          aria-expanded={open}
          className="flex h-7 w-5 items-center justify-center rounded-md transition-colors enabled:hover:bg-subtle enabled:hover:text-primary disabled:opacity-40"
        >
          <ChevronDown size={12} aria-hidden />
        </button>
      </div>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="menu"
            aria-label="选择打开方式"
            style={pos}
            className="max-h-[min(360px,calc(100vh-24px))] w-60 overflow-y-auto rounded-card border border-line bg-surface p-1 shadow-lg"
          >
            {apps.map((app) => (
              <button
                key={app.id}
                type="button"
                role="menuitem"
                onClick={() => choose(app)}
                className="flex w-full items-center gap-2 rounded-tag px-2 py-1.5 text-left text-sm text-primary transition-colors hover:bg-bubble"
              >
                <AppGlyph id={app.id} />
                <span className="min-w-0 flex-1 truncate">
                  {app.name}
                  {app.id === preferred?.id && (
                    <span className="ml-1 text-xs text-secondary">（默认）</span>
                  )}
                </span>
              </button>
            ))}

            {!loading && apps.length === 0 && (
              <p className="px-2 py-2 text-xs text-secondary">
                {listError
                  ? `探测失败：${listError}`
                  : mode === "work"
                    ? "未探测到可用的办公应用"
                    : "未探测到可用的应用"}
              </p>
            )}
            {loading && apps.length === 0 && (
              <p className="px-2 py-2 text-xs text-secondary">正在探测本机应用…</p>
            )}

            <div className="mt-1 border-t border-line pt-1">
              <button
                type="button"
                onClick={refresh}
                disabled={loading}
                aria-label="刷新应用列表"
                className="flex w-full items-center gap-2 rounded-tag px-2 py-1.5 text-left text-xs text-secondary transition-colors hover:bg-bubble hover:text-primary disabled:opacity-50"
              >
                <RefreshCw
                  size={12}
                  aria-hidden
                  className={loading ? "animate-spin" : ""}
                />
                刷新应用列表
              </button>
            </div>
          </div>,
          document.body,
        )}
      {error && (
        <p
          role="alert"
          className="absolute right-0 top-full z-50 mt-1 w-56 rounded-tag border border-danger bg-surface px-2 py-1 text-xs text-danger"
        >
          {error}
        </p>
      )}
    </div>
  );
}
