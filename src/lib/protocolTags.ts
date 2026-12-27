/**
 * 协议标签剥离（渲染层兜底）。
 *
 * 后端 parser/runner 已经不会把 `<tool>` / `<todo_plan>` / `<answer>` 等
 * 协议标签当正文流给前端；但历史会话可能落库的是旧版本原文，模型偶尔
 * 也会在正文里回显闭合标签。这里在展示前再剥一遍，规则与 Rust
 * `strip_protocol_tags` 保持一致：
 * - `<answer>` / `</answer>`：只剥标签，保留包裹的正文
 * - `<tool>` / `<todo_plan>` / `<todo_update>` / `think`：连同内容整体跳过
 * - 尾部半截标签（如断流后只剩 `<answer`）：丢弃，不吞前文
 * - 大小写 / 标签内空白容错（`<ANSWER >`、`</ answer>`）
 * - 未知标签与普通 `<`（如 `1 < 2`）原样保留
 */
const PROTOCOL_TAG_NAMES = ["tool", "answer", "todo_plan", "todo_update", "think"];

function normalizeTagText(tag: string): string {
  return tag.replace(/\s+/g, "").toLowerCase();
}

/** 在 `after` 中找 `closer`（已归一化），返回匹配结束位置（`>` 之后的下标） */
function findCloseTagEnd(after: string, closer: string): number | null {
  for (let i = 0; i < after.length; i++) {
    if (after[i] !== "<") continue;
    const end = after.indexOf(">", i);
    if (end === -1) return null;
    if (normalizeTagText(after.slice(i, end + 1)) === closer) return end + 1;
    i = end;
  }
  return null;
}

export function stripProtocolTags(raw: string): string {
  if (!raw.includes("<")) return raw;
  let out = "";
  let rest = raw;
  while (true) {
    const start = rest.indexOf("<");
    if (start === -1) {
      out += rest;
      break;
    }
    out += rest.slice(0, start);
    const tail = rest.slice(start);
    const end = tail.indexOf(">");
    if (end === -1) {
      // 尾部没有 `>`：只有像协议标签前缀（如只剩 `<answer`）才丢弃，
      // 普通文本里的 `<`（如数学式）照原样保留
      const norm = normalizeTagText(tail);
      const looksLikeTag = PROTOCOL_TAG_NAMES.some((name) => `<${name}`.startsWith(norm));
      if (!looksLikeTag) out += tail;
      break;
    }
    const tag = tail.slice(0, end + 1);
    const norm = normalizeTagText(tag);
    const name = norm.startsWith("</")
      ? norm.slice(2, -1)
      : norm.slice(1, -1);
    if (PROTOCOL_TAG_NAMES.includes(name)) {
      const after = tail.slice(end + 1);
      if (norm.startsWith("</")) {
        // 闭合标签本身不展示
        out += "\n";
        rest = after;
        continue;
      }
      if (name === "answer") {
        // `<answer>` 是正文包裹标签：只剥标签、保留内容
        rest = after;
        continue;
      }
      // tool / todo_* / think：连同内容与闭合标签一起跳过
      const closer = `</${name}>`;
      const closeEnd = findCloseTagEnd(after, closer);
      if (closeEnd !== null) {
        out += "\n";
        rest = after.slice(closeEnd);
        continue;
      }
      rest = "";
      break;
    }
    // 未知标签（例如 Markdown 里的 `<kbd>`）原样保留
    out += tag;
    rest = tail.slice(end + 1);
  }
  return out;
}
