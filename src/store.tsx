import { listen } from "@tauri-apps/api/event";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  startTransition,
  type ReactNode,
} from "react";
import {
  getModels,
  getSelectedModel,
  getWorkspace,
  inspectSideEffects,
  loadSessions,
  notify as notifyApi,
  parseDocument,
  removeSession,
  removeWorkspace as removeWorkspaceApi,
  saveSession,
  saveTodos as saveTodosApi,
  sendMessage as sendMessageApi,
  setSelectedModel as setSelectedModelApi,
  setWorkspace,
  stopMessage as stopMessageApi,
  truncateHistory as truncateHistoryApi,
  type ImageRef,
  type ModelInfo,
} from "./lib/api";
import { getAppMode, useAppMode, type AppMode } from "./lib/appMode";
import { basenameOf, isDocPath, type DocAttachment } from "./lib/docAttachments";
import { type Mode } from "./lib/mode";
import {
  keepThroughForResend,
  sliceForResend,
} from "./lib/history";
import {
  archiveCurrent,
  removedAssistant,
  switchVersion,
} from "./lib/versions";
import {
  applyAutoClear,
  isTodoStatus,
  normalizeTodos,
  nextTodoId,
  type Todo,
  type TodoStatus,
} from "./lib/todo";
import { planChunk } from "./lib/streamChunks";
import {
  listedSessionsForMode,
  pickSessionForMode,
  sessionMode,
  sessionsForMode,
  workspacesForMode,
} from "./lib/sessionMode";
import { toStreamFailure, type AppErrorCode } from "./lib/apiError";
import { waterOverflow } from "./lib/contextWater";
import { notifyTaskEvent } from "./lib/notifications";
import { loadStartupView } from "./lib/startup";
import { notify } from "./lib/notices";

// 统一工作区键：反斜杠转 /，并剥离 Windows 扩展路径的 //?/ 前缀，
// 保证与 Rust 侧 canonicalize 后的键一致
const normWs = (p: string) => p.replace(/\\/g, "/").replace(/^\/\/\?\//, "");

export type BlockKind = "text" | "action" | "notice" | "error" | "thinking";

export interface Block {
  kind: BlockKind;
  text: string;
  /** action 块专用：工具名（v0.7.1 起）。便于前端直接识别工具类型而不依赖 label 解析 */
  tool?: string;
  /** action 块专用：工具是否执行成功 */
  ok?: boolean;
  /** action / error 块可折叠的详细输出（命令 stdout/stderr、真实错误原文） */
  detail?: string;
  /** action 块专用：工具调用耗时（毫秒）。后端在工具执行完后才 emit */
  durationMs?: number;
  /** action 块专用：文件修改的前后内容（v0.7.0），用于差异视图 */
  diff?: {
    path: string;
    before: string;
    after: string;
  };
}

/**
 * 一条 assistant 回答的一个版本（v0.7.0）。
 *
 * 重新生成会产生新版本，旧版本保留在这里供切换回看。
 */
export interface AssistantVersion {
  id: string;
  blocks: Block[];
  /** 生成时间（毫秒时间戳） */
  createdAt: number;
}

export type ChatMessage =
  | {
      id: string;
      role: "user";
      content: string;
      /**
       * 图片附件（v0.8.0，C55）。后端多模态就绪前为降级展示：
       * 仅携带 path 引用，消息流按 asset protocol 渲染。
       */
      images?: ImageRef[];
    }
  | {
      id: string;
      role: "assistant";
      /** 当前显示的版本内容 */
      blocks: Block[];
      /**
       * 历史版本（v0.7.0）。
       *
       * **切换版本只改显示，不回滚后端上下文**——上下文始终基于最新版本。
       * 界面必须明确标注这一点，否则用户会以为后续对话是基于他正在看的
       * 那个版本进行的。
       */
      versions?: AssistantVersion[];
      /** 当前显示的是第几个版本（1-based）。缺省表示显示最新 */
      viewingVersion?: number;
      /**
       * 最新版本的内容。切到历史版本时把最新那份挪到这里，
       * 切回来时才能恢复——否则「切走再切回」会把最新版本弄丢。
       */
      latestBlocks?: Block[];
    };

/** 后端上报的一轮真实用量（v0.8.0，替代前端字符数估算）。不落库，重启后重新累计。 */
export interface TurnUsage {
  input: number;
  output: number;
  total: number;
  llmMs: number;
}

export interface Session {
  id: string;
  title: string;
  workspace: string;
  /** 会话绑定的应用模式（v0.10.0）。旧会话 / 测试夹具缺省按 code 处理 */
  mode?: AppMode;
  /** 最近更新时间（Unix 秒）。C51 起后端返回，旧库为 0 */
  updated_at: number;
  messages: ChatMessage[];
  /** 任务清单。旧会话可能没有，按空处理 */
  todos: Todo[];
  /** 最近一轮真实 token 用量；上游不提供时为空 */
  lastUsage?: TurnUsage;
  /**
   * 会话累计用量（v0.8.0）：每个 usage 事件累加一次。
   * `turns` 是事件数（= 完成的轮次），不是单次 LLM 请求数——
   * 一轮里因工具往返可能发起多次请求，后端已合并上报。
   */
  usageTotals?: { input: number; output: number; total: number; turns: number };
  /** 会话内累计 LLM 耗时（毫秒），与工具耗时分开展示 */
  llmMs?: number;
}

/** 一轮生成失败后的可恢复状态（v0.8.1 P12）。 */
export interface StreamFailure {
  sessionId: string;
  kind: "interrupted" | "failed";
  code: AppErrorCode;
  message: string;
  /** 原始错误文本，折叠展示 */
  detail: string;
  retryable: boolean;
  /** 触发本轮的用户消息序号（1-based）与原文，供「重试」回滚重发 */
  userIndex: number;
  text: string;
}

interface State {
  workspaces: string[];
  workspace: string;
  /** 当前视图像素所属的应用模式（会话级隔离，v0.10.0） */
  appMode: AppMode;
  sessions: Session[];
  activeId: string;
  busy: boolean;
  /** 当前失败状态；新一轮发送开始时清空 */
  failure: StreamFailure | null;
  /** 本地模型等待首字的瞬时状态（非历史块，首个内容/结束时清除） */
  waiting: { sessionId: string; text: string } | null;
  models: ModelInfo[];
  selectedModel: string;
  /** 当前会话模式，每次发送时随消息带上 */
  mode: Mode;
  /** 侧作用确认弹窗状态（v0.7.1） */
  sideEffectPrompt: {
    userIndex: number;
    text: string;
    archive: boolean;
    targets: string[];
    execs: number;
  } | null;
}

interface StoreValue extends State {
  activeSession: Session | undefined;
  renamingId: string | null;
  startRename: (id: string) => void;
  cancelRename: () => void;
  renameSession: (id: string, title: string) => void;
  sendMessage: (text: string, images?: ImageRef[]) => Promise<void>;
  /**
   * 回滚到第 userIndex 条用户消息并重新发送 `text`。
   * 「重新生成」与「编辑消息并重跑」共用。
   *
   * options:
   * - archive: 重新生成时归档旧版本，编辑重跑不归档
   * - force: 跳过副作用确认（用户点「仍然重做」）
   */
  resendFrom: (
    userIndex: number,
    text: string,
    options?: { archive?: boolean; force?: boolean },
  ) => Promise<void>;
  /**
   * 重试最近一次流式失败：回滚到最后一条用户消息重新生成（v0.8.1 P12）。
   * 已生成的内容不删，走 resendFrom 的常规副作用预检。
   */
  retryLast: () => Promise<void>;
  /** 收起失败提示，但保留已生成的回答内容。 */
  dismissFailure: () => void;
  /**
   * 切换某条 assistant 消息显示的版本（v0.7.0）。
   * 只改显示，不回滚后端上下文。
   */
  switchMessageVersion: (messageId: string, index: number) => void;
  /**
   * 当前是否处于「编辑某条历史消息」状态。
   * 编辑时把原文放回输入框，用户改完直接发送——不走弹窗。
   */
  editingUserIndex: number | null;
  /** 进入编辑状态时把原文放回输入框；null 表示不在编辑 */
  editPrefill: string | null;
  /** 待插入输入框的文本（null 表示没有）；kind=example 走示例卡片去重合并 */
  inputInsert: { text: string; id: number; kind?: "example" } | null;
  /** 往输入框插入一段文本（拖放文件路径时用；示例卡片传 kind=example） */
  insertIntoInput: (text: string, kind?: "example") => void;
  /** 进入编辑状态（把原文放回输入框） */
  beginEdit: (userIndex: number, text: string) => void;
  /** 退出编辑状态 */
  cancelEdit: () => void;
  /**
   * 提交输入框内容。若处于编辑状态则走「回滚 + 重发」，
   * 否则是普通发送。输入框只需调这一个入口。
   */
  submitMessage: (text: string, images?: ImageRef[]) => Promise<void>;
  /** Work 文档附件草稿（解析中/已解析/失败） */
  docAttachments: DocAttachment[];
  /** 添加本地文档附件：先占位为解析中，再异步调用后端解析回填 */
  addDocAttachments: (paths: string[]) => void;
  removeDocAttachment: (id: string) => void;
  clearDocAttachments: () => void;
  stop: () => Promise<void>;
  switchWorkspace: (path: string) => Promise<void>;
  newSession: () => Promise<void>;
  setSessionWorkspace: (path: string) => Promise<void>;
  selectSession: (id: string) => void;
  openSession: (id: string) => Promise<void>;
  deleteSession: (id: string) => void;
  removeWorkspace: (path: string) => Promise<void>;
  setModel: (id: string) => Promise<void>;
  setMode: (m: Mode) => void;
  deleteTodoStep: (id: string) => void;
  addTodoStep: (title: string) => void;
  setTodoStatus: (id: string, status: TodoStatus) => void;
  /** 上移 / 下移任务步骤（持久化到会话 todos） */
  moveTodoStep: (id: string, dir: "up" | "down") => void;
  refreshModels: () => Promise<void>;
  /** 侧作用确认弹窗状态（v0.7.1） */
  sideEffectPrompt: {
    userIndex: number;
    text: string;
    archive: boolean;
    targets: string[];
    execs: number;
  } | null;
  /** 设置侧作用确认弹窗状态 */
  setSideEffectPrompt: (prompt: {
    userIndex: number;
    text: string;
    archive: boolean;
    targets: string[];
    execs: number;
  } | null) => void;
}

const StoreContext = createContext<StoreValue | null>(null);

interface StreamTarget {
  sessionId: string;
  messageId: string;
  /**
   * 打字机正在写入的 text block 下标。
   *
   * 不能只看「最后一个 block」：模型输出「先说一句」再调工具时，
   * 动作卡片会在文字**还没被打字机消费**时就插入。若打字机届时才发现
   * 末块不是 text，就会新开一块——文字被挤到动作卡片**后面**，
   * 与模型实际输出顺序相反。
   */
  textIndex: number;
}

/**
 * 新建一个尚未落库的会话。
 *
 * `workspace` 默认为空串，表示「还没定在哪个目录工作」。这样的会话不进
 * 侧边栏工作区列表（那里只列出有消息的会话），也不会被 `save_session`
 * 写进库——`purge_empty_sessions` 同样会清理空工作区的行。
 */
function createSession(mode: AppMode = "code", workspace = ""): Session {
  return {
    id: crypto.randomUUID(),
    title: "新对话",
    workspace,
    mode,
    updated_at: 0,
    messages: [],
    todos: [],
  };
}

function deriveTitle(text: string): string {
  const t = text.trim();
  return t.length > 20 ? `${t.slice(0, 20)}…` : t;
}

/** 最后一条 assistant 消息的 id。回滚失败时要把错误挂到它上面。 */
function lastAssistantId(messages: ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") return messages[i].id;
  }
  return undefined;
}

/**
 * 窗口是否在后台（用户看不到）。
 *
 * 用 `document.visibilityState`：窗口最小化或被其它窗口遮住时，
 * WebView 的可见性会变成 hidden。这是浏览器里唯一可靠的判据——
 * 没有「窗口是否被遮住」的 API，而「被遮住」恰恰是最该通知的场景。
 */
function isWindowInBackground(): boolean {
  if (typeof document === "undefined") return false;
  return document.visibilityState === "hidden";
}

/** 取最后一条回复的摘要，用作通知正文。 */
function summarizeReply(messages: ChatMessage[] | undefined): string {
  if (!messages) return "任务已完成";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") {
      const text = m.blocks
        .filter((b) => b.kind === "text")
        .map((b) => (b.kind === "text" ? b.text : ""))
        .join(" ")
        .trim();
      if (text) {
        return text.length > 80 ? `${text.slice(0, 80)}…` : text;
      }
      return "任务已完成";
    }
  }
  return "任务已完成";
}

/**
 * 选定某工作区应激活的会话。
 *
 * 只考虑**有消息**的：空对话只是内存里的草稿，不该把用户从正在看的
 * 对话拽走。sessions 从数据库加载时按 updated_at DESC 排列，故首项最新。
 */
function pickSessionInWorkspace(
  sessions: Session[],
  ws: string,
  mode: AppMode,
): Session | undefined {
  return sessions.find(
    (x) =>
      sessionMode(x) === mode && x.workspace === ws && x.messages.length > 0,
  );
}

/**
 * 把一段文本合并到「打字机当前正在写」的 block 上；该位置还不是 text
 * （尚未写出任何字符，或已被别的 block 占据）就在末尾新建。
 *
 * 返回新的下标：调用方要把它写回 [`StreamTarget.textIndex`]，否则后续
 * 打字机又会去合并到旧位置，文本会跳到 action 卡片前面。
 */
export function appendText(
  blocks: Block[],
  index: number,
  text: string,
): { blocks: Block[]; index: number } {
  const i = Math.min(index, blocks.length);
  const cur = blocks[i];
  if (cur && cur.kind === "text") {
    const next = [...blocks];
    next[i] = { ...cur, text: cur.text + text };
    return { blocks: next, index: i };
  }
  return { blocks: [...blocks, { kind: "text", text }], index: blocks.length };
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [appMode] = useAppMode();
  const [state, setState] = useState<State>({
    workspaces: [],
    workspace: "",
    appMode: getAppMode(),
    sessions: [],
    activeId: "",
    busy: false,
    failure: null,
    waiting: null,
    models: [],
    selectedModel: "",
    mode: "chat",
    sideEffectPrompt: null,
  });

  const stateRef = useRef(state);
  stateRef.current = state;

  /** 首次历史水合完成前，模式切换 effect 不得抢先建草稿（会话尚未加载）。 */
  const hydratedRef = useRef(false);

  const [renamingId, setRenamingId] = useState<string | null>(null);

  // 编辑状态（v0.7.0）：正在编辑第几条用户消息，以及要放回输入框的原文。
  // 单独存一份 ref 是为了让 submitMessage 在 useCallback 依赖稳定的前提下
  // 也能读到最新值——它被 InputArea 直接调用，闭包过期会导致
  // 「编辑了却走普通发送」这种难查的错。
  const [editingUserIndex, setEditingUserIndex] = useState<number | null>(null);
  const [editPrefill, setEditPrefill] = useState<string | null>(null);
  const editingUserIndexRef = useRef<number | null>(null);
  editingUserIndexRef.current = editingUserIndex;

  // 待插入输入框的文本（v0.7.0 拖放用）。
  // 用自增 id 而不是纯字符串：连续插入同一段文本时要能被区分开，
  // 否则 InputArea 的 effect 不会再次触发。
  const [inputInsert, setInputInsert] = useState<{
    text: string;
    id: number;
    kind?: "example";
  } | null>(null);
  const insertSeq = useRef(0);

  // Work 文档附件草稿（v0.9.0）：InputArea 展示附件条，发送时拼进消息上下文。
  const [docAttachments, setDocAttachments] = useState<DocAttachment[]>([]);
  const docAttachmentsRef = useRef<DocAttachment[]>([]);
  const commitDocs = useCallback((next: DocAttachment[]) => {
    docAttachmentsRef.current = next;
    setDocAttachments(next);
  }, []);
  const patchDoc = useCallback((id: string, patch: Partial<DocAttachment>) => {
    const cur = docAttachmentsRef.current;
    if (!cur.some((d) => d.id === id)) return;
    docAttachmentsRef.current = cur.map((d) =>
      d.id === id ? { ...d, ...patch } : d,
    );
    setDocAttachments(docAttachmentsRef.current);
  }, []);
  const addDocAttachments = useCallback(
    (paths: string[]) => {
      const valid = paths.map((p) => p.trim()).filter((p) => p && isDocPath(p));
      if (valid.length === 0) return;
      const cur = docAttachmentsRef.current;
      const known = new Set(
        cur.filter((d) => d.status !== "error").map((d) => d.path),
      );
      const added: DocAttachment[] = [];
      for (const path of valid) {
        if (known.has(path)) continue;
        known.add(path);
        added.push({
          id: crypto.randomUUID(),
          path,
          name: basenameOf(path),
          status: "parsing",
        });
      }
      if (added.length === 0) return;
      commitDocs([...cur, ...added]);
      for (const item of added) {
        parseDocument(item.path)
          .then((doc) => {
            patchDoc(item.id, {
              status: "ready",
              kind: doc.kind,
              size: doc.size,
              text: doc.text,
              tables: doc.tables,
              truncated: doc.meta?.truncated ?? false,
              originalChars: doc.meta?.original_chars,
            });
          })
          .catch((e: unknown) => {
            const msg = e instanceof Error ? e.message : String(e);
            patchDoc(item.id, { status: "error", error: msg });
          });
      }
    },
    [commitDocs, patchDoc],
  );
  const removeDocAttachment = useCallback(
    (id: string) => {
      const cur = docAttachmentsRef.current;
      if (!cur.some((d) => d.id === id)) return;
      commitDocs(cur.filter((d) => d.id !== id));
    },
    [commitDocs],
  );
  const clearDocAttachments = useCallback(() => {
    if (docAttachmentsRef.current.length === 0) return;
    commitDocs([]);
  }, [commitDocs]);

  // 待归档的历史版本（v0.7.0）：「重新生成」时先记下旧回答的 blocks，
  // 等新消息创建时挂上去。用 ref 是因为 sendMessage 与 resendFrom 之间
  // 隔着一次异步调用，闭包传参容易漏。
  const pendingVersionsRef = useRef<AssistantVersion[] | undefined>(undefined);

  // 侧作用确认弹窗状态（v0.7.1）：重做/编辑重跑前检查到写/执行工具时弹出
  // 状态通过 store 的 setState 管理，这里只提供 setter
  const setSideEffectPrompt = useCallback(
    (prompt: {
      userIndex: number;
      text: string;
      archive: boolean;
      targets: string[];
      execs: number;
    } | null) => {
      setState((s) => ({ ...s, sideEffectPrompt: prompt }));
    },
    [],
  );

  const startRename = useCallback((id: string) => setRenamingId(id), []);
  const cancelRename = useCallback(() => setRenamingId(null), []);

  const bufferRef = useRef("");
  const streamRef = useRef<StreamTarget | null>(null);
  const sawErrorRef = useRef(false);
  /** 本轮的触发信息：失败时用来拼出「重试」所需的回滚坐标。 */
  const pendingTurnRef = useRef<{
    sessionId: string;
    userIndex: number;
    text: string;
  } | null>(null);

  const persistNow = useCallback(
    (
      id: string,
      title: string,
      workspace: string,
      messages: ChatMessage[],
      mode: AppMode,
    ) => {
      saveSession(id, title, workspace, messages, mode).catch(() => {});
    },
    [],
  );

  const renameSession = useCallback(
    (id: string, title: string) => {
      const t = title.trim();
      if (!t) return;
      const sess = stateRef.current.sessions.find((x) => x.id === id);
      if (!sess) return;
      setState((s) => ({
        ...s,
        sessions: s.sessions.map((x) => (x.id === id ? { ...x, title: t } : x)),
      }));
      persistNow(id, t, sess.workspace, sess.messages, sessionMode(sess));
    },
    [persistNow],
  );

  const appendBlocks = useCallback(
    (sessionId: string, messageId: string, updater: (blocks: Block[]) => Block[]) => {
      setState((s) => ({
        ...s,
        sessions: s.sessions.map((sess) => {
          if (sess.id !== sessionId) return sess;
          return {
            ...sess,
            messages: sess.messages.map((m) =>
              m.id === messageId && m.role === "assistant"
                ? { ...m, blocks: updater(m.blocks) }
                : m,
            ),
          };
        }),
      }));
    },
    [],
  );

  /**
   * 记录一次流式失败（v0.8.1 P12），返回用户可见文案供 error block 复用。
   *
   * 只在有本轮触发信息时才写 state：后端偶尔会在流之外补发 error 事件，
   * 那种情况不该凭空造一个「可重试」的失败条。
   */
  const recordFailure = useCallback(
    (raw: unknown): { message: string; detail: string } => {
      const info = toStreamFailure(raw);
      const turn = pendingTurnRef.current;
      if (turn) {
        setState((s) => ({ ...s, failure: { ...turn, ...info } }));
      }
      return { message: info.message, detail: info.detail };
    },
    [],
  );

  /**
   * 把缓冲区里尚未渲染的文字**立即**落到消息里。
   *
   * action / notice / error 插入之前必须先调它：这些块走的是直接 append，
   * 不经过打字机缓冲。若不排空，模型「先说一句再调工具」时动作卡片会
   * 排在那句话**前面**。
   */
  const flushBuffer = useCallback(() => {
    const buf = bufferRef.current;
    const stream = streamRef.current;
    if (!buf || !stream) return;
    bufferRef.current = "";
    appendBlocks(stream.sessionId, stream.messageId, (b) => {
      const r = appendText(b, stream.textIndex, buf);
      stream.textIndex = r.index;
      return r.blocks;
    });
  }, [appendBlocks]);

  /** 打字机消费一段文字：合并到当前正在写的 text block。 */
  const writeToStream = useCallback(
    (stream: StreamTarget, text: string) => {
      appendBlocks(stream.sessionId, stream.messageId, (b) => {
        const r = appendText(b, stream.textIndex, text);
        stream.textIndex = r.index;
        return r.blocks;
      });
    },
    [appendBlocks],
  );

  /**
   * 在消息末尾插入非文本块（动作 / 提示 / 错误）。
   *
   * 插入前先排空缓冲区，否则模型「先说一句再调工具」时动作卡片会排到
   * 那句话**前面**。插入后还要把 `textIndex` 推到新块之后——后续正文必须
   * 写在它后面，否则打字机会把新文字合并到动作卡片前面。
   */
  const insertTailBlock = useCallback(
    (stream: StreamTarget, block: Block) => {
      flushBuffer();
      appendBlocks(stream.sessionId, stream.messageId, (b) => {
        // 新块落在 b.length，下一个 text 块的位置就是 b.length + 1
        stream.textIndex = b.length + 1;
        return [...b, block];
      });
    },
    [appendBlocks, flushBuffer],
  );

  /**
   * 思考过程按片段累积到**同一个** thinking 块。
   *
   * 不能每片新建一个块，否则模型一次思考会刷出几十条折叠行。
   * 插入前先排空正文缓冲，保证「先说一句再思考」时顺序不颠倒。
   */
  const appendThinking = useCallback(
    (stream: StreamTarget, text: string) => {
      flushBuffer();
      appendBlocks(stream.sessionId, stream.messageId, (b) => {
        const last = b[b.length - 1];
        const next: Block[] =
          last?.kind === "thinking"
            ? [...b.slice(0, -1), { ...last, text: last.text + text }]
            : [...b, { kind: "thinking", text }];
        // 后续正文必须写在这个块之后，不能合并回思考文本里
        stream.textIndex = next.length;
        return next;
      });
    },
    [appendBlocks, flushBuffer],
  );

  useEffect(() => {
    let disposed = false;
    const unsubs: Array<() => void> = [];

    // 泛型化而非写死 payload：新事件（如 todo_plan）携带的是 todos 而非
    // text/ok/detail，写死类型就只能改签名或塞进 any
    const on = async <T,>(name: string, cb: (payload: T) => void) => {
      const un = await listen<T>(name, (e) => cb(e.payload));
      if (disposed) un();
      else unsubs.push(un);
    };

    on<{ session_id: string; text?: string }>("agent:chunk", (p) => {
      const stream = streamRef.current;
      if (!stream || stream.sessionId !== p.session_id) return;
      bufferRef.current += p.text ?? "";
    });

    // 思考过程与正文是两条独立流：它不进打字机缓冲，单独成块。
    on<{ session_id: string; text?: string }>("agent:thinking", (p) => {
      const stream = streamRef.current;
      if (!stream || stream.sessionId !== p.session_id) return;
      const text = p.text ?? "";
      if (text) appendThinking(stream, text);
    });
    on<{
      session_id: string;
      text?: string;
      tool?: string;
      ok?: boolean;
      detail?: string;
      duration_ms?: number;
      diff?: { path: string; before: string; after: string };
    }>("agent:action", (p) => {
      const stream = streamRef.current;
      if (!stream || stream.sessionId !== p.session_id) return;
      insertTailBlock(stream, {
        // ok 由后端给出；旧版本事件无此字段时按成功处理
        kind: "action",
        text: p.text ?? "",
        tool: p.tool || undefined,
        ok: p.ok !== false,
        detail: p.detail || undefined,
        // 耗时同理：旧版本事件没有这个字段，显示为「无」而非 0
        durationMs: p.duration_ms ?? undefined,
        // diff 同理：旧版本事件没有这个字段
        diff: p.diff ?? undefined,
      });
    });
    on<{ session_id: string; text?: string }>("agent:notice", (p) => {
      const stream = streamRef.current;
      if (!stream || stream.sessionId !== p.session_id) return;
      insertTailBlock(stream, { kind: "notice", text: p.text ?? "" });
    });
    on<{ session_id: string; active?: boolean; text?: string }>(
      "agent:waiting",
      (p) => {
        const stream = streamRef.current;
        if (!stream || stream.sessionId !== p.session_id) return;
        setState((s) => ({
          ...s,
          waiting: p.active
            ? { sessionId: p.session_id, text: p.text?.trim() || "正在推理…" }
            : null,
        }));
      },
    );
    on<{ session_id: string; model_key?: string; context_limit?: number }>(
      "agent:context",
      (p) => {
        if (!p.model_key || !p.context_limit) return;
        setState((s) => ({
          ...s,
          models: s.models.map((m) =>
            m.key === p.model_key ? { ...m, context_limit: p.context_limit! } : m,
          ),
        }));
      },
    );
    on<{ session_id: string; text?: string }>("agent:error", (p) => {
      const stream = streamRef.current;
      if (!stream || stream.sessionId !== p.session_id) return;
      sawErrorRef.current = true;
      setState((s) => ({ ...s, waiting: null }));
      // 失败时先排空打字机缓冲：最后一段已收到的正文可能还躺在 buffer 里，
      // 不落位就会在失败提示出现的同时凭空少一截。
      flushBuffer();
      const fail = recordFailure(p.text ?? "");
      insertTailBlock(stream, {
        kind: "error",
        text: fail.message,
        detail: fail.detail || undefined,
      });
      void notifyTaskEvent({
        kind: "failed",
        title: "Aura · 任务失败",
        body: (fail.message || "任务执行失败，请查看详情").slice(0, 120),
      });
    });
    on<{ session_id: string }>("agent:done", (p) => {
      const stream = streamRef.current;
      if (!stream || stream.sessionId !== p.session_id) return;
      setState((s) => ({ ...s, waiting: null }));
      // 收尾时可能仍有未消费的正文，先落位再判断是否空消息
      flushBuffer();
      appendBlocks(stream.sessionId, stream.messageId, (b) =>
        b.length === 0 ? [{ kind: "text", text: "" }] : b,
      );
      const doneSession = stateRef.current.sessions.find(
        (x) => x.id === p.session_id,
      );
      const doneTitle = doneSession?.title?.trim();
      void notifyTaskEvent({
        kind: "done",
        title: "Aura · 任务完成",
        body: doneTitle
          ? `「${doneTitle}」已完成，点击查看结果`
          : "任务已完成，点击查看结果",
      });
    });

    // 真实用量由后端在 done 之前发出；按会话累计 LLM 耗时，
    // 工具耗时仍来自 action 块的 durationMs，两者不再混成一个恒零项。
    on<{
      session_id: string;
      input: number;
      output: number;
      total: number;
      llm_ms: number;
    }>("agent:usage", (p) => {
      // 用量统计每轮只推一次，且与消息块的先后顺序完全无关，是唯一能
      // 安全降级的状态更新：用户此刻在输入/滚动时，统计面板让路给交互。
      // 正文写入与 todo 勾选都不套 startTransition——前者被中断重放会把
      // 文字排到动作卡片后面，后者要即时反馈。
      startTransition(() => {
        setState((s) => ({
          ...s,
          sessions: s.sessions.map((sess) =>
            sess.id === p.session_id
              ? {
                  ...sess,
                  lastUsage: {
                    input: p.input ?? 0,
                    output: p.output ?? 0,
                    total: p.total ?? 0,
                    llmMs: p.llm_ms ?? 0,
                  },
                  llmMs: (sess.llmMs ?? 0) + (p.llm_ms ?? 0),
                  usageTotals: {
                    input: (sess.usageTotals?.input ?? 0) + (p.input ?? 0),
                    output: (sess.usageTotals?.output ?? 0) + (p.output ?? 0),
                    total: (sess.usageTotals?.total ?? 0) + (p.total ?? 0),
                    turns: (sess.usageTotals?.turns ?? 0) + 1,
                  },
                }
              : sess,
          ),
        }));
      });
    });

    // 规划模式产出的任务清单。注意这里**不要求** streamRef 匹配：
    // 清单属于会话级状态，即使此刻正在流式输出也应立即反映到面板
    on<{ session_id: string; todos: unknown }>("agent:todo_plan", (p) => {
      setState((s) => ({
        ...s,
        sessions: s.sessions.map((sess) =>
          sess.id === p.session_id
            ? { ...sess, todos: normalizeTodos(p.todos) }
            : sess,
        ),
      }));
    });

    // 单步状态推进。同样不要求 streamRef 匹配，且**不落盘**——
    // 后端已把最终状态写进 todos_json，这里只更新内存用于即时显示，
    // 避免每次勾选都触发一次写放大
    on<{ session_id: string; id: string; status: string }>(
      "agent:todo_update",
      (p) => {
        if (!isTodoStatus(p.status)) return;
        setState((s) => ({
          ...s,
          sessions: s.sessions.map((sess) => {
            if (sess.id !== p.session_id) return sess;
            const next = sess.todos.map((t) =>
              t.id === p.id ? { ...t, status: p.status as TodoStatus } : t,
            );
            // 全部完成后自动清空，任务做完即清场
            return { ...sess, todos: applyAutoClear(next) };
          }),
        }));
      },
    );

    return () => {
      disposed = true;
      unsubs.forEach((u) => u());
    };
  }, [insertTailBlock, flushBuffer, recordFailure]);

  /**
   * 打字机由 requestAnimationFrame 驱动（v0.8.1 P01）。
   *
   * 旧版固定 30ms 的 setInterval 与真实渲染耗时脱钩：Markdown 解析一旦
   * 超过 30ms，定时器回调仍按点触发，backlog 越堆越大，表现为「越写越卡」。
   * 帧驱动保证一帧最多消费一次、且消费发生在浏览器绘制之前；再用相邻两帧
   * 的间隔作为主线程压力代理，掉帧时单帧多吞一些字符尽快追平积压。
   */
  useEffect(() => {
    let lastFrame = 0;
    let stopped = false;

    const consume = (frameMs: number) => {
      const buf = bufferRef.current;
      const stream = streamRef.current;
      if (!buf || !stream) return;
      const chars = Array.from(buf);
      const n = planChunk(chars.length, frameMs);
      if (n <= 0) return;
      bufferRef.current = chars.slice(n).join("");
      writeToStream(stream, chars.slice(0, n).join(""));
    };

    // jsdom / 极老 WebView 可能没有 rAF：退化成定时器，但节奏仍走 planChunk，
    // 保持与帧驱动一致的自适应背压，而不是回到写死 30ms 的老路。
    if (typeof window.requestAnimationFrame !== "function") {
      const timer = window.setInterval(() => consume(30), 30);
      return () => window.clearInterval(timer);
    }

    let raf = 0;
    const onFrame = (ts: number) => {
      if (stopped) return;
      // 首帧没有上一帧可参照，按 60fps 的 16ms 处理；窗口从后台恢复时
      // 间隔可能是几秒，钳到 100ms，避免一次把整段正文吞掉。
      const frameMs = lastFrame ? Math.min(ts - lastFrame, 100) : 16;
      lastFrame = ts;
      consume(frameMs);
      raf = window.requestAnimationFrame(onFrame);
    };
    raf = window.requestAnimationFrame(onFrame);

    // 窗口最小化 / WebView 进后台时 rAF 会被节流甚至暂停。只在 rAF 确实
    // 停摆（>200ms 没跑）时用低频定时器兜底，避免与帧驱动重复消费。
    const fallback = window.setInterval(() => {
      if (performance.now() - lastFrame < 200) return;
      consume(60);
    }, 120);

    return () => {
      stopped = true;
      window.cancelAnimationFrame(raf);
      window.clearInterval(fallback);
    };
  }, [writeToStream]);

  const drainBuffer = useCallback(async () => {
    const start = Date.now();
    while (bufferRef.current && Date.now() - start < 5000) {
      const stream = streamRef.current;
      if (!stream) break;
      const chars = Array.from(bufferRef.current);
      const n = Math.max(1, Math.ceil(chars.length / 3));
      const take = chars.slice(0, n).join("");
      bufferRef.current = chars.slice(n).join("");
      writeToStream(stream, take);
      await new Promise((r) => setTimeout(r, 30));
    }
    const rest = bufferRef.current;
    bufferRef.current = "";
    const stream = streamRef.current;
    if (rest && stream) {
      writeToStream(stream, rest);
    }
  }, [writeToStream]);

  useEffect(() => {
    Promise.all([getWorkspace(), loadSessions(), getModels(), getSelectedModel()])
      .then(([rawWs, saved, models, selectedModel]) => {
        const ws = normWs(rawWs);
        const bootMode = getAppMode();
        const startup = loadStartupView();
        hydratedRef.current = true;
        setState((s) => {
          // 过滤历史脏行（工作区为空），避免侧边栏出现空白工作区分组
          const restored: Session[] = saved
            .map((x) => ({
              id: x.id,
              title: x.title,
              workspace: normWs(x.workspace),
              // v0.10.0：会话自带的模式（旧会话默认 code）
              mode: sessionMode(x),
              // C51：后端返回 updated_at；旧库/旧版本会话没有该字段时回落 0
              updated_at: typeof x.updated_at === "number" ? x.updated_at : 0,
              messages: x.messages,
              // 旧版本会话没有 todos 字段，按空清单处理
              todos: normalizeTodos(x.todos),
            }))
            .filter((r) => r.workspace !== "");
          // 侧边栏的工作区来自「当前模式下有消息的会话」去重。空对话是内存草稿，
          // 不该凭空造出一个工作区分组；另一模式的会话也不进入当前列表。
          const workspaces = workspacesForMode(restored, bootMode);
          let sessions = restored;
          let activeId = "";
          // workspace 必须跟着实际选中的会话走。`picked` 可能来自
          // restored[0]（上次工作区下已无会话时的回退），此时若仍写回
          // ws，就会出现「激活的会话属于 Y、全局 workspace 却是 X」的错位。
          let activeWs = ws;
          const picked =
            pickSessionInWorkspace(restored, ws, bootMode) ??
            listedSessionsForMode(restored, bootMode)[0];
          if (startup === "new") {
            // 「新聊天」启动：保留历史会话与上次工作区，但激活空白草稿，
            // 不直接把上次会话的内容铺到主界面。
            if (picked) activeWs = picked.workspace;
            const ns = createSession(bootMode);
            sessions = [...sessions, ns];
            activeId = ns.id;
          } else if (picked) {
            activeId = picked.id;
            activeWs = picked.workspace;
          }
          if (!sessions.some((x) => x.id === activeId)) {
            // 当前模式没有任何历史会话：开一个未定工作区的空对话，等用户选目录
            const ns = createSession(bootMode);
            sessions = [...sessions, ns];
            activeId = ns.id;
          }
          return {
            ...s,
            appMode: bootMode,
            workspaces,
            workspace: activeWs,
            sessions,
            activeId,
            models,
            selectedModel,
          };
        });
      })
      .catch(() => {});
  }, []);

  // 切换 Code / Work：视图切到对应模式的会话列表与激活会话。
  // 已有其他模式会话时挑一个（优先当前工作区、有消息的）；没有就开该模式草稿。
  useEffect(() => {
    if (!hydratedRef.current) return;
    setState((s) => {
      if (s.appMode === appMode) return s;
      const active = s.sessions.find((x) => x.id === s.activeId);
      if (active && sessionMode(active) === appMode) {
        return { ...s, appMode, workspaces: workspacesForMode(s.sessions, appMode) };
      }
      const pick = pickSessionForMode(s.sessions, appMode, s.workspace);
      if (pick) {
        return {
          ...s,
          appMode,
          activeId: pick.id,
          workspace: pick.workspace || s.workspace,
          workspaces: workspacesForMode(s.sessions, appMode),
        };
      }
      const ns = createSession(appMode);
      const sessions = [...s.sessions, ns];
      return {
        ...s,
        appMode,
        sessions,
        activeId: ns.id,
        workspaces: workspacesForMode(sessions, appMode),
      };
    });
  }, [appMode]);

  const setModel = useCallback(async (id: string) => {
    try {
      await setSelectedModelApi(id);
      setState((s) => ({ ...s, selectedModel: id }));
    } catch (e) {
      // 以前这里静默吞错：后端一旦保存失败（如 Linux 密钥环写不进去），
      // 界面什么都不显示，用户只看到「切换不了」，无从判断原因。
      notifyApi("error", `切换模型失败：${typeof e === "string" ? e : String(e)}`);
    }
  }, []);

  const setMode = useCallback((m: Mode) => {
    setState((s) => (s.mode === m ? s : { ...s, mode: m }));
  }, []);

  /**
   * 以「乐观更新 + 后端回填」的方式保存清单。
   *
   * 先改本地 state 让面板立刻响应，再落盘；后端会按与模型产出
   * 相同的规则清洗（去空标题、去重复 id），返回清洗结果后再对齐一次，
   * 避免前端与落盘态出现分歧。
   */
  const commitTodos = useCallback(
    async (sessionId: string, todos: Todo[]) => {
      // 自动清空放在这里而不是各调用点：这是清单状态变更的唯一出口，
      // 收在一处才不会漏掉某条路径（模型事件、勾选、新增都要经过）
      const clean = applyAutoClear(normalizeTodos(todos));
      setState((s) => ({
        ...s,
        sessions: s.sessions.map((sess) =>
          sess.id === sessionId ? { ...sess, todos: clean } : sess,
        ),
      }));
      try {
        const saved = await saveTodosApi(sessionId, clean);
        setState((s) => ({
          ...s,
          sessions: s.sessions.map((sess) =>
            sess.id === sessionId
              ? { ...sess, todos: normalizeTodos(saved) }
              : sess,
          ),
        }));
      } catch {
        /* 落盘失败保留内存态，下次操作会重试 */
      }
    },
    [],
  );

  const deleteTodoStep = useCallback(
    (id: string) => {
      const sess = stateRef.current.sessions.find(
        (x) => x.id === stateRef.current.activeId,
      );
      if (!sess) return;
      void commitTodos(sess.id, sess.todos.filter((t) => t.id !== id));
    },
    [commitTodos],
  );

  const addTodoStep = useCallback(
    (title: string) => {
      const sess = stateRef.current.sessions.find(
        (x) => x.id === stateRef.current.activeId,
      );
      const text = title.trim();
      if (!sess || !text) return;
      void commitTodos(sess.id, [
        ...sess.todos,
        { id: nextTodoId(sess.todos), title: text, status: "pending" },
      ]);
    },
    [commitTodos],
  );

  const setTodoStatus = useCallback(
    (id: string, status: TodoStatus) => {
      const sess = stateRef.current.sessions.find(
        (x) => x.id === stateRef.current.activeId,
      );
      if (!sess) return;
      void commitTodos(
        sess.id,
        sess.todos.map((t) => (t.id === id ? { ...t, status } : t)),
      );
    },
    [commitTodos],
  );

  const moveTodoStep = useCallback(
    (id: string, dir: "up" | "down") => {
      const sess = stateRef.current.sessions.find(
        (x) => x.id === stateRef.current.activeId,
      );
      if (!sess) return;
      const idx = sess.todos.findIndex((t) => t.id === id);
      if (idx < 0) return;
      const target = dir === "up" ? idx - 1 : idx + 1;
      if (target < 0 || target >= sess.todos.length) return;
      const next = [...sess.todos];
      [next[idx], next[target]] = [next[target], next[idx]];
      void commitTodos(sess.id, next);
    },
    [commitTodos],
  );

  const refreshModels = useCallback(async () => {
    try {
      const [models, selectedModel] = await Promise.all([
        getModels(),
        getSelectedModel(),
      ]);
      setState((s) => ({ ...s, models, selectedModel }));
    } catch {
      /* 刷新失败保持现有列表 */
    }
  }, []);

  const sendMessage = useCallback(
    async (text: string, images?: ImageRef[]) => {
      if (state.busy) return;
      const sessionId = state.activeId;
      if (!sessionId) return;
      // v0.8.1 P13：上下文已占满时硬拦截，并明确告知原因。
      // 不能静默 return——用户会以为「发送按钮坏了」。组件同时给出
      // 「压缩历史 / 新开会话」两个脱困动作。
      const limit = stateRef.current.models.find(
        (m) =>
          m.key === stateRef.current.selectedModel ||
          m.id === stateRef.current.selectedModel,
      )?.context_limit;
      const used = stateRef.current.sessions.find((x) => x.id === sessionId)
        ?.lastUsage?.input;
      if (waterOverflow(used, limit)) {
        notify("error", "上下文已占满，请先压缩历史或新开会话");
        return;
      }
      setState((s) => ({ ...s, busy: true, failure: null, waiting: null }));
      sawErrorRef.current = false;
      bufferRef.current = "";
      const userMsg: ChatMessage = {
        id: crypto.randomUUID(),
        role: "user",
        content: text,
        ...(images && images.length ? { images } : {}),
      };
      const assistantMsg: ChatMessage = {
        id: crypto.randomUUID(),
        role: "assistant",
        blocks: [],
        // 重新生成时挂上归档的旧版本（v0.7.0）
        ...(pendingVersionsRef.current
          ? { versions: pendingVersionsRef.current }
          : {}),
      };
      pendingVersionsRef.current = undefined;
      const current = stateRef.current.sessions.find((x) => x.id === sessionId);
      if (!current) {
        setState((s) => ({ ...s, busy: false }));
        return;
      }
      // 没定工作区就不能发：后端拿不到执行目录，工具会落到默认目录去。
      // UI 已禁用发送键，这里是防绕过（快捷键 / 直接调 store）。
      if (!current.workspace) {
        setState((s) => ({ ...s, busy: false }));
        return;
      }
      const title =
        current.title === "新对话" ? deriveTitle(text) : current.title;
      const messages = [...current.messages, userMsg, assistantMsg];
      streamRef.current = { sessionId, messageId: assistantMsg.id, textIndex: 0 };
      // 失败重试要回滚到「这条用户消息」；序号按会话内用户消息计数（1-based）
      pendingTurnRef.current = {
        sessionId,
        userIndex: current.messages.filter((m) => m.role === "user").length + 1,
        text,
      };
      setState((s) => ({
        ...s,
        sessions: s.sessions.map((sess) =>
          sess.id !== sessionId
            ? sess
            : { ...sess, title, messages },
        ),
      }));
      persistNow(sessionId, title, current.workspace, messages, sessionMode(current));
      try {
        await sendMessageApi(
          sessionId,
          text,
          stateRef.current.mode,
          images,
          sessionMode(current),
        );
      } catch (e) {
        if (!sawErrorRef.current) {
          // invoke 直接抛错（后端没来得及发 agent:error）：同样先排空缓冲，
          // 保留已生成内容，再写错误块与失败状态。
          flushBuffer();
          const fail = recordFailure(e);
          appendBlocks(sessionId, assistantMsg.id, (b) => [
            ...b,
            { kind: "error", text: fail.message, detail: fail.detail || undefined },
          ]);
        }
      } finally {
        await drainBuffer();
        streamRef.current = null;
        setState((s) => ({ ...s, busy: false, waiting: null }));
        await new Promise((r) => setTimeout(r, 0));
        const latest = stateRef.current.sessions.find(
          (x) => x.id === sessionId,
        );
        if (latest) {
          persistNow(sessionId, latest.title, latest.workspace, latest.messages, sessionMode(latest));
        }
        // v0.7.0：系统通知。
        // **只在窗口不在前台时发**——用户正盯着屏幕时弹通知是打扰，
        // 那是桌面软件与网页都能做到的，不构成「桌面感」。
        // 无人值守时它才是唯一反馈渠道。
        if (isWindowInBackground()) {
          const failed = sawErrorRef.current;
          void notifyApi(
            failed ? "Aura 执行失败" : "Aura 已完成",
            failed ? "任务出错，点击查看详情" : summarizeReply(latest?.messages),
          ).catch(() => {
            /* 通知失败不影响主流程 */
          });
        }
      }
    },
    [
      state.busy,
      state.activeId,
      appendBlocks,
      drainBuffer,
      persistNow,
      flushBuffer,
      recordFailure,
    ],
  );

  const stop = useCallback(async () => {
    try {
      // 传当前会话：后端据此校验归属，避免停错流
      await stopMessageApi(stateRef.current.activeId);
    } catch {
      /* 停止命令失败时维持现状 */
    }
  }, []);

  /**
   * 回滚到第 userIndex 条用户消息，然后重新发送 `text`。
   *
   * 「重新生成」与「编辑消息并重跑」共用这一条路径：
   * - 重新生成：userIndex = 该回答对应的用户消息序号，text = 原问题
   * - 编辑重跑：userIndex = 被编辑的用户消息序号，text = 新内容
   *
   * 三步缺一不可：
   * 1. **先截断后端历史**——否则模型会看到用户刚删掉的「未来内容」；
   * 2. **再截界面消息**——删掉该用户消息及其后，那条消息由重发取代；
   * 3. **最后重发**——把第 userIndex 条用户消息补回历史。
   *
   * 顺序反了会出问题：先重发再截断会把刚发的消息也截掉。
   *
   * v0.7.1：新增副作用预检。若即将被截断的历史包含写/执行工具，
   * 弹 ConfirmDialog 让用户二次确认；用户点「仍然重做」则 force=true 绕过检查。
   */
  const resendFrom = useCallback(
    async (
      userIndex: number,
      text: string,
      options?: { archive?: boolean; force?: boolean },
    ) => {
      if (stateRef.current.busy) return;
      const sessionId = stateRef.current.activeId;
      if (!sessionId) return;
      const session = stateRef.current.sessions.find((x) => x.id === sessionId);
      if (!session) return;
      const trimmed = text.trim();
      if (!trimmed) return;

      // v0.7.1：副作用预检（除非 force=true 跳过）
      if (!options?.force) {
        try {
          const effects = await inspectSideEffects(sessionId, keepThroughForResend(userIndex));
          if (effects.writes > 0 || effects.execs > 0) {
            // 有写/执行工具：弹确认框，用户确认后再走 force=true 分支
            setSideEffectPrompt({
              userIndex,
              text: trimmed,
              archive: options?.archive ?? false,
              targets: effects.targets,
              execs: effects.execs,
            });
            return;
          }
        } catch (e) {
          // 预检失败不阻塞主流程，直接继续
          console.warn("[resendFrom] inspectSideEffects failed:", e);
        }
      }

      // 清除可能残留的预检状态
      setSideEffectPrompt(null);

      // 1. 后端历史截断。失败就不继续——否则界面删了、后端没删，
      //    两边对不上，模型仍会看到旧上下文。
      try {
        await truncateHistoryApi(sessionId, keepThroughForResend(userIndex));
      } catch (e) {
        appendBlocks(
          sessionId,
          lastAssistantId(session.messages) ?? "",
          (b) => [...b, { kind: "error", text: `回滚失败：${String(e)}` }],
        );
        return;
      }

      // 2. 界面消息截断
      const kept = sliceForResend(session.messages, userIndex);

      // 3. 重新生成时把被删掉的那条回答归档，供版本切换回看。
      //    「编辑」不归档——那不是同一轮回答的另一个版本。
      let versions: AssistantVersion[] | undefined;
      if (options?.archive) {
        const removed = removedAssistant(session.messages, kept);
        if (removed && removed.role === "assistant") {
          const archived = archiveCurrent(removed);
          if (archived.role === "assistant") versions = archived.versions;
        }
      }
      pendingVersionsRef.current = versions;

      setState((s) => ({
        ...s,
        sessions: s.sessions.map((sess) =>
          sess.id !== sessionId ? sess : { ...sess, messages: kept },
        ),
      }));
      persistNow(sessionId, session.title, session.workspace, kept, sessionMode(session));

      // 4. 重新发送
      setEditingUserIndex(null);
      await sendMessage(trimmed);
    },
    [appendBlocks, persistNow, sendMessage],
  );

  /**
   * 切换某条 assistant 消息显示的版本。
   *
   * 只改显示，不动后端上下文——见 lib/versions.ts 的说明。
   */
  const switchMessageVersion = useCallback(
    (messageId: string, index: number) => {
      const sessionId = stateRef.current.activeId;
      if (!sessionId) return;
      const session = stateRef.current.sessions.find((x) => x.id === sessionId);
      if (!session) return;
      let changed = false;
      const messages = session.messages.map((m) => {
        if (m.id !== messageId) return m;
        const next = switchVersion(m, index);
        if (next !== m) changed = true;
        return next;
      });
      if (!changed) return;
      setState((s) => ({
        ...s,
        sessions: s.sessions.map((sess) =>
          sess.id !== sessionId ? sess : { ...sess, messages },
        ),
      }));
      persistNow(sessionId, session.title, session.workspace, messages, sessionMode(session));
    },
    [persistNow],
  );

  /**
   * 提交输入框内容。处于编辑状态时走「回滚 + 重发」，
   * 否则是普通发送。输入框只认这一个入口。
   */
  const submitMessage = useCallback(
    async (text: string, images?: ImageRef[]) => {
      const idx = editingUserIndexRef.current;
      if (idx === null) {
        await sendMessage(text, images);
        return;
      }
      await resendFrom(idx, text);
    },
    [sendMessage, resendFrom],
  );

  /** 进入编辑状态：原文放回输入框 */
  const beginEdit = useCallback((userIndex: number, text: string) => {
    setEditingUserIndex(userIndex);
    setEditPrefill(text);
  }, []);

  const cancelEdit = useCallback(() => {
    setEditingUserIndex(null);
    setEditPrefill(null);
  }, []);

  /** 往输入框插入一段文本（拖放文件路径时用） */
  const insertIntoInput = useCallback((text: string, kind?: "example") => {
    insertSeq.current += 1;
    setInputInsert({ text, id: insertSeq.current, ...(kind ? { kind } : {}) });
  }, []);

/**
   * 切到某个已有工作区的最近一个对话。
   *
   * 侧边栏列出的工作区必然有已落库的会话，所以这里只会「找到」而不会
   * 「新建」——工作区列表本身只从有消息的会话派生，不靠这个函数维护。
   */
  const switchWorkspace = useCallback(async (path: string) => {
    const canonical = await setWorkspace(path);
    setState((s) => {
      let activeId = s.activeId;
      const active = s.sessions.find((x) => x.id === activeId);
      if (!active || active.workspace !== canonical) {
        const picked = pickSessionInWorkspace(s.sessions, canonical, s.appMode);
        if (picked) activeId = picked.id;
      }
      return { ...s, workspace: canonical, activeId };
    });
  }, []);

  /** 新建空对话。工作区留空，等用户在输入框旁选目录后再定。 */
  const newSession = useCallback(async () => {
    setState((s) => {
      // 复用当前模式下还没发过消息的空对话，避免连点几次堆出多个草稿
      const draft = s.sessions.find(
        (x) => sessionMode(x) === s.appMode && x.messages.length === 0,
      );
      if (draft) return { ...s, activeId: draft.id };
      const ns = createSession(s.appMode);
      return { ...s, sessions: [...s.sessions, ns], activeId: ns.id };
    });
  }, []);

  /**
   * 给当前对话指定工作区目录。
   *
   * 选中即调用 `setWorkspace`，让全局值与 `last_workspace` 跟着走——后端对
   * 尚未落库的会话要走全局回落分支取执行目录，两者必须一致。
   *
   * v0.6.0：首条消息发出后工作区**锁定**——一个对话唯一对应一个工作区。
   * UI 已隐藏选择器，这里挡程序化调用（快捷键/直接调 store）绕过。
   */
  const setSessionWorkspace = useCallback(async (path: string) => {
    const active = stateRef.current.sessions.find(
      (x) => x.id === stateRef.current.activeId,
    );
    if (!active || active.messages.length > 0) return;
    const canonical = await setWorkspace(path);
    setState((s) => {
      const sessions = s.sessions.map((x) =>
        x.id === active.id ? { ...x, workspace: canonical } : x,
      );
      return {
        ...s,
        workspace: canonical,
        sessions,
        // 选完工作区后该会话就归类显示了（即便还没发消息），
        // 与「发第一条消息才出现」略有出入，但能避免用户不知道自己选到哪了
        workspaces: workspacesForMode(sessions, s.appMode),
      };
    });
  }, []);

  const selectSession = useCallback((id: string) => {
    setState((s) => ({ ...s, activeId: id }));
  }, []);

  const openSession = useCallback(async (id: string) => {
    const sess = stateRef.current.sessions.find((x) => x.id === id);
    if (!sess) return;
    if (sess.workspace !== stateRef.current.workspace) {
      try {
        await setWorkspace(sess.workspace);
      } catch {
        return;
      }
    }
    setState((s) => ({ ...s, workspace: sess.workspace, activeId: id }));
  }, []);

const deleteSession = useCallback((id: string) => {
    removeSession(id).catch(() => {});
setState((s) => {
      let sessions = s.sessions.filter((x) => x.id !== id);
      let activeId = s.activeId;
      if (activeId === id) {
        const picked = pickSessionInWorkspace(sessions, s.workspace, s.appMode);
        if (picked) {
          activeId = picked.id;
        } else {
          // 该工作区没别的对话了：开一个当前模式的空对话，
          // 否则 activeId 悬空，输入框会失去上下文
          const ns = createSession(s.appMode);
          sessions = [...sessions, ns];
          activeId = ns.id;
        }
      }
      return {
        ...s,
        sessions,
        activeId,
        // 删掉的可能正是某工作区最后一个会话，那个分组要一起消失
        workspaces: workspacesForMode(sessions, s.appMode),
      };
    });
  }, []);

  const removeWorkspace = useCallback(async (path: string) => {
    const s0 = stateRef.current;
    if (path === s0.workspace) return;
    // v0.10.0：只移除当前模式在该工作区的会话；另一模式同目录会话不受影响
    const ids = s0.sessions
      .filter((x) => sessionMode(x) === s0.appMode && x.workspace === path)
      .map((x) => x.id);
    removeWorkspaceApi(path, ids).catch(() => {});
    setState((s) => ({
      ...s,
      workspaces: s.workspaces.filter((w) => w !== path),
      sessions: s.sessions.filter(
        (x) => !(sessionMode(x) === s.appMode && x.workspace === path),
      ),
    }));
  }, []);

  /** v0.8.1 P12：失败条上的「重试」与「忽略」。 */
  const dismissFailure = useCallback(() => {
    setState((s) => ({ ...s, failure: null }));
  }, []);

  const retryLast = useCallback(async () => {
    const f = stateRef.current.failure;
    if (!f || stateRef.current.busy) return;
    // 先收起提示；resendFrom 的副作用预检若弹出确认框，用户取消后
    // 旧提示也不该一直挂着。已生成的回答原文保留在消息里。
    setState((s) => ({ ...s, failure: null }));
    await resendFrom(f.userIndex, f.text);
  }, [resendFrom]);

  const value = useMemo<StoreValue>(
    () => ({
      ...state,
      // 对外只暴露当前模式的会话：侧栏、搜索、命令面板与开始页自动隔离
      sessions: sessionsForMode(state.sessions, state.appMode),
      activeSession: state.sessions.find((x) => x.id === state.activeId),
      renamingId,
      startRename,
      cancelRename,
      renameSession,
      sendMessage,
      resendFrom,
      retryLast,
      dismissFailure,
      switchMessageVersion,
      editingUserIndex,
      editPrefill,
      inputInsert,
      insertIntoInput,
      beginEdit,
      cancelEdit,
      submitMessage,
      docAttachments,
      addDocAttachments,
      removeDocAttachment,
      clearDocAttachments,
      stop,
      switchWorkspace,
      newSession,
      setSessionWorkspace,
      selectSession,
      openSession,
      deleteSession,
      removeWorkspace,
      setModel,
      setMode,
      deleteTodoStep,
      addTodoStep,
      setTodoStatus,
      moveTodoStep,
      refreshModels,
      sideEffectPrompt: state.sideEffectPrompt,
      setSideEffectPrompt,
    }),
    [
      state,
      renamingId,
      startRename,
      cancelRename,
      renameSession,
      sendMessage,
      resendFrom,
      retryLast,
      dismissFailure,
      switchMessageVersion,
      editingUserIndex,
      editPrefill,
      inputInsert,
      insertIntoInput,
      beginEdit,
      cancelEdit,
      submitMessage,
      docAttachments,
      addDocAttachments,
      removeDocAttachment,
      clearDocAttachments,
      stop,
      switchWorkspace,
    newSession,
      setSessionWorkspace,
      selectSession,
      openSession,
      deleteSession,
      removeWorkspace,
      setModel,
      setMode,
      deleteTodoStep,
      addTodoStep,
      setTodoStatus,
      moveTodoStep,
      refreshModels,
      setSideEffectPrompt,
    ],
  );

  return (
    <StoreContext.Provider value={value}>{children}</StoreContext.Provider>
  );
}

export function useStore(): StoreValue {
  const value = useContext(StoreContext);
  if (!value) {
    throw new Error("useStore 必须在 StoreProvider 内使用");
  }
  return value;
}
