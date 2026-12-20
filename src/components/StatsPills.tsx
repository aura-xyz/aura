/**
 * 会话统计状态（v0.8.0 / v0.9.0 状态行收敛）。
 *
 * 统计口径全在 `lib/stats.ts`：这里只负责订阅当前会话并渲染，
 * 计算按消息对象记忆，流式期间只重算正在写的那一条。
 *
 * 空状态里 0 值信息价值低：整行统一次级灰，零值再淡一档，不再用蓝/绿图标抢注意力。
 */
import { memo, useMemo } from "react";
import { Activity } from "lucide-react";
import { useStore, type Session } from "../store";
import { deriveStats, formatDuration } from "../lib/stats";

export const StatsPills = memo(function StatsPills() {
  let activeSession: Session | undefined;
  try {
    activeSession = useStore().activeSession;
  } catch {
    return null;
  }
  if (!activeSession) return null;

  const stats = useMemo(
    () => deriveStats(activeSession!.messages, activeSession!.llmMs ?? 0),
    [activeSession!.messages, activeSession!.llmMs],
  );
  const dim = (zero: boolean) => (zero ? "opacity-60" : "");

  return (
    <span
      className="inline-flex min-w-0 items-center gap-1.5 text-xs text-tertiary"
      title={`共 ${stats.turns} 轮对话，${stats.steps} 条助手回复；模型 ${formatDuration(stats.llmMs)}，工具 ${formatDuration(stats.toolMs)}`}
    >
      <Activity size={12} className="shrink-0 opacity-60" aria-hidden />
      <span className={`font-mono ${dim(stats.turns === 0)}`}>
        {stats.turns} 轮
      </span>
      <span aria-hidden="true" className="opacity-50">
        ·
      </span>
      <span className={`font-mono ${dim(stats.llmMs === 0)}`}>
        LLM {formatDuration(stats.llmMs)}
      </span>
      <span aria-hidden="true" className="opacity-50">
        ·
      </span>
      <span className={`font-mono ${dim(stats.toolMs === 0)}`}>
        工具 {formatDuration(stats.toolMs)}
      </span>
    </span>
  );
});
