/**
 * Work · 网页研究笔记（v0.9.0 P4）。
 *
 * 浏览器摘录 → 研究面板列表 → 附加到对话 / 整理成文档 / 加入任务。
 * 按会话存在 localStorage，模块级缓存 + 订阅让浏览器与research面板同步刷新。
 */

export interface ResearchNote {
  id: string;
  title: string;
  url: string;
  excerpt: string;
  createdAt: number;
}

const STORAGE_KEY = "aura.research.notes.v1";
const MAX_NOTES_PER_SESSION = 100;

type Store = Record<string, ResearchNote[]>;

let cache: Store | null = null;
const listeners = new Set<() => void>();

function readStore(): Store {
  if (cache) return cache;
  cache = {};
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          for (const [sid, list] of Object.entries(parsed as Store)) {
            if (Array.isArray(list)) {
              cache[sid] = list.filter(
                (n): n is ResearchNote =>
                  !!n &&
                  typeof n === "object" &&
                  typeof (n as ResearchNote).id === "string" &&
                  typeof (n as ResearchNote).url === "string",
              );
            }
          }
        }
      }
    }
  } catch {
    cache = {};
  }
  return cache;
}

function commit(next: Store): void {
  cache = next;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // 存不下时保留内存态
  }
  for (const fn of listeners) fn();
}

function newId(): string {
  try {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
      return crypto.randomUUID();
    }
  } catch {
    // 回退
  }
  return `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function subscribeResearchNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function loadResearchNotes(sessionId: string): ResearchNote[] {
  return readStore()[sessionId] ?? EMPTY_NOTES;
}

const EMPTY_NOTES: ResearchNote[] = [];

export function addResearchNote(
  sessionId: string,
  input: { title?: string; url: string; excerpt?: string },
): ResearchNote | null {
  const url = input.url.trim();
  if (!url) return null;
  const title = input.title?.trim() || url;
  const excerpt = input.excerpt?.trim() ?? "";
  const all = readStore();
  const existing = all[sessionId] ?? [];
  const dup = existing.find(
    (n) => n.url === url && n.excerpt === excerpt && n.title === title,
  );
  if (dup) return dup;
  const note: ResearchNote = {
    id: newId(),
    title,
    url,
    excerpt,
    createdAt: Date.now(),
  };
  const next = [note, ...existing].slice(0, MAX_NOTES_PER_SESSION);
  commit({ ...all, [sessionId]: next });
  return note;
}

export function deleteResearchNote(sessionId: string, id: string): void {
  const all = readStore();
  const existing = all[sessionId] ?? [];
  const next = existing.filter((n) => n.id !== id);
  if (next.length === existing.length) return;
  commit({ ...all, [sessionId]: next });
}

/** 把笔记列表格式化成可插入对话 / 整理成文档的 Markdown。 */
export function formatResearchNotes(notes: ResearchNote[]): string {
  return notes
    .map((n) => {
      const head = `## ${n.title}`;
      const url = `来源：${n.url}`;
      return n.excerpt ? `${head}\n${url}\n\n> ${n.excerpt.replace(/\n/g, "\n> ")}` : `${head}\n${url}`;
    })
    .join("\n\n");
}

/** 生成「整理成文档」的指令文本。 */
export function buildResearchDocPrompt(notes: ResearchNote[]): string {
  const body = formatResearchNotes(notes);
  if (!body) return "";
  return `请根据以下网页研究笔记整理成一份结构清晰的文档，包含要点摘要与来源链接：\n\n${body}`;
}

/** 仅测试使用：清空内存缓存。 */
export function __resetResearchNotes(): void {
  cache = null;
  listeners.clear();
}
