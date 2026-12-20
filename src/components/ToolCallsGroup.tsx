/**
 * 工具调用折叠组（v0.8.2 / v0.9.0 接入 ToolCallCard）。
 *
 * 一轮里模型连调十几个工具时，ActionRow 逐条平铺会把正文彻底淹没。
 * 这里把相邻工具调用收进一个折叠块：出答案是默认折叠，用户可随时展开查看；
 * 仍在调用中（后面还没有正文）时保持展开，方便实时看进度。
 *
 * 记忆用户选择：手动展开/折叠后尊重用户，不被流式过程中后续块的到达重置。
 */
import { memo, useEffect, useState } from "react";
import { Wrench } from "lucide-react";
import type { Block } from "../store";
import { toolCallStats } from "../lib/toolCalls";
import { ActionRow } from "./ActionRow";
import ToolCallCard from "./ui/ToolCallCard";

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
    <ToolCallCard
      testId="tool-calls-group"
      expanded={expanded}
      onToggle={toggle}
      toggleLabel={expanded ? "折叠工具调用" : "展开工具调用"}
      icon={<Wrench size={14} />}
      title={`${total} 项工具调用`}
      meta={
        <>
          {failed > 0 && (
            <span className="text-xs text-danger">{failed} 项失败</span>
          )}
          <span>{expanded ? "收起" : "展开"}</span>
        </>
      }
    >
      <div className="flex flex-col gap-0.5">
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
    </ToolCallCard>
  );
});
