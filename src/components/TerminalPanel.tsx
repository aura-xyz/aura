/**
 * 右栏的终端面板（v0.9.0 P2）。
 *
 * xterm 实例**不放进 React state**：打字机式的输出会不断触发重渲染，
 * 而 xterm 自己有内部的渲染循环，重渲染只会打断它。组件只负责
 * 「建实例 → 挂接收端 → 拆」，数据的流动走终端会话注册表。
 *
 * 尺寸用 FitAddon 自适应，但**不能**在标签页隐藏时 fit：
 * 隐藏容器的 clientWidth 是 0，fit 会算出 0 列并把 PTY 弄坏。
 * 所以尺寸变化交给 ResizeObserver，等容器真的有尺寸了再 fit。
 *
 * 标签切换 / 右栏折叠只会卸载 xterm 视图，PTY 进程仍在后端运行；
 * 重新挂载后从回放缓冲恢复屏幕。只有关闭标签才会结束进程。
 */
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Terminal as Xterm, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Copy, Eraser, FolderOpen, Plus, RotateCcw, TextSelect } from "lucide-react";
import ContextMenu, { type MenuState } from "./ContextMenu";
import {
  attachTerminalSink,
  detachTerminalSink,
  disposeTerminalSession,
  ensureTerminalSession,
  resizeTerminalSession,
  sendTerminalInput,
  type TerminalStatus,
} from "../lib/terminalSessions";
import { TERMINAL_PALETTES } from "../lib/theme";
import { copyText } from "../lib/clipboard";
import { notify } from "../lib/notices";
import { formatTerminalSelection } from "../lib/workbenchComposer";
import {
  clearWorkbenchContext,
  publishWorkbenchContext,
} from "../lib/workbenchContext";

interface Props {
  /** 会话 id：后端据此决定终端的工作目录 */
  sessionId: string;
  /** 终端 id（进程标识） */
  terminalId: string;
  /** 指定的 shell 路径；不给则用系统默认 */
  shellPath?: string;
  /** 当前工作区，终端启动目录与重置 cwd 的目标 */
  workspace?: string;
  /** 标签标题，附加输出时作为来源名 */
  terminalName?: string;
  /** 标签是不是当前激活的 */
  active?: boolean;
  /** 向主对话输入框附加文本（选中输出） */
  onInsertInput?: (text: string) => void;
  /** 切换到文件面板定位当前目录 */
  onOpenFiles?: () => void;
  /** 新建一个终端标签 */
  onNewTerminal?: () => void;
}

/**
 * 从**根元素**的 CSS 变量读主题色（v0.8.1）。
 *
 * 旧实现取的是终端容器自己的 `backgroundColor` / `color`。那个 div 只有
 * `px-1 py-1`，没有背景色 → `getComputedStyle` 返回 `rgba(0, 0, 0, 0)`，
 * xterm 拿到「透明背景」后按纯黑渲染：亮色主题里挂着一块黑砖，
 * 字号也只有写死的 12px。现在统一读设计令牌，主题与字号都跟着设置走。
 */
function cssVar(name: string): string {
  return getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim() || "";
}

/**
 * 主题包（v0.8.1）：背景/前景取设计令牌，ANSI 十六色**显式给出**。
 *
 * 不显式给的话，xterm 用内置的经典配色：亮色主题下亮黄和亮白在浅底上
 * 几乎看不见；`minimumContrastRatio` 能救一部分，但它改的是渲染后的对比度，
 * 色相全乱。这里给两套手挑的配色（表在 `lib/theme.ts` 的 TERMINAL_PALETTES）。
 */
function readTheme(): ITheme {
  const dark = document.documentElement.classList.contains("dark");
  const background = cssVar("--bg-canvas");
  const foreground = cssVar("--text-primary");
  const brand = cssVar("--primary-500");
  const palette = dark ? TERMINAL_PALETTES.dark : TERMINAL_PALETTES.light;
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: hexAlpha(brand, 0.3),
    ...palette,
  };
}

/** 把 `#rrggbb` 转成带透明度的 rgba；非 hex（已是 rgb/var）时退回品牌蓝 30%。 */
function hexAlpha(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return `rgba(37, 99, 235, ${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** 终端字号跟随设置页（`--dsw-alias-font-size-terminal`），缺省 13px。 */
function readFontSize(): number {
  const raw = cssVar("--dsw-alias-font-size-terminal") || "13px";
  const px = Number.parseFloat(raw);
  // 太小看不清、太大一行放不下：夹在 11 与 18 之间
  return Number.isFinite(px) ? Math.min(18, Math.max(11, px)) : 13;
}

/** 读取 xterm 缓冲区可见历史 + 当前屏的全部纯文本。 */
function allBufferText(xterm: Xterm): string {
  const buf = xterm.buffer?.active;
  if (!buf) return "";
  const lines: string[] = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    lines.push(line.translateToString(true));
  }
  return lines.join("\n").replace(/\s+$/, "");
}

export function TerminalPanel({
  sessionId,
  terminalId,
  shellPath,
  workspace,
  terminalName,
  active,
  onInsertInput,
  onOpenFiles,
  onNewTerminal,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<Xterm | null>(null);
  const [status, setStatus] = useState<TerminalStatus>("starting");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<{
    shellName: string;
    shellPath: string;
    cwd: string;
  } | null>(null);
  const [hasOutput, setHasOutput] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** 当前 effect 里的尺寸测量函数。标签被激活时补调一次。 */
  const measureRef = useRef<(() => void) | null>(null);
  const sawOutputRef = useRef(false);
  /** 同一次挂载只提示一次 Shell 回退，避免状态刷新刷屏 */
  const warnedFallbackRef = useRef(false);

  /**
   * 标签切回来时补一次测量。
   *
   * 隐藏的标签容器宽度是 0，ResizeObserver 在 display:none 下不一定会
   * 触发「变大」这一次，终端就会停留在旧列宽，右侧留白或折行错位。
   */
  useEffect(() => {
    if (!active) return;
    measureRef.current?.();
    xtermRef.current?.focus();
  }, [active]);

  // 当前激活的终端把目录登记为工作台上下文
  useEffect(() => {
    if (active === false) return;
    const cwd = workspace || info?.cwd || "";
    if (cwd) {
      publishWorkbenchContext({
        kind: "terminal",
        title: terminalName || info?.shellName || "终端",
        path: cwd,
      });
    }
    return () => {
      clearWorkbenchContext("terminal");
    };
  }, [active, workspace, info?.cwd, info?.shellName, terminalName]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // 组件已经卸载就别再往里写状态
    let disposed = false;
    sawOutputRef.current = false;
    warnedFallbackRef.current = false;
    setHasOutput(false);

    const xterm = new Xterm({
      fontSize: readFontSize(),
      fontFamily: cssVar("--font-mono") || "monospace",
      // 文档约定：JetBrains Mono 13px / 行高 1.5
      lineHeight: 1.5,
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: 5000,
      // 关掉透明背景：容器若没铺底，xterm 会按黑色填，暗色主题下看不出来、
      // 亮色主题下就是一块黑砖
      allowTransparency: false,
      minimumContrastRatio: 4.5,
      theme: readTheme(),
    });
    xtermRef.current = xterm;
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    xterm.open(host);

    const pasteFromClipboard = () => {
      void (async () => {
        try {
          const text = await navigator.clipboard.readText();
          if (text) await sendTerminalInput(terminalId, text);
        } catch {
          notify("error", "无法读取剪贴板内容");
        }
      })();
    };

    const keyHandler = (event: KeyboardEvent): boolean => {
      if (event.type !== "keydown") return true;
      if (!event.ctrlKey || !event.shiftKey) return true;
      const key = event.key.toLowerCase();
      if (key === "c") {
        const sel = xterm.getSelection();
        if (sel) void copyText(sel);
        return false;
      }
      if (key === "v") {
        pasteFromClipboard();
        return false;
      }
      return true;
    };
    (
      xterm as unknown as {
        attachCustomKeyEventHandler?: (cb: (e: KeyboardEvent) => boolean) => void;
      }
    ).attachCustomKeyEventHandler?.(keyHandler);

    const input = xterm.onData((data) => {
      void sendTerminalInput(terminalId, data);
    });

    const measure = () => {
      // 标签页隐藏时容器宽度为 0，此时 fit 会算出 0 列并把 PTY 弄坏
      if (host.clientWidth === 0 || host.clientHeight === 0) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      void resizeTerminalSession(terminalId, xterm.cols, xterm.rows);
    };

    const observer = new ResizeObserver(measure);
    observer.observe(host);
    measureRef.current = measure;

    // 主题或字号变了要重新上色：xterm 不会自己读 CSS 变量。
    // 监听 html 的 class/data-* 与 body 的 style（字号由 useTheme 写在 body 上）。
    const restyle = () => {
      xterm.options.theme = readTheme();
      xterm.options.fontSize = readFontSize();
      measure();
    };
    const themeObserver = new MutationObserver(restyle);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-accent"],
    });
    themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["style", "class"],
    });

    let unwatch: (() => void) | null = null;

    void ensureTerminalSession({
      id: terminalId,
      sessionId,
      shellPath,
      cwd: workspace,
    }).then((session) => {
      if (disposed) return;
      // 状态订阅要等会话真的建出来才有对象可订阅
      unwatch = session.watch((s) => {
        setStatus(s.status);
        setError(s.error ?? null);
        if (s.info) {
          setInfo({
            shellName: s.info.shell_name,
            shellPath: s.info.shell_path,
            cwd: s.info.cwd,
          });
          if (s.info.shell_warning && !warnedFallbackRef.current) {
            warnedFallbackRef.current = true;
            notify("error", s.info.shell_warning);
          }
        }
      });
      // 挂上接收端：注册表会把此前的输出回放进来，屏幕得以恢复
      attachTerminalSink(terminalId, {
        write: (data) => {
          xterm.write(data);
          if (!sawOutputRef.current && data) {
            sawOutputRef.current = true;
            setHasOutput(true);
          }
        },
      });
      measure();
    });

    return () => {
      disposed = true;
      observer.disconnect();
      themeObserver.disconnect();
      input.dispose();
      unwatch?.();
      measureRef.current = null;
      xtermRef.current = null;
      // 只摘接收端，**不结束进程**：收起右栏也会走到这里
      detachTerminalSink(terminalId);
      xterm.dispose();
    };
  }, [sessionId, terminalId, shellPath, workspace, attempt]);

  function currentSelection(): string {
    return xtermRef.current?.getSelection().trim() ?? "";
  }

  function attachSelection() {
    const sel = currentSelection();
    if (!sel) {
      notify("error", "请先在终端中选中要附加的输出");
      return;
    }
    if (!onInsertInput) {
      notify("error", "当前面板未连接输入框");
      return;
    }
    onInsertInput(formatTerminalSelection({ terminalName, content: sel }));
    notify("ok", "已附加选中输出到输入框");
  }

  function openMenu(e: ReactMouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    const xterm = xtermRef.current;
    if (!xterm) return;
    const sel = currentSelection();
    const items: MenuState["items"] = [
      {
        label: "复制",
        disabled: !sel,
        onClick: () => void copyText(sel),
      },
      {
        label: "粘贴",
        disabled: status !== "running",
        onClick: () => {
          void (async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (text) await sendTerminalInput(terminalId, text);
            } catch {
              notify("error", "无法读取剪贴板内容");
            }
          })();
        },
      },
      {
        label: "全选",
        onClick: () => {
          xterm.selectAll();
          xterm.focus();
        },
      },
      {
        label: "清屏",
        onClick: () => xterm.clear(),
      },
      {
        label: "复制全部输出",
        onClick: () => {
          const text = allBufferText(xterm);
          if (text) void copyText(text);
        },
      },
      {
        label: "附加选中输出到对话",
        disabled: !sel || !onInsertInput,
        onClick: attachSelection,
      },
      ...(onOpenFiles
        ? [
            {
              label: "在文件面板定位当前目录",
              onClick: onOpenFiles,
            },
          ]
        : []),
    ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  }

  const busy = status === "starting";
  const dead = status === "exited" || status === "failed";
  const cwd = workspace || info?.cwd || "";
  const shellLabel = info?.shellName || "终端";

  function resetCwd() {
    if (status !== "running" || !cwd) return;
    void sendTerminalInput(terminalId, `cd "${cwd}"\r`);
    xtermRef.current?.focus();
  }

  function restart() {
    // 旧会话已经死了，要先从注册表里摘掉，
    // 否则 ensureTerminalSession 会认为「它还在」而不重建。
    void disposeTerminalSession(terminalId).then(() =>
      setAttempt((v) => v + 1),
    );
  }

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col bg-canvas"
      onContextMenu={openMenu}
    >
      <div ref={hostRef} className="min-h-0 flex-1 px-2 py-1.5" />

      {busy && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-canvas/80 text-xs text-secondary">
          正在启动终端…
        </div>
      )}

      {status === "running" && !hasOutput && (
        <div className="pointer-events-none absolute left-3 right-3 top-3 rounded-md border border-subtle bg-elevated/95 px-2.5 py-2 text-xs text-secondary shadow-sm">
          <span className="font-medium text-primary">{shellLabel}</span>
          {cwd ? <span className="ml-1.5 font-mono">· {cwd}</span> : null}
          <span className="ml-1.5">· 输入命令并回车开始</span>
        </div>
      )}

      {dead && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-canvas/90 px-4 text-center">
          <p className="text-xs text-secondary">
            {status === "failed"
              ? (error ?? "终端启动失败")
              : `终端进程已退出${error ? `：${error}` : ""}`}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={restart}
              className="flex items-center gap-1 rounded-md border border-default bg-elevated px-2.5 py-1 text-xs text-primary transition-colors hover:bg-subtle"
            >
              <RotateCcw size={11} aria-hidden />
              重新启动
            </button>
            {onNewTerminal && (
              <button
                type="button"
                onClick={onNewTerminal}
                className="flex items-center gap-1 rounded-md border border-default bg-elevated px-2.5 py-1 text-xs text-primary transition-colors hover:bg-subtle"
              >
                <Plus size={11} aria-hidden />
                新建终端
              </button>
            )}
          </div>
        </div>
      )}

      {/* 状态栏：shell / cwd（点击重置）/ 进程状态 */}
      <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-subtle bg-sidebar px-2.5 text-xs text-secondary">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              status === "running"
                ? "bg-success"
                : status === "starting"
                  ? "bg-warning"
                  : "bg-danger"
            }`}
          />
          <span className="shrink-0 font-medium text-primary">{shellLabel}</span>
          {cwd && (
            <button
              type="button"
              onClick={resetCwd}
              disabled={status !== "running"}
              title={`${cwd}（点击重置工作目录）`}
              className="min-w-0 truncate rounded-sm px-1 font-mono text-xs text-secondary transition-colors hover:bg-subtle hover:text-primary disabled:hover:bg-transparent"
            >
              {cwd}
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {status === "running" && (
            <button
              type="button"
              onClick={() => {
                const sel = currentSelection();
                if (sel) {
                  void copyText(sel);
                  notify("ok", "已复制选中内容");
                }
              }}
              disabled={!hasOutput}
              aria-label="复制选中内容"
              title="复制选中内容（Ctrl+Shift+C）"
              className="flex h-5 w-5 items-center justify-center rounded-sm text-secondary transition-colors hover:bg-subtle hover:text-primary disabled:opacity-40"
            >
              <Copy size={11} />
            </button>
          )}
          {status === "running" && (
            <button
              type="button"
              onClick={() => xtermRef.current?.clear()}
              aria-label="清屏"
              title="清屏"
              className="flex h-5 w-5 items-center justify-center rounded-sm text-secondary transition-colors hover:bg-subtle hover:text-primary"
            >
              <Eraser size={11} />
            </button>
          )}
          {status === "running" && (
            <button
              type="button"
              onClick={() => {
                xtermRef.current?.selectAll();
                xtermRef.current?.focus();
              }}
              aria-label="全选终端内容"
              title="全选"
              className="flex h-5 w-5 items-center justify-center rounded-sm text-secondary transition-colors hover:bg-subtle hover:text-primary"
            >
              <TextSelect size={11} />
            </button>
          )}
          {onOpenFiles && (
            <button
              type="button"
              onClick={onOpenFiles}
              aria-label="在文件面板定位当前目录"
              title="在文件面板定位当前目录"
              className="flex h-5 w-5 items-center justify-center rounded-sm text-secondary transition-colors hover:bg-subtle hover:text-primary"
            >
              <FolderOpen size={11} />
            </button>
          )}
        </div>
      </div>

      <ContextMenu state={menu} onClose={() => setMenu(null)} />
    </div>
  );
}

export default TerminalPanel;
