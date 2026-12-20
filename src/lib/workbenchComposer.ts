/**
 * 工作台 → 输入框的上下文附加格式（v0.9.0）。
 *
 * 统一把文件路径、代码引用、终端输出、网页 URL / 摘要格式化成可读文本，
 * 由 `insertIntoInput` 追加到输入框草稿里；不改会话消息结构。
 */

export function formatFileAttachment(paths: string[]): string {
  const clean = paths.map((p) => p.trim()).filter(Boolean);
  if (clean.length === 0) return "";
  return clean.map((p) => `@${p}`).join(" ");
}

export function formatCodeQuote(input: {
  path: string;
  content: string;
  line?: number;
}): string {
  const body = input.content.replace(/\s+$/u, "");
  if (!body) return "";
  const where = input.line ? `${input.path}:${input.line}` : input.path;
  const ticks = body.includes("```") ? "````" : "```";
  return `${ticks}\n// 引用自 ${where}\n${body}\n${ticks}`;
}

export function formatTerminalSelection(input: {
  terminalName?: string;
  content: string;
}): string {
  const body = input.content.replace(/\s+$/u, "");
  if (!body) return "";
  const title = input.terminalName ? `终端输出（${input.terminalName}）` : "终端输出";
  return `\`\`\`text\n# ${title}\n${body}\n\`\`\``;
}

export function formatWebReference(input: {
  title?: string;
  url: string;
  excerpt?: string;
}): string {
  const url = input.url.trim();
  if (!url) return "";
  const title = input.title?.trim() || url;
  const head = `[${title}](${url})`;
  const excerpt = input.excerpt?.trim();
  return excerpt ? `${head}\n> ${excerpt.replace(/\n/g, "\n> ")}` : head;
}

export function formatTaskList(
  todos: { title: string; status: string }[],
): string {
  if (!todos.length) return "";
  const mark = (s: string) =>
    s === "done" ? "[x]" : s === "in_progress" ? "[~]" : "[ ]";
  return todos.map((t, i) => `${i + 1}. ${mark(t.status)} ${t.title}`).join("\n");
}
