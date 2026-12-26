/**
 * Work · 网页研究面板（v0.9.0 P4）。
 *
 * 展示浏览器「摘录到网页研究」保存的笔记（按会话持久化）：
 * 可附加到对话、整理成文档（插入指令）、加入任务清单或删除。
 */
import { useEffect, useState } from "react";
import {
  ExternalLink,
  FileText,
  ListTodo,
  NotebookPen,
  Paperclip,
  Trash2,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useStore } from "../store";
import {
  buildResearchDocPrompt,
  deleteResearchNote,
  loadResearchNotes,
  subscribeResearchNotes,
  type ResearchNote,
} from "../lib/researchNotes";
import { formatWebReference } from "../lib/workbenchComposer";
import { notify } from "../lib/notices";

interface Props {
  sessionId: string;
  onInsertInput?: (text: string) => void;
  onOpenBrowser?: () => void;
  onOpenDocs?: () => void;
}

function shortTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function ResearchPanel({
  sessionId,
  onInsertInput,
  onOpenBrowser,
  onOpenDocs,
}: Props) {
  const { addTodoStep } = useStore();
  const [notes, setNotes] = useState<ResearchNote[]>(() =>
    loadResearchNotes(sessionId),
  );

  useEffect(() => {
    setNotes(loadResearchNotes(sessionId));
    return subscribeResearchNotes(() => {
      setNotes(loadResearchNotes(sessionId));
    });
  }, [sessionId]);

  function attachNote(note: ResearchNote) {
    if (!onInsertInput) {
      notify("error", "当前面板未连接输入框");
      return;
    }
    const text = formatWebReference({
      title: note.title,
      url: note.url,
      excerpt: note.excerpt,
    });
    if (!text) return;
    onInsertInput(text);
    notify("ok", "已附加到输入框");
  }

  function makeDoc(list: ResearchNote[]) {
    if (!onInsertInput) {
      notify("error", "当前面板未连接输入框");
      return;
    }
    const prompt = buildResearchDocPrompt(list);
    if (!prompt) return;
    onInsertInput(prompt);
    notify("ok", "已插入整理文档指令");
  }

  function addToTodo(note: ResearchNote) {
    addTodoStep(`研究：${note.title}`);
    notify("ok", "已加入任务清单");
  }

  function remove(note: ResearchNote) {
    deleteResearchNote(sessionId, note.id);
  }

  const toolBtn =
    "flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-secondary transition-colors hover:bg-subtle hover:text-primary disabled:opacity-40";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-subtle px-2">
        <NotebookPen size={14} className="shrink-0 text-primary-500" aria-hidden />
        <span className="text-xs font-medium text-primary">网页研究</span>
        <span className="text-xs tabular-nums text-tertiary">{notes.length}</span>
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => makeDoc(notes)}
            disabled={notes.length === 0 || !onInsertInput}
            aria-label="整理全部为文档"
            title="把全部笔记整理成文档"
            className={toolBtn}
          >
            <FileText size={12} aria-hidden />
            整理
          </button>
          {onOpenBrowser && (
            <button
              type="button"
              onClick={onOpenBrowser}
              aria-label="打开浏览器"
              title="打开浏览器继续摘录"
              className={toolBtn}
            >
              <ExternalLink size={12} aria-hidden />
              浏览
            </button>
          )}
        </span>
      </div>

      {notes.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-5 py-8 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary-50 text-primary-500">
            <NotebookPen size={20} aria-hidden />
          </div>
          <p className="text-sm font-medium text-primary">还没有研究笔记</p>
          <p className="max-w-[250px] text-sm leading-relaxed text-secondary">
            在内置浏览器点「附加当前页」，或右键页面选择「附加当前页 / 附加选中文本到对话」；摘录到网页研究的要点会汇总在这里。
          </p>
          {onOpenBrowser && (
            <button
              type="button"
              onClick={onOpenBrowser}
              className="mt-1 flex items-center gap-1.5 rounded-md bg-primary-500 px-2.5 py-1.5 text-xs font-medium text-inverse transition-colors hover:bg-primary-600"
            >
              <ExternalLink size={12} aria-hidden />
              打开浏览器
            </button>
          )}
        </div>
      ) : (
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <ul className="flex flex-col gap-1.5">
            {notes.map((note) => (
              <li
                key={note.id}
                className="group rounded-lg border border-subtle bg-elevated px-2.5 py-2"
              >
                <div className="flex items-start gap-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-primary" title={note.title}>
                      {note.title}
                    </p>
                    <button
                      type="button"
                      onClick={() =>
                        void openUrl(note.url).catch(() =>
                          notify("error", "无法打开链接"),
                        )
                      }
                      title={note.url}
                      className="mt-0.5 flex max-w-full items-center gap-1 text-left font-mono text-xs text-primary-500 hover:underline"
                    >
                      <span className="min-w-0 truncate">{note.url}</span>
                      <ExternalLink size={10} className="shrink-0" aria-hidden />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => remove(note)}
                    aria-label={`删除笔记：${note.title}`}
                    title="删除笔记"
                    className="shrink-0 rounded p-0.5 text-tertiary opacity-0 transition-opacity hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
                  >
                    <Trash2 size={12} aria-hidden />
                  </button>
                </div>
                {note.excerpt && (
                  <p className="mt-1.5 line-clamp-4 whitespace-pre-wrap break-words text-sm leading-relaxed text-secondary">
                    {note.excerpt}
                  </p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => attachNote(note)}
                    aria-label={`附加到对话：${note.title}`}
                    className="flex items-center gap-1 rounded-md border border-default px-1.5 py-0.5 text-xs text-secondary transition-colors hover:bg-subtle hover:text-primary"
                  >
                    <Paperclip size={10} aria-hidden />
                    附加
                  </button>
                  <button
                    type="button"
                    onClick={() => makeDoc([note])}
                    aria-label={`整理成文档：${note.title}`}
                    className="flex items-center gap-1 rounded-md border border-default px-1.5 py-0.5 text-xs text-secondary transition-colors hover:bg-subtle hover:text-primary"
                  >
                    <FileText size={10} aria-hidden />
                    整理成文档
                  </button>
                  <button
                    type="button"
                    onClick={() => addToTodo(note)}
                    aria-label={`加入任务：${note.title}`}
                    className="flex items-center gap-1 rounded-md border border-default px-1.5 py-0.5 text-xs text-secondary transition-colors hover:bg-subtle hover:text-primary"
                  >
                    <ListTodo size={10} aria-hidden />
                    加入任务
                  </button>
                  {note.createdAt > 0 && (
                    <span className="ml-auto text-[10px] tabular-nums text-tertiary">
                      {shortTime(note.createdAt)}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {onOpenDocs && (
            <p className="px-1 pt-2 text-center text-sm text-tertiary">
              整理后的文档可在
              <button
                type="button"
                onClick={onOpenDocs}
                className="mx-0.5 text-primary-500 hover:underline"
              >
                文档产物
              </button>
              查看
            </p>
          )}
        </div>
      )}
    </div>
  );
}
