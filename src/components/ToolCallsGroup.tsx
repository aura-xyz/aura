/**
 * 工具调用折叠组（v0.10.0，WorkBuddy 式无边框文本流）。
 *
 * 一轮里模型连调十几个工具时，ActionRow 逐条平铺会把正文彻底淹没。
 * 这里把相邻工具调用收进一行紧凑摘要：默认折叠，用户可随时展开查看；
 * 仍在调用中（后面还没有正文）时保持展开，方便实时看进度。
 *
 * 视觉：无边框/无卡片/无背景块/无阴影，紧贴正文列；箭头 150ms 旋转，
 * 整行可点击；成功不整行染绿，失败才用 --danger。
 * 记忆用户选择：手动展开/折叠后尊重用户，不被流式过程中后续块的到达重置。
 */
import { memo, useEffect, useState } from "react";
import { Wrench } from "lucide-react";
import type { Block } from "../store";
import {
  actionDisplay,
  toolCallDurationMs,
  toolCallStats,
} from "../lib/toolCalls";
import { ActionGlyph, ActionRow, formatMs } from "./ActionRow";
import ToolCallCard from "./ui/ToolCallCard";

interface Props {
  blocks: Block[];
  /** 段后已有正文 → 默认折叠 */
  autoCollapse: boolean;
}

/** 展开态单次最多铺开的行数；超过后内部折叠，避免长列表淹没正文 */
const EXPANDED_VISIBLE_LIMIT = 6;

export const ToolCallsGroup = memo(function ToolCallsGroup({
  blocks,
  autoCollapse,
}: Props) {
  const [expanded, setExpanded] = useState(!autoCollapse);
  /** 用户是否手动切换过；true 之后不再让 autoCollapse 覆盖 */
  const [manual, setManual] = useState(false);
  /** 展开态超过阈值时是否已点「查看全部」 */
  const [showAll, setShowAll] = useState(false);

  // 流式期间 autoCollapse 会从 false 变 true（正文开始到达），
  // 此时若用户没手动干预过，跟随默认折叠把舞台让给正文。
  useEffect(() => {
    if (!manual) setExpanded(!autoCollapse);
  }, [autoCollapse, manual]);

  const { total, failed } = toolCallStats(blocks);
  const totalMs = toolCallDurationMs(blocks);
  const single = blocks.length === 1 ? actionDisplay(blocks[0].text) : null;
  const toggle = () => {
    setManual(true);
    setExpanded((v) => !v);
  };

  const visible = showAll
    ? blocks
    : blocks.slice(0, EXPANDED_VISIBLE_LIMIT);
  const hiddenCount = blocks.length - visible.length;

  return (
    <ToolCallCard
      testId="tool-calls-group"
      expanded={expanded}
      onToggle={toggle}
      toggleLabel={expanded ? "折叠工具调用" : "展开工具调用"}
      icon={single ? <ActionGlyph kind={single.kind} /> : <Wrench size={14} />}
      title={
        single ? (
          <>
            {single.verb}
            {single.target ? "：" : ""}
            {single.target && (
              <span className="font-mono text-[12.5px]">{single.target}</span>
            )}
          </>
        ) : (
          `${total} 项工具调用`
        )
      }
      meta={
        <>
          {total > 1 && (
            <span className={failed > 0 ? "text-danger" : "text-tertiary"}>
              {failed > 0 ? `${failed} 项失败` : "全部成功"}
            </span>
          )}
          {total === 1 && failed > 0 && (
            <span className="text-danger">1 项失败</span>
          )}
          {totalMs !== undefined && (
            <span className="w-12 text-right font-mono text-xs tabular-nums text-tertiary">
              {formatMs(totalMs)}
            </span>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-0.5">
        {visible.map((b, i) => (
          <ActionRow
            key={i}
            text={b.text}
            ok={b.ok}
            detail={b.detail}
            durationMs={b.durationMs}
            diff={b.diff}
          />
        ))}
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="w-fit py-0.5 text-left text-[13px] text-secondary transition-colors hover:text-primary"
          >
            查看全部（共 {blocks.length} 项）
          </button>
        )}
        {showAll && blocks.length > EXPANDED_VISIBLE_LIMIT && (
          <button
            type="button"
            onClick={() => setShowAll(false)}
            className="w-fit py-0.5 text-left text-[13px] text-tertiary transition-colors hover:text-primary"
          >
            收起
          </button>
        )}
      </div>
    </ToolCallCard>
  );
});
