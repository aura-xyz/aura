/**
 * Work 模式的本地文档附件模型（v0.9.0 第一阶段）。
 *
 * 解析在 Rust 侧完成（`parse_document`），这里只负责前端状态形状与
 * 「把已解析内容拼进发送消息」的纯函数，便于单测与跨组件复用。
 */

/** 支持的文档扩展名（小写，不含点）。 */
export const DOC_EXTENSIONS = ["txt", "md", "markdown", "docx", "xlsx", "pdf"] as const;

/** 文件选择器的扩展名过滤列表（不带点，供 dialog `filters.extensions` 使用）。 */
export const DOC_PICKER_EXTENSIONS = [...DOC_EXTENSIONS];

export type DocStatus = "parsing" | "ready" | "error";

export interface DocAttachment {
  /** 本地稳定 id（前端生成，用于增删与异步解析回填） */
  id: string;
  /** 绝对路径（文件选择器/系统拖入所得） */
  path: string;
  /** 文件名（不含目录） */
  name: string;
  /** 字节大小（解析成功后回填） */
  size?: number;
  status: DocStatus;
  /** 文档类型：text / markdown / docx / xlsx / pdf */
  kind?: string;
  /** 提取正文（已截断） */
  text?: string;
  /** 表格转出的 Markdown（xlsx） */
  tables?: string;
  /** 正文或表格是否被截断 */
  truncated?: boolean;
  /** 截断前字符总数 */
  originalChars?: number;
  /** 解析失败原因 */
  error?: string;
}

/** 未输入问题、仅附文档时的默认提问。 */
export const DEFAULT_DOC_QUESTION = "请阅读并总结以上文档内容，提炼要点。";

/**
 * 发送时注入上下文的附件总字符预算（v0.10.0 第 2 批）。
 *
 * 单个文档已由后端截断到约 12000 字；多附件叠加仍可能挤占 64K 模型上下文，
 * 这里按总预算再做一次兜底裁剪，优先保留前面的文档与用户问题。
 */
export const MAX_DOC_CONTEXT_CHARS = 24_000;

const CONTEXT_CUT_MARKER = "\n（附件内容总长超出上下文上限，后续内容已省略）";

function charLength(text: string): number {
  return Array.from(text).length;
}

function takeChars(text: string, max: number): string {
  if (max <= 0) return "";
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** 取路径最后一段作为显示名（兼容 Windows 与 POSIX 分隔符）。 */
export function basenameOf(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** 是否属于支持的办公文档扩展名。 */
export function isDocPath(path: string): boolean {
  const clean = path.trim().split(/[?#]/)[0] ?? "";
  const idx = clean.lastIndexOf(".");
  if (idx < 0) return false;
  const ext = clean.slice(idx + 1).toLowerCase();
  return (DOC_EXTENSIONS as readonly string[]).includes(ext);
}

/** 文件大小的人类可读展示。 */
export function formatDocSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 文档类型展示名。 */
export function docKindLabel(kind?: string): string {
  switch (kind) {
    case "text":
      return "文本";
    case "markdown":
      return "Markdown";
    case "docx":
      return "Word";
    case "xlsx":
      return "Excel";
    case "pdf":
      return "PDF";
    default:
      return kind ? kind.toUpperCase() : "文档";
  }
}

/** 是否有可发送的已解析文档。 */
export function hasReadyDoc(docs: DocAttachment[]): boolean {
  return docs.some(
    (d) => d.status === "ready" && Boolean(d.text?.trim() || d.tables?.trim()),
  );
}

/**
 * 把附件上下文拼进发送消息正文。
 *
 * - 只计入 `ready` 且有正文/表格的文档；
 * - 每个文档带标题行（文件名 + 类型），表格（Markdown）附在正文之后；
 * - 截断的文档追加提示，避免模型误以为拿到了全文；
 * - 用户未输入文字时给默认总结指令。
 */
export function formatDocumentContext(docs: DocAttachment[], question: string): string {
  const ready = docs.filter(
    (d) => d.status === "ready" && Boolean(d.text?.trim() || d.tables?.trim()),
  );
  const q = question.trim();
  if (ready.length === 0) return q;

  const blocks: string[] = [];
  let used = 0;
  let exhausted = false;
  for (let i = 0; i < ready.length; i++) {
    const d = ready[i];
    const head = `【文档附件 ${i + 1}/${ready.length}：${d.name}（${docKindLabel(d.kind)}）】`;
    const pieces: string[] = [];
    if (d.text?.trim()) pieces.push(d.text.trim());
    if (d.tables?.trim()) pieces.push(d.tables.trim());
    let body = pieces.join("\n\n");
    if (d.truncated) {
      body += "\n（内容过长已截断，仅包含前面部分）";
    }
    const block = `${head}\n${body}`;
    if (exhausted) continue;

    const separator = blocks.length > 0 ? 2 : 0; // "\n\n"
    const remaining = MAX_DOC_CONTEXT_CHARS - used - separator;
    if (remaining <= 0) {
      exhausted = true;
      continue;
    }
    const blockLen = charLength(block);
    if (blockLen <= remaining) {
      blocks.push(block);
      used += separator + blockLen;
      continue;
    }
    // 当前文档只放得下一部分：优先保留正文并附加统一上限说明
    const markerLen = charLength(CONTEXT_CUT_MARKER);
    const keep = Math.max(0, remaining - markerLen);
    if (keep > 0) {
      blocks.push(`${takeChars(block, keep)}${CONTEXT_CUT_MARKER}`);
    } else if (blocks.length > 0) {
      blocks[blocks.length - 1] += CONTEXT_CUT_MARKER;
    }
    used = MAX_DOC_CONTEXT_CHARS;
    exhausted = true;
  }
  let attachmentBlock = blocks.join("\n\n");
  if (exhausted && !attachmentBlock.includes(CONTEXT_CUT_MARKER)) {
    attachmentBlock += CONTEXT_CUT_MARKER;
  }
  if (!q) return `${attachmentBlock}\n\n${DEFAULT_DOC_QUESTION}`;
  return `${attachmentBlock}\n\n用户的问题：\n${q}`;
}
