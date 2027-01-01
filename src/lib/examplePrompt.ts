/**
 * 空状态示例卡片提示词合并（v0.10.0 体验修复）。
 *
 * 多次点击同一张卡不能把提示词一次次叠进输入框：
 * - 输入框为空 → 直接填入；
 * - 已包含同一提示词 → 忽略，保持原内容不变；
 * - 已有其它内容 → 用空行分隔追加，保持用户已写内容不被覆盖。
 */
export function appendExamplePrompt(current: string, prompt: string): string {
  const p = prompt.trim();
  if (!p) return current;
  if (!current.trim()) return p;
  if (current.includes(p)) return current;
  const base = current.replace(/\s+$/, "");
  return `${base}\n\n${p}`;
}

/** 从输入内容中移除某条示例提示词（模式切换清理 / 撤销示例用）。 */
export function removeExamplePrompt(current: string, prompt: string): string {
  const p = prompt.trim();
  if (!p || !current) return current;
  if (!current.includes(p)) return current;
  if (current.trim() === p) return "";
  const blocks = current
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter((b) => b && b !== p);
  if (blocks.length > 0) return blocks.join("\n\n");
  return current.replace(p, "").trim();
}
