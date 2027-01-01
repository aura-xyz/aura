import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { ArrowUp, FileText, FolderOpen, LoaderCircle, Pencil, Plus, Square, X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { LexicalEditor } from "lexical";
import type { ImageRef, ModelInfo, SkillView } from "../lib/api";
import type { AppMode } from "../lib/appMode";
import type { Mode } from "../lib/mode";
import { assetUrl } from "../lib/assetUrl";
import { fileKindOf } from "../lib/fileIcon";
import { loadInputDraft, saveInputDraft } from "../lib/draft";
import {
  DOC_PICKER_EXTENSIONS,
  docKindLabel,
  formatDocSize,
  formatDocumentContext,
  hasReadyDoc,
  isDocPath,
  type DocAttachment,
} from "../lib/docAttachments";
import { fileItems, findTrigger, type MentionItem, type MentionTrigger } from "../lib/mentions";
import {
  getSessionGoal,
  listSkills,
  listWorkspaceFiles,
  setSessionGoal,
} from "../lib/api";
import {
  SLASH_COMMANDS,
  findSlashTrigger,
  resolveSlashQuery,
  type CommandId,
} from "../lib/slashCommands";
import {
  exportCommandItems,
  modelCommandItems,
  modeCommandItems,
  rootCommandItems,
  skillCommandItems,
  type CommandItem,
} from "../lib/commandItems";
import { downloadSessionZip } from "../lib/exportSession";
import { CONTENT_WIDTH } from "../lib/layout";
import { loadFrecency, rankByFrecency, recordUse } from "../lib/frecency";
import { notify } from "../lib/notices";
import { appendExamplePrompt, removeExamplePrompt } from "../lib/examplePrompt";
import { formatFileAttachment } from "../lib/workbenchComposer";
import { useMarkdownLive } from "../hooks/useMarkdownLive";
import { useShortcuts } from "../hooks/useShortcuts";
import { onFocusInput } from "../lib/focusInput";
import {
  COMMAND_LISTBOX_ID,
  MENTION_LISTBOX_ID,
  listboxOptionId,
} from "./MenuPopup";
import { errorText } from "../lib/apiError";
import {
  getPrompt,
  loadAllPrompts,
  mcpPromptCommandId,
  mcpPromptCommandItems,
  promptPlainText,
  type McpPromptItemView,
} from "../lib/mcp";
import McpPromptArgsDialog from "./McpPromptArgsDialog";
import MarkdownEditor, {
  insertAtCaret,
  replaceTrigger,
  setEditorMarkdown,
  type EditorSnapshot,
} from "./MarkdownEditor";
import CommandMenu from "./CommandMenu";
import AlertBar from "./AlertBar";
import GoalBar from "./GoalBar";
import GoalPanel from "./GoalPanel";
import MentionMenu from "./MentionMenu";
import ModeTabs from "./ModeTabs";
import ModelSelect from "./ModelSelect";
import { StatsPills } from "./StatsPills";
import { ContextWaterBar } from "./ContextWaterBar";
import { TurnUsagePanel } from "./TurnUsagePanel";
import WorkspaceSelect from "./WorkspaceSelect";

interface Props {
  onSend: (text: string, images?: ImageRef[]) => void;
  onStop: () => void;
  busy: boolean;
  models: ModelInfo[];
  selectedModel: string;
  onModelChange: (id: string) => void;
  mode: Mode;
  onModeChange: (m: Mode) => void;
  /** 当前对话已绑定的工作区；空串表示尚未选定 */
  workspace: string;
  onWorkspaceChange: (path: string) => Promise<void>;
  /** 首条消息已发出：工作区锁定，隐藏选择按钮（一个对话唯一对应一个工作区） */
  workspaceLocked?: boolean;
  /** 当前会话 id。草稿按会话隔离，切换对话各自保留 */
  sessionId: string;
  /** 会话标题，导出日志时作为文档标题 */
  sessionTitle?: string;
  /** 最近一条用户消息，供上方向键召回 */
  lastUserMessage?: string;
  /** 编辑历史消息时要把原文放回输入框；null 表示不在编辑 */
  editPrefill?: string | null;
  /**
   * 待插入的文本（拖放文件路径时由外部塞进来）。
   * 用 id 区分先后——连续插入同一段文本也要能被区分开。
   */
  inputInsert?: { text: string; id: number; kind?: "example" } | null;
  /** 正在编辑：输入框展示提示条，发送走「回滚 + 重发」 */
  editing?: boolean;
  /** 取消编辑 */
  onCancelEdit?: () => void;
  /**
   * 提交入口。普通发送与「编辑后重发」由 store 内部区分，
   * 输入框只调这一个。images 为图片附件（C55），后端多模态就绪前降级携带。
   */
  onSubmit?: (text: string, images?: ImageRef[]) => void;
  /**
   * 是否显示底部状态行（统计/用量/快捷键）。空状态首页隐藏，进入对话后再显示。
   */
  showStatus?: boolean;
  /**
   * 布局变体：`bottom`（默认）贴在对话区底部 / `inline` 嵌在开始界面里。
   */
  variant?: "bottom" | "inline";
  /**
   * 覆盖「输入框 Markdown 实时渲染」开关。组件测试显式传 false 走
   * textarea 路径（contenteditable 不响应 fireEvent.change），
   * 生产环境不传、由设置页的开关决定。
   */
  markdownLive?: boolean;
  /** 应用模式（v0.9.0）：Work 隐藏模式分段、`+` 改为添加文档。默认 Code 保持旧行为。 */
  appMode?: AppMode;
  /** Work 文档附件草稿（由 store 管理解析状态） */
  docAttachments?: DocAttachment[];
  /** 选择了本地文档（文件选择器/拖入）后交给 store 解析 */
  onAddDocuments?: (paths: string[]) => void;
  /** 移除一个文档附件 */
  onRemoveDocument?: (id: string) => void;
  /** 发送后清空文档附件 */
  onClearDocuments?: () => void;
}

type CommandView = CommandId | "root";

/** 输入框本地的图片附件：在 ImageRef 基础上加一个稳定 id 方便增删。 */
type Attachment = ImageRef & { id: string };

/** 单条、且为图片扩展名的路径（拖放单张图片时 inputInsert 会是这种形态）。 */
function isSingleImagePath(text: string): boolean {
  if (/\s/.test(text)) return false;
  return fileKindOf(text) === "image";
}

interface CommandState {
  view: CommandView;
  /** slash = 由输入框的 `/` 触发；plus = 由工具行的加号按钮触发 */
  source: "slash" | "plus";
  /** 二级面板的过滤词 / 目标面板的预填内容 */
  query: string;
  /** 触发词在文本中的起止（plus 来源为 -1，表示没有可替换的文本） */
  start: number;
  end: number;
}

const CMD_TITLES: Record<CommandView, string> = {
  root: "命令",
  skill: "技能",
  goal: "长期目标",
  model: "模型",
  mode: "模式",
  export: "下载日志",
};

const CMD_HINT = "↑↓ 选择 · Enter 确认 · Esc 关闭 · 可直接点击";

/** 文本节点内容 + 光标，供触发判定；textarea 的 line 就是全文。 */
const EMPTY_SNAPSHOT: EditorSnapshot = {
  line: "",
  caret: 0,
  markdown: "",
  indentable: false,
};

/**
 * 输入框消费一次按键：除了阻止默认行为，还要阻止继续冒泡到
 * Lexical 在 contentEditable 上的原生 keydown 监听，否则回车会先
 * 插段落、Tab 会先插制表符，再轮到输入框处理。
 */
function consume(e: KeyboardEvent<HTMLElement>): void {
  e.preventDefault();
  e.stopPropagation();
}

/** @ 候选面板一次翻页跨过的条数（v0.8.1 P10）。 */
const MENTION_PAGE_STEP = 8;

export default function InputArea({
  onSend,
  onStop,
  busy,
  models,
  selectedModel,
  onModelChange,
  mode,
  onModeChange,
  workspace,
  onWorkspaceChange,
  workspaceLocked = false,
  sessionId,
  sessionTitle,
  lastUserMessage,
  editPrefill = null,
  inputInsert = null,
  editing = false,
  onCancelEdit,
  onSubmit,
  variant = "bottom",
  markdownLive: markdownLiveProp,
  showStatus = true,
  appMode = "code",
  docAttachments = [],
  onAddDocuments,
  onRemoveDocument,
  onClearDocuments,
}: Props) {
  const isWork = appMode === "work";
  // Code 模式不展示也不注入文档附件；即使 store 里残留也绝不串入 Code 消息
  const docs = isWork ? docAttachments : [];
  const [value, setValueState] = useState(() => loadInputDraft(sessionId));
  const valueRef = useRef(value);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<LexicalEditor | null>(null);
  const loadedForRef = useRef<string | null>(sessionId);
  const lastSnapshotRef = useRef<EditorSnapshot>(EMPTY_SNAPSHOT);
  /** Esc 关掉的那一版触发文本：文本没变就不要因光标变动重新弹出来。 */
  const dismissedRef = useRef<string | null>(null);
  /** 示例卡片填入后的撤销/清空提示条状态 */
  const [exampleHint, setExampleHint] = useState<{
    prompt: string;
    previous: string;
  } | null>(null);
  /** 当前模式下由示例卡片填入的提示词列表（切换 Code/Work 时全部清理，不残留） */
  const examplePromptsRef = useRef<{ mode: AppMode; prompts: string[] } | null>(
    null,
  );

  // ── 图片附件（C55）：粘贴 / 拖放产生的图片，发送前以 chip 展示 ──────
  const [attachments, setAttachments] = useState<Attachment[]>([]);

  const liveSetting = useMarkdownLive();
  const markdownLive = markdownLiveProp ?? liveSetting;
  // 底部提示跟着键位表走，用户在设置页改了「切模式」后这里不会留旧键位
  const bindings = useShortcuts();

  // v0.8.1 P09：外部（切换会话 / 关闭浮层）通过事件把焦点交回输入框。
  // 富文本与纯文本两条路径各有一个 ref，都在这里兜住。
  useEffect(
    () =>
      onFocusInput(() => {
        if (editorRef.current) editorRef.current.focus();
        else textareaRef.current?.focus();
      }),
    [],
  );

  const setValue = useCallback((next: string) => {
    valueRef.current = next;
    setValueState(next);
  }, []);

  // ── @ 文件引用（保留旧行为）──────────────────────────────────────
  const [trigger, setTrigger] = useState<MentionTrigger | null>(null);
  const [mentionItems, setMentionItems] = useState<MentionItem[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionReqRef = useRef(0);

  // ── / 命令面板 ───────────────────────────────────────────────────
  const [cmd, setCmd] = useState<CommandState | null>(null);
  const [cmdIndex, setCmdIndex] = useState(0);
  /** plus 打开命令面板时的原始草稿：之后输入的文字只作为过滤词，执行/关闭时恢复 */
  const plusBaseRef = useRef("");
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const [skills, setSkills] = useState<SkillView[]>([]);
  const [goal, setGoal] = useState("");
  const goalRef = useRef("");
  // v0.8.1 M2-06：MCP 提示词作为 / 面板的一组候选项；参数表单单独成浮层
  const [mcpPrompts, setMcpPrompts] = useState<McpPromptItemView[]>([]);
  const [promptDialog, setPromptDialog] = useState<McpPromptItemView | null>(null);

  // 切会话：装入该会话的草稿，同时把富文本编辑器内容一起换掉。
  useEffect(() => {
    if (loadedForRef.current === sessionId) return;
    loadedForRef.current = sessionId;
    const text = loadInputDraft(sessionId);
    setValue(text);
    if (editorRef.current) setEditorMarkdown(editorRef.current, text);
    setCmd(null);
    setCmdIndex(0);
    setTrigger(null);
    setMentionItems([]);
    mentionReqRef.current += 1;
  }, [sessionId, setValue]);

  // 编辑历史消息：原文放回输入框。刻意不写进草稿——编辑态的原文是系统填的。
  useEffect(() => {
    if (editPrefill === null) return;
    setValue(editPrefill);
    if (editorRef.current) setEditorMarkdown(editorRef.current, editPrefill);
    setCmd(null);
    setTrigger(null);
    setMentionItems([]);
    mentionReqRef.current += 1;
  }, [editPrefill, setValue]);

  // 拖放插入的路径：单张图片转成附件 chip（走 asset 通道），其余当作文本追加。
  // 示例卡片（kind=example）单独走去重/分隔合并，并记录撤销快照。
  useEffect(() => {
    if (!inputInsert) return;
    const text = inputInsert.text.trim();
    if (inputInsert.kind === "example") {
      const prev = valueRef.current;
      const next = appendExamplePrompt(prev, inputInsert.text);
      const prompt = inputInsert.text.trim();
      const rec = examplePromptsRef.current;
      if (!rec || rec.mode !== appMode) {
        examplePromptsRef.current = { mode: appMode, prompts: [prompt] };
      } else if (!rec.prompts.includes(prompt)) {
        rec.prompts.push(prompt);
      }
      if (next !== prev) {
        setValue(next);
        if (editorRef.current) setEditorMarkdown(editorRef.current, next);
        setExampleHint({ prompt, previous: prev });
      }
      return;
    }
    if (isSingleImagePath(text)) {
      const name = text.split(/[\\/]/).pop() ?? text;
      setAttachments((prev) => [
        ...prev,
        { id: crypto.randomUUID(), name, path: text },
      ]);
      return;
    }
    const next = valueRef.current.trim()
      ? `${valueRef.current} ${inputInsert.text}`
      : inputInsert.text;
    setValue(next);
    if (editorRef.current) setEditorMarkdown(editorRef.current, next);
  }, [inputInsert?.id, setValue]);

  // 切换 Code/Work 模式时清理对方模式示例卡填入的全部提示词，不残留到新模式
  useEffect(() => {
    const rec = examplePromptsRef.current;
    if (!rec || rec.mode === appMode) return;
    const cur = valueRef.current;
    let next = cur;
    for (const p of rec.prompts) {
      next = removeExamplePrompt(next, p);
    }
    if (next !== cur) {
      setValue(next);
      if (editorRef.current) setEditorMarkdown(editorRef.current, next);
    }
    examplePromptsRef.current = null;
    setExampleHint(null);
  }, [appMode, setValue]);

  // 每次输入即存。不节流：localStorage 同步写，输入频率下量级可接受。
  useEffect(() => {
    if (loadedForRef.current !== sessionId) return;
    saveInputDraft(sessionId, value);
  }, [value, sessionId]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const max = Math.floor(window.innerHeight / 3);
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  }, [value, markdownLive]);

  // 长期目标按会话存储，切会话即换成该会话的。
  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    getSessionGoal(sessionId)
      .then((g) => {
        // 值没变就不 set：测试里 invoke 桩返回 null，避免一次无意义的
        // 异步 setState 触发 act 警告；切会话回落到无目标时也能正确清空。
        const next = typeof g === "string" ? g : "";
        if (alive && goalRef.current !== next) {
          goalRef.current = next;
          setGoal(next);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [sessionId]);

  // 技能列表只在进入技能面板时拉一次，技能不会每敲一个键变一次。
  useEffect(() => {
    if (cmd?.view !== "skill") return;
    let alive = true;
    listSkills()
      .then((s) => {
        if (alive) setSkills(s);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [cmd?.view]);

  // 提示词清单只在挂载时拉一次：单台服务器不可用不该拖慢打字，
  // 失败也静默——/ 面板只是少一组候选项，不影响既有命令。
  useEffect(() => {
    let alive = true;
    void loadAllPrompts()
      .then((items) => {
        if (alive) setMcpPrompts(items);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const activeItems = useMemo<CommandItem[]>(() => {
    if (!cmd) return [];
    switch (cmd.view) {
      case "root": {
        const items = [
          ...rootCommandItems(cmd.query),
          // Work 屏蔽 MCP 能力（白名单不含 MCP 动态工具），不列出提示词命令
          ...(isWork ? [] : mcpPromptCommandItems(mcpPrompts, cmd.query)),
        ];
        // Work 固定受限 Build 形态：隐藏模式切换命令，但保留技能加载
        return isWork ? items.filter((it) => it.id !== "mode") : items;
      }
      case "skill": {
        const items = skillCommandItems(skills, cmd.query);
        // 与全局面板同一套「最近使用」排序，位置不算搜索时由它决定
        return cmd.query
          ? items
          : rankByFrecency(items, loadFrecency(), Date.now());
      }
      case "model":
        return modelCommandItems(models, selectedModel, cmd.query);
      case "mode":
        return modeCommandItems(mode, cmd.query);
      case "export":
        return exportCommandItems();
      case "goal":
        return [];
    }
  }, [cmd, skills, models, selectedModel, mode, mcpPrompts, isWork]);

  function closeMentions() {
    setTrigger(null);
    setMentionItems([]);
    setMentionIndex(0);
    mentionReqRef.current += 1;
  }

  function closeCommand() {
    setCmd(null);
    setCmdIndex(0);
  }

  /** 取文件候选。请求带序号，回来时只认最新的那次。 */
  async function loadMentions(t: MentionTrigger) {
    const req = ++mentionReqRef.current;
    try {
      const files = await listWorkspaceFiles(sessionId, t.query, 50);
      if (req !== mentionReqRef.current) return;
      setMentionItems(fileItems(files, t.query));
      setMentionIndex(0);
    } catch {
      if (req === mentionReqRef.current) setMentionItems([]);
    }
  }

  /**
   * 依据光标处的文本重算浮层。
   *
   * `@` 仍是文件引用；`/` 现在先出**根命令**，精确命中某个别名
   * （`/skill`、`/目标`…）才进入二级面板。参数带空格也支持，因为
   * findSlashTrigger 交给 resolveSlashQuery 的是整段 query。
   */
  function updateTrigger(line: string, caret: number) {
    if (dismissedRef.current !== line) dismissedRef.current = null;

    const at = findTrigger(line, caret);
    if (at?.char === "@") {
      closeCommand();
      setTrigger(at);
      void loadMentions(at);
      return;
    }
    closeMentions();

    const slash = findSlashTrigger(line, caret);
    const dismissed = dismissedRef.current === line;
    if (slash && !dismissed) {
      const res = resolveSlashQuery(slash.query);
      // Work 固定受限 Build 形态：`/mode` 不弹二级面板；技能加载保留
      const blocked = isWork && res.command === "mode";
      if (!blocked && (res.command || res.matches.length > 0)) {
        setCmd({
          view: res.command ?? "root",
          source: "slash",
          query: res.command ? res.args : slash.query,
          start: slash.start,
          end: slash.end,
        });
        setCmdIndex(0);
        return;
      }
    }
    // 加号打开的面板：焦点留在输入框，继续输入只作过滤词，不关面板
    if (cmd?.source === "plus") {
      const base = plusBaseRef.current;
      const filter = line.startsWith(base) ? line.slice(base.length) : line;
      setCmd((c) =>
        c && c.source === "plus" ? { ...c, query: filter.trim() } : c,
      );
      setCmdIndex(0);
      return;
    }
    closeCommand();
  }

  /** 两条编辑路径共用的变化入口。programmatic = 外部写入，只同步文本。 */
  function handleSnapshot(s: EditorSnapshot, programmatic: boolean) {
    lastSnapshotRef.current = s;
    setValue(s.markdown);
    if (programmatic) {
      closeCommand();
      closeMentions();
      return;
    }
    updateTrigger(s.line, s.caret);
  }

  function handleTextareaChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const text = e.currentTarget.value;
    const caret = e.currentTarget.selectionStart ?? text.length;
    handleSnapshot(
      { line: text, caret, markdown: text, indentable: false },
      false,
    );
  }

  /**
   * 替换一段文本。programmatic=true 时打标签，让 Lexical 的 OnChange
   * 只同步内容、不重新弹面板；false 用于「选中根命令 → 插入 /skill 」，
   * 需要让下一次解析把面板推进到二级。
   */
  function replaceRange(
    start: number,
    end: number,
    insert: string,
    programmatic: boolean,
  ) {
    const editor = editorRef.current;
    if (editor) {
      replaceTrigger(editor, start, end, insert, programmatic);
      return; // Lexical 的 OnChange 负责后续
    }
    const cur = valueRef.current;
    const next = cur.slice(0, start) + insert + cur.slice(end);
    setValue(next);
    if (programmatic) {
      closeCommand();
      closeMentions();
    } else {
      updateTrigger(next, start + insert.length);
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const caret = start + insert.length;
      el.setSelectionRange(caret, caret);
    });
  }

  function applyText(next: string) {
    setValue(next);
    if (editorRef.current) setEditorMarkdown(editorRef.current, next);
    closeCommand();
    closeMentions();
  }

  function submit() {
    const text = valueRef.current.trim();
    if (busy) return;
    const parsingDoc = docs.some((d) => d.status === "parsing");
    if (parsingDoc) return;
    const hasDocs = hasReadyDoc(docs);
    // 没内容也没附件就发不出去；没定工作区同样不行。
    if (!text && !hasDocs && attachments.length === 0) return;
    if (!workspace) return;
    // 文档附件把解析出的正文/表格拼进消息正文（Work 办公闭环）
    const finalText = docs.length > 0 ? formatDocumentContext(docs, text) : text;
    const imgs: ImageRef[] = attachments.map(({ id: _id, ...rest }) => rest);
    // 无附件时保持单参数调用（历史行为，测试与既有调用方都按这个签名断言）。
    if (onSubmit) {
      if (imgs.length) onSubmit(finalText, imgs);
      else onSubmit(finalText);
    } else if (imgs.length) {
      onSend(finalText, imgs);
    } else {
      onSend(finalText);
    }
    applyText("");
    saveInputDraft(sessionId, "");
    setAttachments([]);
    if (docs.length > 0) onClearDocuments?.();
  }

  /** Work：`+` 打开文件选择器（txt/md/docx/xlsx/pdf），交给 store 解析为附件。 */
  async function pickDocuments() {
    try {
      const picked = await openDialog({
        multiple: true,
        title: "添加文档",
        filters: [{ name: "文档", extensions: DOC_PICKER_EXTENSIONS }],
      });
      const paths = (Array.isArray(picked) ? picked : picked ? [picked] : []).filter(
        (p): p is string => typeof p === "string" && isDocPath(p),
      );
      if (paths.length > 0) onAddDocuments?.(paths);
    } catch (e) {
      notify("error", `选择文档失败：${String(e)}`);
    }
    focusInput();
  }

  /** 粘贴图片：从剪贴板取出图片文件，生成缩略图 chip（无真实路径，用 blob URL）。 */
  function handlePaste(e: ClipboardEvent<HTMLDivElement>) {
    const dt = e.clipboardData;
    if (!dt) return;
    const files = Array.from(dt.items)
      .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
      .map((it) => it.getAsFile())
      .filter((f): f is File => !!f);
    if (files.length === 0) return;
    e.preventDefault();
    const added = files.map<Attachment>((f) => ({
      id: crypto.randomUUID(),
      name: f.name || `pasted-image-${Date.now()}.png`,
      url: URL.createObjectURL(f),
    }));
    setAttachments((prev) => [...prev, ...added]);
  }

  /**
   * 文件面板条目拖进输入框：读取 application/x-aura-path（或 text/plain 的 @路径），
   * 转成 `@/相对路径` 引用追加到输入框。只接受以 `/` 开头的面板相对路径，
   * 其余文本拖放维持浏览器默认行为。
   */
  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    const types = e.dataTransfer?.types;
    if (!types) return;
    if (types.includes("application/x-aura-path") || types.includes("text/plain")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    const dt = e.dataTransfer;
    if (!dt) return;
    const auraPath = dt.getData("application/x-aura-path").trim();
    const plain = dt.getData("text/plain").trim().replace(/^@/, "");
    const raw = auraPath || plain;
    if (!raw || raw.includes("\n") || !raw.startsWith("/")) return;
    e.preventDefault();
    const attachment = formatFileAttachment([raw]);
    const cur = valueRef.current;
    applyText(cur.trim() ? `${cur} ${attachment}` : attachment);
    focusInput();
  }

  /** 选中面板条目后的收尾：清掉触发词（plus 来源则按需插入文本）。 */
  function finishCommand(insert = "") {
    const c = cmd;
    closeCommand();
    if (!c) return;
    if (c.source === "slash") {
      replaceRange(c.start, c.end, insert, true);
    } else if (insert) {
      const editor = editorRef.current;
      if (editor) insertAtCaret(editor, insert);
      else setValue(valueRef.current + insert);
    }
  }

  async function runExport() {
    try {
      const ok = await downloadSessionZip(sessionId, sessionTitle);
      if (ok) notify("ok", "日志已导出");
    } catch (e) {
      notify("error", `导出失败：${String(e)}`);
    }
  }

  async function saveGoal(text: string) {
    const trimmed = text.trim();
    try {
      await setSessionGoal(sessionId, trimmed);
      goalRef.current = trimmed;
      setGoal(trimmed);
    } catch (e) {
      notify("error", `目标保存失败：${String(e)}`);
    }
    finishCommand("");
  }

  /** 展开 MCP 提示词并追加到当前输入，由用户看过再自行发送。 */
  async function insertPrompt(
    p: McpPromptItemView,
    args: Record<string, string>,
  ) {
    try {
      const messages = await getPrompt(p.server_id, p.name, args, sessionId);
      const text = promptPlainText(messages);
      if (!text.trim()) {
        notify("error", "服务器返回了空的提示词内容");
        return;
      }
      const cur = valueRef.current.trim();
      applyText(cur ? `${cur}\n\n${text}` : text);
    } catch (e) {
      notify("error", errorText(e));
    } finally {
      setPromptDialog(null);
    }
  }

  function clearPlusFilter() {
    if (cmd?.source !== "plus") return;
    const base = plusBaseRef.current;
    if (valueRef.current === base) return;
    setValue(base);
    if (editorRef.current) setEditorMarkdown(editorRef.current, base);
  }

  function focusInput() {
    if (editorRef.current) editorRef.current.focus();
    else textareaRef.current?.focus();
  }

  function pickCommand(item: CommandItem) {
    const c = cmd;
    if (!c) return;
    // 加号面板里输入的是过滤词，执行任意命令前先恢复原草稿，不把过滤词留在输入框
    if (c.source === "plus") clearPlusFilter();
    // MCP 提示词不是内置 slash 命令，必须在 id → CommandId 转换之前拦下。
    if (item.id.startsWith("mcp-prompt:")) {
      const p = mcpPrompts.find((x) => mcpPromptCommandId(x) === item.id);
      // 由 `/` 触发时把触发词替掉，否则展开的文本前面会挂着一个孤零零的 /
      if (c.source === "slash") replaceRange(c.start, c.end, "", true);
      else closeCommand();
      if (p) {
        if (p.arguments.length > 0) setPromptDialog(p);
        else void insertPrompt(p, {});
      }
      return;
    }
    if (c.view === "root") {
      const id = item.id as CommandId;
      if (c.source === "plus") {
        setCmd({ ...c, view: id, query: "" });
        setCmdIndex(0);
      } else {
        const alias = SLASH_COMMANDS.find((x) => x.id === id)?.aliases[0] ?? id;
        replaceRange(c.start, c.end, `/${alias} `, false);
      }
      return;
    }
    switch (c.view) {
      case "skill":
        recordUse(`skill:${item.id}`);
        finishCommand(`/${item.id} `);
        break;
      case "model":
        onModelChange(item.id);
        finishCommand();
        break;
      case "mode":
        onModeChange(item.id as Mode);
        finishCommand();
        break;
      case "export":
        finishCommand();
        void runExport();
        break;
      case "goal":
        break;
    }
  }

  function pickMention(item: MentionItem) {
    const t = trigger;
    if (!t) return;
    closeMentions();
    replaceRange(t.start, t.end, `${item.insert} `, true);
  }

  function openPlusMenu() {
    // 再点一次触发按钮 = 收起（与点击空白处一致，过滤词回溯为原草稿）
    if (cmd?.source === "plus") {
      clearPlusFilter();
      closeCommand();
      focusInput();
      return;
    }
    closeMentions();
    dismissedRef.current = null;
    plusBaseRef.current = valueRef.current;
    setCmd({ view: "root", source: "plus", query: "", start: -1, end: -1 });
    setCmdIndex(0);
    // 打开后焦点留在输入框，继续输入即可过滤命令
    focusInput();
  }

  function dismiss() {
    dismissedRef.current = lastSnapshotRef.current.line;
    clearPlusFilter();
    closeCommand();
    closeMentions();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.nativeEvent.isComposing) return;

    // 命令面板优先：浮层开着时回车是「选中」，不是「发送」。
    if (cmd) {
      if (e.key === "ArrowDown" && activeItems.length > 0) {
        consume(e);
        setCmdIndex((i) => (i + 1) % activeItems.length);
        return;
      }
      if (e.key === "ArrowUp" && activeItems.length > 0) {
        consume(e);
        setCmdIndex((i) => (i - 1 + activeItems.length) % activeItems.length);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        consume(e);
        const item = activeItems[cmdIndex] ?? activeItems[0];
        if (item) pickCommand(item);
        return; // goal 面板由它自己的输入框接管回车
      }
      if (e.key === "Escape") {
        consume(e);
        dismiss();
        return;
      }
      // 面板开着时 Tab 只关面板、不拦默认行为：吞掉 Tab 等于把
      // 键盘用户锁在输入框里（WCAG 2.1.2 无键盘陷阱）。
      if (e.key === "Tab") {
        closeCommand();
        return;
      }
    }

    // @ 文件面板开着时，方向键与回车归它。
    if (mentionItems.length > 0) {
      if (e.key === "ArrowDown") {
        consume(e);
        setMentionIndex((i) => (i + 1) % mentionItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        consume(e);
        setMentionIndex((i) => (i - 1 + mentionItems.length) % mentionItems.length);
        return;
      }
      // 长文件列表靠逐键上下太慢：PageUp/PageDown 一次跨 8 条。
      // 用 clamp 而非取模，翻到头就停住，不会从末尾绕回开头。
      if (e.key === "PageDown" && mentionItems.length > 1) {
        consume(e);
        setMentionIndex((i) => Math.min(i + MENTION_PAGE_STEP, mentionItems.length - 1));
        return;
      }
      if (e.key === "PageUp" && mentionItems.length > 1) {
        consume(e);
        setMentionIndex((i) => Math.max(i - MENTION_PAGE_STEP, 0));
        return;
      }
      if (e.key === "Tab") {
        // 只选中当前候选，**不** consume：Tab 必须继续把焦点移出输入框
        // （WCAG 2.1.2 无键盘陷阱），吞掉它等于把键盘用户锁在这里。
        pickMention(mentionItems[mentionIndex] ?? mentionItems[0]);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        consume(e);
        pickMention(mentionItems[mentionIndex] ?? mentionItems[0]);
        return;
      }
      if (e.key === "Escape") {
        consume(e);
        closeMentions();
        return;
      }
    }

    // 上方向键召回上一条输入，仅在输入框为空时生效。
    if (e.key === "ArrowUp" && !valueRef.current && lastUserMessage) {
      consume(e);
      applyText(lastUserMessage);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      consume(e);
      submit();
    }
  }

  // v0.8.1 P10：输入框与候选 listbox 的读屏联动。焦点始终留在输入框，
  // 因此用 aria-activedescendant 告诉读屏「当前高亮的是哪一项」。
  const activeListbox = cmd
    ? COMMAND_LISTBOX_ID
    : mentionItems.length > 0
      ? MENTION_LISTBOX_ID
      : undefined;
  const activeListboxIndex = cmd ? cmdIndex : mentionIndex;
  const listboxA11y = activeListbox
    ? {
        id: activeListbox,
        activeId: listboxOptionId(activeListbox, activeListboxIndex),
        expanded: true,
      }
    : undefined;

  const placeholder = isWork
    ? "拖入文档或输入办公任务..."
    : mode === "plan"
      ? "描述你想做的事，先让 Aura 给出计划…"
      : mode === "build"
        ? "描述要执行的任务…"
        : "输入消息…";

  // 底座条的工作区只显示目录名（完整路径放 title/点击选择里）
  const workspaceName = workspace
    ? (workspace.split(/[\\/]/).filter(Boolean).pop() ?? workspace)
    : "";

  // v0.9.0：命令面板全局点击外部立即收起（面板与触发按钮内除外；
  // 输入框本身也算触发器——焦点留在输入框继续打字过滤）。
  useEffect(() => {
    if (!cmd) return;
    function onPointerDown(e: PointerEvent) {
      const t = e.target as Node | null;
      if (!t) return;
      const panel = document.getElementById(COMMAND_LISTBOX_ID);
      if (panel?.contains(t)) return;
      if (plusBtnRef.current?.contains(t)) return;
      if (textareaRef.current?.contains(t)) return;
      const root = editorRef.current?.getRootElement?.();
      if (root?.contains(t)) return;
      clearPlusFilter();
      closeCommand();
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [cmd]);

  return (
    <div
      data-spotlight="input-area"
      className={variant === "inline" ? "w-full" : "px-6 pb-5 pt-3"}
    >
      {/* 编辑历史消息时的提示条 */}
      {editing && (
        <AlertBar
          variant="edit"
          className={`mx-auto mb-2 ${CONTENT_WIDTH}`}
          icon={<Pencil size={12} />}
          action={
            onCancelEdit && (
              <button
                type="button"
                onClick={onCancelEdit}
                className="rounded-md border border-line px-2 py-0.5 text-xs text-secondary transition-colors hover:border-brand hover:text-brand"
              >
                取消
              </button>
            )
          }
        >
          <span className="text-primary">正在编辑之前的消息，发送后将替换它</span>
        </AlertBar>
      )}
      {exampleHint && (
        <div
          data-testid="example-prompt-hint"
          className={`mx-auto mb-2 flex items-center justify-between gap-2 ${CONTENT_WIDTH} rounded-md border border-subtle bg-elevated px-3 py-1.5 text-xs text-secondary`}
        >
          <span className="min-w-0 truncate">
            已填入示例：{exampleHint.prompt}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setValue(exampleHint.previous);
                if (editorRef.current) {
                  setEditorMarkdown(editorRef.current, exampleHint.previous);
                }
                setExampleHint(null);
                const rec = examplePromptsRef.current;
                if (rec) {
                  rec.prompts = rec.prompts.filter(
                    (p) => p !== exampleHint.prompt,
                  );
                  if (rec.prompts.length === 0) examplePromptsRef.current = null;
                }
              }}
              className="rounded-md border border-line px-2 py-0.5 text-secondary transition-colors hover:border-brand hover:text-brand"
            >
              撤销
            </button>
            <button
              type="button"
              onClick={() => {
                setValue("");
                if (editorRef.current) setEditorMarkdown(editorRef.current, "");
                setExampleHint(null);
                examplePromptsRef.current = null;
              }}
              className="rounded-md border border-line px-2 py-0.5 text-secondary transition-colors hover:border-danger hover:text-danger"
            >
              清空
            </button>
          </span>
        </div>
      )}
      <GoalBar
        goal={goal}
        onEdit={() => {
          setCmd({
            view: "goal",
            source: "plus",
            query: goal,
            start: -1,
            end: -1,
          });
          setCmdIndex(0);
        }}
        onClear={() => void saveGoal("")}
      />
      {/* @ 文件引用浮层 */}
      {mentionItems.length > 0 && trigger && (
        <MentionMenu
          kind={trigger.kind}
          items={mentionItems}
          activeIndex={mentionIndex}
          onPick={pickMention}
          onHover={setMentionIndex}
        />
      )}
      {/* / 命令 / 加号共用的面板；鼠标与键盘走同一份 pickCommand。 */}
      {cmd && (
        <CommandMenu
          title={CMD_TITLES[cmd.view]}
          items={activeItems}
          activeIndex={cmdIndex}
          onHover={setCmdIndex}
          onPick={pickCommand}
          header={
            cmd.view === "goal" ? (
              <GoalPanel
                initial={cmd.query}
                onSave={(text) => void saveGoal(text)}
                onClear={() => void saveGoal("")}
              />
            ) : undefined
          }
          hint={
            cmd.view === "skill" && skills.length === 0
              ? "正在加载技能…"
              : CMD_HINT
          }
          emptyText={
            cmd.view === "model" && models.length === 0
              ? "还没有可用模型，请先在设置页添加"
              : undefined
          }
        />
      )}
      {/* MCP 提示词参数表单：独立浮层，避免被输入框的键盘导航抢按键 */}
      {promptDialog && (
        <McpPromptArgsDialog
          prompt={promptDialog}
          onSubmit={(args) => void insertPrompt(promptDialog, args)}
          onCancel={() => setPromptDialog(null)}
        />
      )}
      {/* Work 文档附件条：解析中 / 已解析（类型·大小 / 截断）/ 失败 与移除 */}
      {isWork && docAttachments.length > 0 && (
        <div
          aria-label="文档附件"
          className={`mx-auto mb-2 flex flex-wrap gap-2 ${CONTENT_WIDTH}`}
        >
          {docAttachments.map((a) => {
            const failed = a.status === "error";
            return (
              <div
                key={a.id}
                title={failed ? a.error : a.path}
                className={`flex max-w-full items-center gap-2 rounded-tag border px-2 py-1.5 ${
                  failed
                    ? "border-danger-border bg-danger-bg"
                    : "border-subtle bg-elevated"
                }`}
              >
                {a.status === "parsing" ? (
                  <LoaderCircle
                    size={14}
                    aria-hidden
                    className="shrink-0 animate-spin text-secondary"
                  />
                ) : (
                  <FileText
                    size={14}
                    aria-hidden
                    className={`shrink-0 ${failed ? "text-danger" : "text-primary-500"}`}
                  />
                )}
                <span
                  className="max-w-[12rem] truncate text-xs text-primary"
                  title={a.name}
                >
                  {a.name}
                </span>
                <span
                  className={`max-w-[14rem] shrink-0 truncate text-xs ${
                    failed ? "text-danger" : "text-tertiary"
                  }`}
                  title={failed ? a.error : undefined}
                >
                  {a.status === "parsing"
                    ? "解析中…"
                    : failed
                      ? "解析失败"
                      : `${docKindLabel(a.kind)}${
                          a.size !== undefined ? ` · ${formatDocSize(a.size)}` : ""
                        }${a.truncated ? " · 已截断" : ""}`}
                </span>
                <button
                  type="button"
                  onClick={() => onRemoveDocument?.(a.id)}
                  aria-label={`移除文档 ${a.name}`}
                  className="shrink-0 rounded p-0.5 text-secondary transition-colors hover:bg-bubble hover:text-danger"
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
      )}
      {/* 图片附件 chip：粘贴 / 拖放图片后出现在输入框上方 */}
      {attachments.length > 0 && (
        <div className={`mx-auto mb-2 flex flex-wrap gap-2 ${CONTENT_WIDTH}`}>
          {attachments.map((a) => (
            <div
              key={a.id}
              className="flex items-center gap-2 rounded-tag border border-line bg-surface px-2 py-1.5"
            >
              <img
                src={a.path ? assetUrl(a.path) : a.url}
                alt={a.name}
                className="h-9 w-9 shrink-0 rounded object-cover"
              />
              <span className="max-w-[10rem] truncate text-xs text-primary" title={a.name}>
                {a.name}
              </span>
              <button
                type="button"
                onClick={() => setAttachments((p) => p.filter((x) => x.id !== a.id))}
                aria-label="移除附件"
                className="shrink-0 rounded p-0.5 text-secondary transition-colors hover:bg-bubble hover:text-danger"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      {/* 叠层复合容器（WorkBuddy 方案）：
          外层统一 16px 圆角/边框/阴影；内层主白卡自带圆角并覆盖灰底座上沿 6px，
          灰底座 bg-subtle 高 44px（露出 38px），被主卡底部覆盖形成柔和叠层。 */}
      <div
        onPaste={handlePaste}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        className={`relative mx-auto ${CONTENT_WIDTH} overflow-hidden rounded-card border border-default bg-subtle shadow-sm transition-[border-color,box-shadow] duration-150 focus-within:border-primary-500/45 focus-within:ring-2 focus-within:ring-primary-500/[0.08]`}
      >
        <div className={`relative z-10 w-full ${CONTENT_WIDTH} rounded-card border-b border-subtle bg-elevated`}>
        <div className="px-4 pb-2 pt-3.5">
          {markdownLive ? (
            <MarkdownEditor
              initialValue={value}
              editorRef={editorRef}
              onChange={handleSnapshot}
              onKeyDown={handleKeyDown}
              placeholder={placeholder}
              listboxA11y={listboxA11y}
            />
          ) : (
            <textarea
              ref={textareaRef}
              rows={1}
              value={value}
              onChange={handleTextareaChange}
              onKeyDown={handleKeyDown}
              placeholder={placeholder}
              aria-label="消息输入框"
              aria-haspopup={activeListbox ? "listbox" : undefined}
              aria-expanded={activeListbox ? true : undefined}
              aria-controls={activeListbox}
              aria-activedescendant={listboxA11y?.activeId}
              aria-autocomplete={activeListbox ? "list" : undefined}
              spellCheck={false}
              autoCorrect="off"
              autoComplete="off"
              className="max-h-[33vh] min-h-19 w-full resize-none overflow-y-auto bg-transparent text-md leading-[1.65] outline-none placeholder:text-tertiary"
            />
          )}
        </div>
        {/* 主卡核心操作栏（8px 10px）：左侧 + 与模式分段；右侧模型胶囊与发送。
            flex-wrap：窄屏时右侧控件折行而不是被挤掉。 */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2">
          <div className="flex items-center gap-2">
            {/* 加号：Code 打开 `/` 命令面板；Work 打开文档选择器（添加文档） */}
            <button
              ref={plusBtnRef}
              type="button"
              onClick={isWork ? () => void pickDocuments() : openPlusMenu}
              aria-label={isWork ? "添加文档" : "插入命令"}
              title={isWork ? "添加文档（txt / md / docx / xlsx / pdf）" : "插入命令"}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-subtle bg-elevated text-secondary transition-colors duration-150 hover:bg-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/30"
            >
              <Plus size={14} aria-hidden />
            </button>
            {!isWork && <ModeTabs mode={mode} onChange={onModeChange} />}
          </div>
          <div className="flex min-w-0 items-center gap-3">
            <ModelSelect
              models={models}
              selectedModel={selectedModel}
              onChange={onModelChange}
            />
            {busy ? (
              <button
                type="button"
                onClick={onStop}
                aria-label="停止生成"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-subtle bg-elevated text-secondary transition-colors duration-150 hover:bg-muted hover:text-primary"
              >
                <Square size={14} />
              </button>
            ) : (
              <button
                type="button"
                onClick={submit}
                disabled={
                  (!value.trim() &&
                    attachments.length === 0 &&
                    !hasReadyDoc(docs)) ||
                  !workspace ||
                  docs.some((d) => d.status === "parsing")
                }
                aria-label={workspace ? "发送" : "请先选择工作区"}
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150 ${
                  workspace &&
                  !docs.some((d) => d.status === "parsing") &&
                  (value.trim().length > 0 ||
                    attachments.length > 0 ||
                    hasReadyDoc(docs))
                    ? "bg-primary-500 text-inverse hover:bg-primary-600"
                    : "bg-muted text-tertiary"
                }`}
              >
                <ArrowUp size={14} />
              </button>
            )}
          </div>
        </div>
        </div>
        {/* 灰底座条：仅放上下文（工作区 / 目录）。-mt-1.5（6px）让上沿被主白卡
            底部盖住；h-11 露出的可见高度约 38px；内容按 pt-1.5 在可见区域内居中。
            工作区锁定后保留静态名称，不提供切换入口。 */}
        <div className="relative -mt-1.5 flex h-11 items-center gap-2 rounded-card bg-subtle px-2.5 pt-1.5">
          {!workspaceLocked ? (
            <WorkspaceSelect
              workspace={workspace}
              onChange={onWorkspaceChange}
            />
          ) : workspaceName ? (
            <span
              className="flex min-w-0 items-center gap-1.5 px-1.5 py-0.5 text-sm text-secondary"
              title={workspace}
            >
              <FolderOpen size={14} className="shrink-0" aria-hidden />
              <span className="max-w-28 truncate">{workspaceName}</span>
            </span>
          ) : null}
        </div>
      </div>
      {/* 状态/快捷键行：仅进入对话后显示（空状态隐藏统计行）。
          快捷键收敛为发送/换行，切模式提示放 title tooltip。 */}
      {showStatus && (
        <div className={`mx-auto mt-2.5 flex ${CONTENT_WIDTH} items-center justify-between gap-3`}>
          <div className="flex min-w-0 items-center gap-2 text-tertiary">
            <StatsPills />
            <span aria-hidden="true" className="text-xs opacity-50">
              ·
            </span>
            <TurnUsagePanel />
            <ContextWaterBar
              contextLimit={
                models.find((m) => m.key === selectedModel)?.context_limit ??
                models.find((m) => m.id === selectedModel)?.context_limit
              }
            />
          </div>
          <p
            className="shrink-0 text-xs font-normal text-tertiary"
            title={`切模式：${bindings.cycleMode}`}
          >
            Enter 发送 · Shift+Enter 换行
          </p>
        </div>
      )}
    </div>
  );
}
