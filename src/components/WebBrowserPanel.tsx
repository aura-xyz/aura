/**
 * 右侧内置网页浏览面板（v0.9.0 P3）。
 *
 * 用 iframe 承载网页（不额外创建子 WebView，避免 Tauri 多 WebView 的
 * 生命周期 / 事件隔离问题），自带 Aura 风格工具栏：← → ↻/停止、mono 地址栏、
 * 主页、外部打开与更多操作菜单。
 *
 * iframe 无法读取跨域历史，因此前进/后退走**面板自己的访问栈**；
 * 跨域页面也无法读取标题/正文，元信息由后端 `fetch_page_meta` 抓取。
 * 已知限制：不少站点用 X-Frame-Options / CSP frame-ancestors 拒绝被嵌入，
 * 跨域 iframe 不会把失败原因交回来，只能靠超时推断并给出外部打开出口。
 */
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe,
  Home,
  MoreHorizontal,
  Paperclip,
  RotateCw,
  ShieldOff,
  X,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import ContextMenu, { type MenuState } from "./ContextMenu";
import { normalizeBrowserUrl } from "../lib/browser";
import { fetchPageMeta, type PageMeta } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { notify } from "../lib/notices";
import { formatWebReference } from "../lib/workbenchComposer";
import { addResearchNote } from "../lib/researchNotes";
import {
  clearWorkbenchContext,
  publishWorkbenchContext,
} from "../lib/workbenchContext";
import type { SidebarTab } from "../lib/sidebarTabs";
import HelpTip from "./ui/HelpTip";

/** iframe 的加载状态；`blocked` 是超时推断，不是浏览器给的明确信号。 */
type LoadState = "idle" | "loading" | "ready" | "blocked";

/** 超过这个时长仍无 onLoad，就认为站点拒绝被嵌入。 */
const LOAD_TIMEOUT_MS = 8000;
/** 自动标题的最大长度（超出截断）。 */
const AUTO_TITLE_MAX = 20;

const DEFAULT_TITLES = new Set(["新标签页", "浏览器", "网页"]);

function clampTitle(title: string): string {
  const t = title.trim();
  if (t.length <= AUTO_TITLE_MAX) return t;
  return `${t.slice(0, AUTO_TITLE_MAX)}…`;
}

export function WebBrowserPanel({
  tab,
  active,
  sessionId,
  onRenameTab,
  onInsertInput,
}: {
  tab?: SidebarTab;
  active?: boolean;
  sessionId?: string;
  onRenameTab?: (tabId: string, title: string) => void;
  onInsertInput?: (text: string) => void;
} = {}) {
  const [history, setHistory] = useState<string[]>([]);
  const [index, setIndex] = useState(-1);
  const [input, setInput] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [loadState, setLoadState] = useState<LoadState>("idle");
  const [meta, setMeta] = useState<PageMeta | null>(null);
  const [metaLoading, setMetaLoading] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** 最近一次由页面标题自动写入的标签标题；用户改名后不再覆盖。 */
  const autoTitleRef = useRef<string | null>(null);
  const userRenamedRef = useRef(false);
  const onRenameRef = useRef(onRenameTab);
  onRenameRef.current = onRenameTab;
  const tabTitleRef = useRef(tab?.title ?? "");
  tabTitleRef.current = tab?.title ?? "";

  const current = index >= 0 ? history[index] : "";
  const canBack = index > 0;
  const canForward = index >= 0 && index < history.length - 1;

  // 标签切回来时把焦点放回地址栏（仅在没加载页面时）
  useEffect(() => {
    if (active && !current) inputRef.current?.focus();
  }, [active, current]);

  // 激活的浏览器标签把当前页面登记为工作台上下文
  useEffect(() => {
    if (active === false) return;
    if (!current) {
      clearWorkbenchContext("web");
      return;
    }
    publishWorkbenchContext({
      kind: "web",
      title: meta?.title?.trim() || tab?.title || current,
      url: current,
      excerpt: meta?.description?.trim() || meta?.excerpt?.trim() || "",
    });
    return () => {
      clearWorkbenchContext("web");
    };
  }, [active, current, meta?.title, meta?.description, meta?.excerpt, tab?.title]);

  // 每次换页或刷新都重置加载态并重新计时：上一次的超时不能宣告新页面的死刑。
  useEffect(() => {
    if (!current) {
      setLoadState("idle");
      return;
    }
    setLoadState("loading");
    setMeta(null);
    setMetaLoading(true);
    let alive = true;
    const timer = window.setTimeout(() => {
      setLoadState((state) => (state === "loading" ? "blocked" : state));
    }, LOAD_TIMEOUT_MS);

    void fetchPageMeta(current, 1200)
      .then((m) => {
        if (!alive || !m || typeof m !== "object") return;
        setMeta(m);
        const title = (m.title || "").trim();
        if (!title) return;
        const existing = tabTitleRef.current;
        if (
          existing &&
          existing !== autoTitleRef.current &&
          !DEFAULT_TITLES.has(existing)
        ) {
          userRenamedRef.current = true;
        }
        if (userRenamedRef.current || !tab?.id) return;
        const next = clampTitle(title);
        autoTitleRef.current = next;
        onRenameRef.current?.(tab.id, next);
      })
      .catch(() => {
        // 元信息抓取失败不影响 iframe 浏览（本机/内网地址会被后端拒绝）
      })
      .finally(() => {
        if (alive) setMetaLoading(false);
      });

    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, reloadKey, tab?.id]);

  function openExternal(url: string) {
    void openUrl(url).catch(() => {});
  }

  function reload() {
    setReloadKey((k) => k + 1);
  }

  function stopLoading() {
    if (loadState === "loading") setLoadState("ready");
  }

  function navigate(raw: string) {
    const url = normalizeBrowserUrl(raw);
    if (!url) return;
    setInput(url);
    if (url === current) {
      reload();
      return;
    }
    setHistory((h) => [...h.slice(0, index + 1), url]);
    setIndex(index + 1);
  }

  function back() {
    if (!canBack) return;
    const next = index - 1;
    setIndex(next);
    setInput(history[next]);
  }

  function forward() {
    if (!canForward) return;
    const next = index + 1;
    setIndex(next);
    setInput(history[next]);
  }

  function goHome() {
    setHistory([]);
    setIndex(-1);
    setInput("");
    setMeta(null);
    setLoadState("idle");
    userRenamedRef.current = false;
  }

  /** 跨域 iframe 读不到选区，只在同源时可用。 */
  function iframeSelection(): string {
    try {
      const sel = frameRef.current?.contentWindow?.getSelection();
      return sel?.toString().trim() ?? "";
    } catch {
      return "";
    }
  }

  function pageTitle(): string {
    return meta?.title?.trim() || tab?.title || current || "当前页面";
  }

  function attachPage(extraExcerpt?: string) {
    if (!onInsertInput) {
      notify("error", "当前面板未连接输入框");
      return;
    }
    if (!current) return;
    const excerpt =
      extraExcerpt?.trim() || meta?.description?.trim() || meta?.excerpt?.trim() || "";
    const text = formatWebReference({ title: pageTitle(), url: current, excerpt });
    if (!text) return;
    onInsertInput(text);
    notify("ok", metaLoading && !meta ? "已附加链接（正在提取摘要）" : "已附加当前页面到输入框");
  }

  function openMenuAt(x: number, y: number) {
    const sel = iframeSelection();
    const items: MenuState["items"] = [
      {
        label: "后退",
        disabled: !canBack,
        onClick: back,
      },
      {
        label: "前进",
        disabled: !canForward,
        onClick: forward,
      },
      {
        label: "刷新",
        disabled: !current,
        onClick: reload,
      },
      {
        label: "复制链接",
        disabled: !current,
        onClick: () => {
          if (!current) return;
          void copyText(current).then((ok) => {
            if (ok) notify("ok", "已复制链接");
          });
        },
      },
      {
        label: "在外部浏览器打开",
        disabled: !current,
        onClick: () => {
          if (current) openExternal(current);
        },
      },
      {
        label: "复制选中文本",
        disabled: !sel,
        onClick: () => void copyText(sel),
      },
      {
        label: "附加当前页到对话",
        disabled: !current || !onInsertInput,
        onClick: () => attachPage(),
      },
      {
        label: "附加选中文本到对话",
        disabled: !sel || !onInsertInput,
        onClick: () => attachPage(sel),
      },
      {
        label: "摘录到网页研究",
        disabled: !sessionId || !current,
        onClick: () => {
          if (!sessionId || !current) return;
          const excerpt = sel || meta?.description?.trim() || meta?.excerpt?.trim() || "";
          const note = addResearchNote(sessionId, {
            title: pageTitle(),
            url: current,
            excerpt,
          });
          if (note) notify("ok", "已保存到网页研究");
        },
      },
    ];
    setMenu({ x, y, items });
  }

  function handleContextMenu(e: ReactMouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    openMenuAt(e.clientX, e.clientY);
  }

  function openMoreMenu(e: ReactMouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    openMenuAt(rect.left - 120, rect.bottom + 4);
  }

  const toolBtn =
    "flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-secondary transition-colors enabled:hover:bg-subtle enabled:hover:text-primary disabled:opacity-30";

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col bg-canvas"
      onContextMenu={handleContextMenu}
    >
      {/* Aura 风格工具栏：36px，1px 细线分隔 */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-subtle px-1.5">
        <button
          type="button"
          onClick={back}
          disabled={!canBack}
          aria-label="后退"
          title="后退"
          className={toolBtn}
        >
          <ArrowLeft size={14} aria-hidden />
        </button>
        <button
          type="button"
          onClick={forward}
          disabled={!canForward}
          aria-label="前进"
          title="前进"
          className={toolBtn}
        >
          <ArrowRight size={14} aria-hidden />
        </button>
        {loadState === "loading" ? (
          <button
            type="button"
            onClick={stopLoading}
            aria-label="停止加载"
            title="停止加载"
            className={toolBtn}
          >
            <X size={14} aria-hidden />
          </button>
        ) : (
          <button
            type="button"
            onClick={reload}
            disabled={!current}
            aria-label="刷新"
            title="刷新"
            className={toolBtn}
          >
            <RotateCw size={13} aria-hidden />
          </button>
        )}
        <form
          className="mx-0.5 flex min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            navigate(input);
          }}
        >
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="输入网址或搜索…"
            aria-label="网址"
            spellCheck={false}
            className="h-7 min-w-0 flex-1 rounded-md border border-subtle bg-elevated px-2.5 font-mono text-sm text-primary outline-none transition-colors placeholder:font-sans placeholder:text-tertiary focus:border-primary-500/45"
          />
        </form>
        <button
          type="button"
          onClick={() => attachPage()}
          disabled={!current || !onInsertInput}
          aria-label="附加当前页到对话"
          title="附加当前页到对话"
          className={toolBtn}
        >
          <Paperclip size={13} aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => {
            if (current) openExternal(current);
          }}
          disabled={!current}
          aria-label="在系统浏览器打开"
          title="在系统浏览器打开"
          className={toolBtn}
        >
          <ExternalLink size={13} aria-hidden />
        </button>
        <button
          type="button"
          onClick={goHome}
          disabled={!current && loadState === "idle"}
          aria-label="主页"
          title="主页"
          className={toolBtn}
        >
          <Home size={13} aria-hidden />
        </button>
        <button
          type="button"
          onClick={openMoreMenu}
          aria-label="页面操作"
          title="页面操作"
          className={toolBtn}
        >
          <MoreHorizontal size={14} aria-hidden />
        </button>
      </div>

      {/* 内容 */}
      {current ? (
        <div className="relative min-h-0 flex-1">
          <iframe
            ref={frameRef}
            key={`${current}-${reloadKey}`}
            src={current}
            title="内置浏览器"
            onLoad={() => setLoadState("ready")}
            // bg-surface 而非 bg-white：暗色下白色底块比白屏还刺眼。
            className="h-full w-full border-0 bg-surface"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
          />
          {loadState === "loading" && <LoadingSkeleton />}
          {loadState === "blocked" && (
            <BlockedGuide url={current} onOpen={openExternal} />
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary-50 text-primary-500">
            <Globe size={20} aria-hidden />
          </div>
          <div className="flex items-center gap-1.5">
            <p className="text-sm text-secondary">
              输入网址开始浏览，或直接输入关键词搜索。
            </p>
            <HelpTip label="部分站点禁止被嵌入，会显示空白——可用右上角在系统浏览器打开。仅支持 http / https，页面脚本在沙箱中运行。" />
          </div>
        </div>
      )}

      <ContextMenu state={menu} onClose={() => setMenu(null)} />
    </div>
  );
}

/** 加载骨架：顶部 2px 品牌色进度条 + 几行占位块，遮住 iframe 的纯白空窗。 */
function LoadingSkeleton() {
  return (
    <div
      role="status"
      aria-label="正在加载网页"
      className="absolute inset-0 flex flex-col gap-3 bg-elevated px-4 py-5"
    >
      <div className="absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-subtle">
        <div className="aura-progress-bar h-full w-1/3 bg-primary-500" />
      </div>
      <div className="h-4 w-1/3 animate-pulse rounded-md bg-subtle" />
      <div className="h-3 w-4/5 animate-pulse rounded-md bg-subtle" />
      <div className="h-3 w-3/5 animate-pulse rounded-md bg-subtle" />
      <div className="mt-1 h-24 w-full animate-pulse rounded-lg bg-subtle" />
    </div>
  );
}

/** 超时引导：告诉用户是被站点拒绝，而不是网络断了或 Aura 坏了。 */
function BlockedGuide({
  url,
  onOpen,
}: {
  url: string;
  onOpen: (url: string) => void;
}) {
  return (
    <div
      role="alert"
      className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-elevated px-6 text-center"
    >
      <ShieldOff size={26} className="text-secondary" aria-hidden />
      <p className="text-sm font-medium text-primary">该站点拒绝嵌入</p>
      <p className="max-w-[260px] text-sm leading-relaxed text-secondary">
        多数站点用 X-Frame-Options 或 CSP 禁止在第三方窗口打开，内置浏览器无法绕过。
      </p>
      <button
        type="button"
        onClick={() => onOpen(url)}
        className="mt-1 flex items-center gap-1.5 rounded-md bg-primary-500 px-2.5 py-1.5 text-xs font-medium text-inverse transition-colors hover:bg-primary-600"
      >
        <ExternalLink size={12} aria-hidden />
        在系统浏览器打开
      </button>
    </div>
  );
}

export default WebBrowserPanel;
