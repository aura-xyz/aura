/**
 * 工具调用折叠组（v0.8.2）。
 *
 * 一轮里模型连调十几个工具时，ActionRow 逐条平铺会把正文彻底淹没。
 * 这里把相邻工具调用收进一个折叠块：出答案是默认折叠，用户可随时展开查看；
 * 仍在调用中（后面还没有正文）时保持展开，方便实时看进度。
 *
 * 记忆用户选择：手动展开/折叠后尊重用户，不被流式过程中后续块的到达重置。
 */
import { memo, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Wrench } from "lucide-react";
import type { Block } from "../store";
import { toolCallStats } from "../lib/toolCalls";
import { ActionRow } from "./ActionRow";

interface Props {
  blocks: Block[];
  /** 段后已有正文 → 默认折叠 */
  autoCollapse: boolean;
}

export const ToolCallsGroup = memo(function ToolCallsGroup({
  blocks,
  autoCollapse,
}: Props) {
  const [expanded, setExpanded] = useState(!autoCollapse);
  /** 用户是否手动切换过；true 之后不再让 autoCollapse 覆盖 */
  const [manual, setManual] = useState(false);

  // 流式期间 autoCollapse 会从 false 变 true（正文开始到达），
  // 此时若用户没手动干预过，跟随默认折叠把舞台让给正文。
  useEffect(() => {
    if (!manual) setExpanded(!autoCollapse);
  }, [autoCollapse, manual]);

  const { total, failed } = toolCallStats(blocks);
  const toggle = () => {
    setManual(true);
    setExpanded((v) => !v);
  };

  return (
    <div
      className="w-full rounded-tag border border-line bg-surface-sunken/40"
      data-testid="tool-calls-group"
      data-expanded={expanded}
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        aria-label={expanded ? "折叠工具调用" : "展开工具调用"}
        className="flex w-full items-center gap-2 rounded-tag px-3 py-2 text-left transition-colors hover:bg-bubble focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
      >
        {expanded ? (
          <ChevronDown size={13} className="shrink-0 text-subtle" />
        ) : (
          <ChevronRight size={13} className="shrink-0 text-subtle" />
        )}
        <Wrench size={13} className="shrink-0 text-subtle" />
        <span className="text-[12px] font-medium text-subtle">
          {total} 项工具调用
        </span>
        {failed > 0 && (
          <span className="text-[11px] text-danger">{failed} 项失败</span>
        )}
        <span className="ml-auto text-[11px] text-subtle">
          {expanded ? "收起" : "展开"}
        </span>
      </button>

      {expanded && (
        <div className="flex flex-col gap-0.5 border-t border-line px-2.5 py-1.5">
          {blocks.map((b, i) => (
            <ActionRow
              key={i}
              text={b.text}
              ok={b.ok}
              detail={b.detail}
              durationMs={b.durationMs}
              diff={b.diff}
            />
          ))}
        </div>
      )}
    </div>
  );
});
