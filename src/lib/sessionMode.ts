/**
 * 会话级应用模式隔离的纯逻辑（v0.10.0）。
 *
 * 每个会话绑定一个 `AppMode`（落库 `sessions.mode`）；切换顶部的
 * Code / Work 只切**视图**：列表、工作区、命令面板与搜索都只看到
 * 当前模式的会话，互不串上下文。
 */
import type { AppMode } from "./appMode";

/** 旧会话 / 测试夹具可能没有 mode 字段：一律按 Code 处理。 */
export interface ModeTagged {
  mode?: AppMode;
}

export function sessionMode<T extends ModeTagged>(session: T): AppMode {
  return session.mode === "work" ? "work" : "code";
}

/** 只保留当前应用模式的会话（保持原顺序）。 */
export function sessionsForMode<T extends ModeTagged>(
  sessions: T[],
  mode: AppMode,
): T[] {
  return sessions.filter((s) => sessionMode(s) === mode);
}

/** 侧边栏 / 工作区选择器只展示有消息的会话。 */
export function listedSessionsForMode<
  T extends ModeTagged & { messages: readonly unknown[] },
>(sessions: T[], mode: AppMode): T[] {
  return sessionsForMode(sessions, mode).filter((s) => s.messages.length > 0);
}

/** 该模式下出现过消息的工作区列表（去重，保持出现顺序）。 */
export function workspacesForMode<
  T extends ModeTagged & { workspace: string; messages: readonly unknown[] },
>(sessions: T[], mode: AppMode): string[] {
  const out: string[] = [];
  for (const s of listedSessionsForMode(sessions, mode)) {
    if (s.workspace && !out.includes(s.workspace)) out.push(s.workspace);
  }
  return out;
}

/**
 * 为某个应用模式挑选激活会话。
 *
 * 优先：当前工作区内有消息的会话 → 任意有消息的会话 → 当前工作区的草稿
 * → 任意草稿。没有可选会话时返回 undefined，由调用方新建草稿。
 */
export function pickSessionForMode<
  T extends ModeTagged & {
    workspace: string;
    messages: readonly unknown[];
  },
>(sessions: T[], mode: AppMode, workspace: string): T | undefined {
  const pool = sessionsForMode(sessions, mode);
  if (pool.length === 0) return undefined;
  const inWs = pool.filter((s) => s.workspace === workspace);
  return (
    inWs.find((s) => s.messages.length > 0) ??
    pool.find((s) => s.messages.length > 0) ??
    inWs[0] ??
    pool[0]
  );
}
