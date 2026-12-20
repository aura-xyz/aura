/**
 * 右侧工作台当前上下文（v0.9.0 P5）。
 *
 * 各面板在用户预览文件 / 打开网页 / 定位终端目录时写入一条轻量上下文，
 * 命令面板「附加当前工作台上下文」据此把对应内容插入主对话输入框。
 * 纯模块级状态、不触发 React 重渲染。
 */
import { formatFileAttachment, formatWebReference } from "./workbenchComposer";

export type WorkbenchContextKind = "files" | "docs" | "web" | "terminal";

export interface WorkbenchContextState {
  kind: WorkbenchContextKind;
  title?: string;
  /** 工作区相对路径（文件 / 文档） */
  path?: string;
  /** 网页地址 */
  url?: string;
  /** 页面描述 / 摘要 */
  excerpt?: string;
}

let current: WorkbenchContextState | null = null;

/** 面板进入某个上下文时调用。 */
export function publishWorkbenchContext(state: WorkbenchContextState): void {
  current = { ...state };
}

/** 面板退出上下文时清理（仅当仍是自己发布的那个类型）。 */
export function clearWorkbenchContext(kind: WorkbenchContextKind): void {
  if (current?.kind === kind) current = null;
}

export function getWorkbenchContext(): WorkbenchContextState | null {
  return current;
}

/** 把当前上下文格式化成可插入输入框的 Markdown / @ 引用。 */
export function formatWorkbenchContext(
  ctx: WorkbenchContextState | null,
): string {
  if (!ctx) return "";
  if (ctx.kind === "files" || ctx.kind === "docs") {
    if (!ctx.path) return "";
    return formatFileAttachment([ctx.path]);
  }
  if (ctx.kind === "web") {
    if (!ctx.url) return "";
    return formatWebReference({
      title: ctx.title,
      url: ctx.url,
      excerpt: ctx.excerpt,
    });
  }
  if (ctx.kind === "terminal") {
    const parts: string[] = [];
    if (ctx.title) parts.push(ctx.title);
    if (ctx.path) parts.push(`当前目录 ${ctx.path}`);
    return parts.length ? `终端：${parts.join(" · ")}` : "";
  }
  return "";
}

/** 仅供测试：清空当前上下文。 */
export function __resetWorkbenchContext(): void {
  current = null;
}
