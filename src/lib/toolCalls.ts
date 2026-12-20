import type { Block } from "../store";

/**
 * 工具调用的渲染分组（v0.8.2）。
 *
 * 一轮里模型可能连调几十个工具，ActionRow 逐条平铺会把正文彻底淹没。
 * 这里把**相邻的 action 块**聚成一段，交给 ToolCallsGroup 折叠渲染；
 * 非 action 块（正文 / 思考 / 提示 / 错误）各自独立，保持原有顺序。
 */
export type RenderGroup =
  | {
      kind: "toolCalls";
      blocks: Block[];
      /** 段首在原数组中的下标，用作稳定的 React key */
      startIndex: number;
      /** 模型已输出正文时自动折叠 */
      autoCollapse: boolean;
    }
  | { kind: "block"; block: Block; index: number };

/**
 * 模型是否已经输出 `<answer>` 正文。
 *
 * 前端看不到 `<answer>` 标签本身——后端解析后把正文作为 text block 推来。
 * 所以「输出了 answer」等价于「该下标之后存在非空 text 块」。
 * 空 text 块（done 时的占位）不算，否则一轮纯工具调用会被误判为已作答。
 */
export function hasAnswerAfter(blocks: Block[], fromIndex: number): boolean {
  for (let i = fromIndex; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.kind === "text" && b.text.trim() !== "") return true;
  }
  return false;
}

/** 把相邻 action 块聚成一段，其余块逐块保留 */
export function groupBlocks(blocks: Block[]): RenderGroup[] {
  const out: RenderGroup[] = [];
  let i = 0;
  while (i < blocks.length) {
    if (blocks[i].kind !== "action") {
      out.push({ kind: "block", block: blocks[i], index: i });
      i += 1;
      continue;
    }
    const start = i;
    const actions: Block[] = [];
    while (i < blocks.length && blocks[i].kind === "action") {
      actions.push(blocks[i]);
      i += 1;
    }
    out.push({
      kind: "toolCalls",
      blocks: actions,
      startIndex: start,
      autoCollapse: hasAnswerAfter(blocks, i),
    });
  }
  return out;
}

/** 折叠摘要用的统计：失败数由 ok===false 决定（缺省视为成功，兼容旧事件） */
export function toolCallStats(blocks: Block[]): { total: number; failed: number } {
  return {
    total: blocks.length,
    failed: blocks.reduce((n, b) => n + (b.ok === false ? 1 : 0), 0),
  };
}
