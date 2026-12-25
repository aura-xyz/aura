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

/** 片段总耗时：只累计有 durationMs 的条目；全缺省时返回 undefined（不画假耗时） */
export function toolCallDurationMs(blocks: Block[]): number | undefined {
  let total = 0;
  let seen = false;
  for (const b of blocks) {
    if (typeof b.durationMs === "number") {
      total += b.durationMs;
      seen = true;
    }
  }
  return seen ? total : undefined;
}

export type ActionKind =
  | "read"
  | "list"
  | "write"
  | "edit"
  | "exec"
  | "search"
  | "parse"
  | "skill"
  | "mcp"
  | "other";

export interface ActionDisplay {
  kind: ActionKind;
  /** 动作词（sans） */
  verb: string;
  /** 目标：文件名/命令/查询词（mono 展示）；未知动作时为空串 */
  target: string;
}

/**
 * 后端 action label → 展示用的「动作词 + 目标」。
 *
 * 后端 label 形如 `Read a.ts` / `Exec 'npm test'` / `Write x`；
 * 前端统一转中文动作词，目标保留原文（文件名/命令用 mono）。
 * 无法识别的文案整段作为 verb 展示，不丢信息。
 */
export function actionDisplay(text: string): ActionDisplay {
  const raw = (text ?? "").trim();
  const prefix = (p: string) => raw.slice(p.length).trim();

  if (/^Read\s+/i.test(raw)) {
    const target = prefix("Read");
    const directory = target === "/" || target.endsWith("/");
    return {
      kind: directory ? "list" : "read",
      verb: directory ? "查看目录" : "查看文件",
      target,
    };
  }
  if (/^Write\s+/i.test(raw)) {
    return { kind: "write", verb: "写入文件", target: prefix("Write") };
  }
  if (/^Edit\s+/i.test(raw)) {
    return { kind: "edit", verb: "编辑文件", target: prefix("Edit") };
  }
  if (/^Search\s+/i.test(raw)) {
    let target = prefix("Search");
    const quoted = /^'([^']*)'$/.exec(target);
    if (quoted) target = quoted[1];
    return { kind: "search", verb: "搜索", target };
  }
  if (/^Exec\s+/i.test(raw)) {
    let target = prefix("Exec");
    const quoted = /^'([^']*)'(.*)$/.exec(target);
    if (quoted) target = `${quoted[1]}${quoted[2]}`;
    return { kind: "exec", verb: "执行命令", target };
  }
  if (/^Parse\s+/i.test(raw)) {
    return { kind: "parse", verb: "解析文档", target: prefix("Parse") };
  }
  if (/^Load\s+skill\b/i.test(raw)) {
    const target = raw.replace(/^Load\s+skill\s*/i, "").trim();
    return { kind: "skill", verb: "加载技能", target };
  }
  if (/^MCP\s+/i.test(raw)) {
    return { kind: "mcp", verb: "调用 MCP", target: prefix("MCP") };
  }
  return { kind: "other", verb: raw, target: "" };
}
