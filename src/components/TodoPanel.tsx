import { useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { displayOrder, doneCount, type Todo, type TodoStatus } from "../lib/todo";

/** 折叠状态存 localStorage：跨会话共享一个偏好，符合侧边栏自身的既有做法。 */
const COLLAPSE_KEY = "aura-todo-collapsed";

interface Props {
  todos: Todo[];
  onDeleteStep?: (id: string) => void;
  /** 手动勾选/回退。模型不更新状态时的兜底 */
  onToggleStep?: (id: string, next: TodoStatus) => void;
  /** 手动新增步骤 */
  onAddStep?: (title: string) => void;
  /** 上移 / 下移步骤 */
  onMoveStep?: (id: string, dir: "up" | "down") => void;
  /** 重新执行：把步骤状态重置为待执行 */
  onRestartStep?: (id: string) => void;
}

function StatusIcon({ status }: { status: TodoStatus }) {
  if (status === "done") {
    return <Check size={12} className="text-primary-500" aria-hidden />;
  }
  if (status === "in_progress") {
    return <Loader2 size={12} className="animate-spin text-primary-500" aria-hidden />;
  }
  return <span className="block size-3 rounded-full border border-default" aria-hidden />;
}

function statusLabel(status: TodoStatus): string {
  if (status === "done") return "已完成";
  if (status === "in_progress") return "进行中";
  return "待执行";
}

/**
 * 点击后的下一个状态：未开始→进行中，进行中→已完成，已完成→未开始。
 *
 * 做成三态循环而非「勾选框」：面板宽度有限，循环切换不占额外一行，
 * 且「进行中」这个中间态在执行模式下确实有独立含义。
 */
function nextStatus(status: TodoStatus): TodoStatus {
  if (status === "pending") return "in_progress";
  if (status === "in_progress") return "done";
  return "pending";
}

/**
 * 侧边栏任务清单面板。
 *
 * 放在侧边栏而非对话流有两个实际原因：
 * 一是长任务不用向上翻找；二是 `<todo_update>` 事件会在流式输出中途
 * 插入对话流，store 的 mergeText 只在「最后一个 block 是 text」时合并，
 * 插在中间会切断 Markdown 段落。放侧边栏从根上规避了这个既有问题。
 */
export default function TodoPanel({
  todos,
  onDeleteStep,
  onToggleStep,
  onAddStep,
  onMoveStep,
  onRestartStep,
}: Props) {
  // 自管理折叠态：做成受控 prop 却没有任何父组件管理它，
  // 等于把状态管理责任推给每个调用方，得不到好处
  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem(COLLAPSE_KEY) === "1",
  );
  const [draft, setDraft] = useState("");

  function toggleCollapsed() {
    setCollapsed((v) => {
      localStorage.setItem(COLLAPSE_KEY, v ? "0" : "1");
      return !v;
    });
  }

  function submitDraft() {
    const text = draft.trim();
    if (!text || !onAddStep) return;
    onAddStep(text);
    setDraft("");
  }

  const ordered = useMemo(() => displayOrder(todos), [todos]);
  const done = doneCount(todos);
  const percent = todos.length === 0 ? 0 : Math.round((done / todos.length) * 100);

  if (todos.length === 0) return null;

  return (
    <section
      aria-label="任务清单"
      className="mx-3 mb-3 rounded-card border border-default bg-elevated"
    >
      <button
        type="button"
        onClick={toggleCollapsed}
        aria-expanded={!collapsed}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        {collapsed ? (
          <ChevronRight size={13} className="text-secondary" aria-hidden />
        ) : (
          <ChevronDown size={13} className="text-secondary" aria-hidden />
        )}
        <span className="text-xs font-medium">任务清单</span>
        {/* 60px 微进度条：数字之外给一眼可读的进度，不占额外一行 */}
        <span className="ml-auto flex items-center gap-1.5">
          <span
            role="progressbar"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="任务进度"
            className="h-1 w-[60px] overflow-hidden rounded-full bg-subtle"
          >
            <span
              className="block h-full rounded-full bg-primary-500 transition-[width] duration-300"
              style={{ width: `${percent}%` }}
            />
          </span>
          <span className="text-xs text-secondary tabular-nums">
            {done}/{todos.length}
          </span>
        </span>
      </button>

      {!collapsed && (
        <div className="px-3 pb-3">
          <ol className="flex flex-col gap-1.5">
            {ordered.map((t, i) => (
              <li
                key={t.id}
                className={[
                  "group flex items-start gap-2 rounded-md px-1.5 py-1 text-sm leading-snug transition-colors",
                  t.status === "in_progress"
                    ? "bg-subtle text-primary"
                    : "text-secondary",
                ].join(" ")}
              >
                {/* 进行中的项左侧加 2px 品牌竖线，与侧栏会话选中线同语言 */}
                {t.status === "in_progress" && (
                  <span
                    aria-hidden="true"
                    className="mt-1 h-3.5 w-0.5 shrink-0 rounded-full bg-primary-500"
                  />
                )}
                <button
                  type="button"
                  aria-label={`步骤状态：${statusLabel(t.status)}`}
                  onClick={onToggleStep ? () => onToggleStep(t.id, nextStatus(t.status)) : undefined}
                  disabled={!onToggleStep}
                  className="mt-0.5 shrink-0 transition-transform disabled:cursor-default enabled:hover:scale-110"
                >
                  <StatusIcon status={t.status} />
                </button>
                <span className="min-w-0 flex-1">
                  <span
                    className={
                      t.status === "done"
                        ? "break-words line-through"
                        : "break-words"
                    }
                  >
                    {t.title}
                  </span>
                  <span className="sr-only">（{statusLabel(t.status)}）</span>
                </span>
                {(onMoveStep || onRestartStep || onDeleteStep) && (
                  <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                    {onMoveStep && (
                      <>
                        <button
                          type="button"
                          aria-label={`上移步骤：${t.title}`}
                          disabled={i === 0}
                          onClick={() => onMoveStep(t.id, "up")}
                          className="rounded p-0.5 text-secondary transition-colors hover:text-primary disabled:opacity-30"
                        >
                          <ArrowUp size={11} aria-hidden />
                        </button>
                        <button
                          type="button"
                          aria-label={`下移步骤：${t.title}`}
                          disabled={i === ordered.length - 1}
                          onClick={() => onMoveStep(t.id, "down")}
                          className="rounded p-0.5 text-secondary transition-colors hover:text-primary disabled:opacity-30"
                        >
                          <ArrowDown size={11} aria-hidden />
                        </button>
                      </>
                    )}
                    {onRestartStep && t.status !== "pending" && (
                      <button
                        type="button"
                        aria-label={`重新执行：${t.title}`}
                        onClick={() => onRestartStep(t.id)}
                        className="rounded p-0.5 text-secondary transition-colors hover:text-primary"
                      >
                        <RotateCcw size={11} aria-hidden />
                      </button>
                    )}
                    {onDeleteStep && (
                      <button
                        type="button"
                        aria-label={`删除步骤：${t.title}`}
                        onClick={() => onDeleteStep(t.id)}
                        className="rounded p-0.5 text-secondary transition-colors hover:text-danger"
                      >
                        <Trash2 size={11} aria-hidden />
                      </button>
                    )}
                  </span>
                )}
              </li>
            ))}
          </ol>

          {onAddStep && (
            <div className="mt-2 flex items-center gap-1">
              <input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submitDraft();
                  }
                }}
                placeholder="添加步骤"
                aria-label="添加步骤"
                className="min-w-0 flex-1 rounded-md border border-default bg-transparent px-2 py-1 text-xs outline-none transition-colors placeholder:text-secondary focus:border-primary-500/45"
              />
              <button
                type="button"
                aria-label="新增步骤"
                onClick={submitDraft}
                disabled={!draft.trim()}
                className="shrink-0 rounded-md border border-default p-1 text-secondary transition-colors hover:border-primary-500/45 hover:text-primary-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Plus size={11} aria-hidden />
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}