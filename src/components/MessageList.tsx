import { memo, useCallback, useDeferredValue, useMemo } from "react";
import { LoaderCircle, Pencil } from "lucide-react";
import { useStore, type Block, type ChatMessage } from "../store";
import { plainTextOf } from "../lib/messageText";
import { stripProtocolTags } from "../lib/protocolTags";
import { CONTENT_WIDTH } from "../lib/layout";
import { originalQuestion, userIndexForAssistant } from "../lib/history";
import { groupBlocks } from "../lib/toolCalls";
import { ActionRow, ErrorRow, NoticeRow } from "./ActionRow";
import Markdown from "./Markdown";
import MessageActions from "./MessageActions";
import VersionSwitcher from "./VersionSwitcher";
import { ReasoningRow } from "./ReasoningRow";
import { ToolCallsGroup } from "./ToolCallsGroup";

/** 单个非工具块的行渲染，key 由调用方按原下标给出 */
function renderBlock(block: Block, key: number | string, running: boolean) {
  switch (block.kind) {
    case "text": {
      // 兜底剥离协议标签：旧历史会话或模型回显的 `<answer>` 不能当正文展示
      const content = stripProtocolTags(block.text).trim();
      return content ? <Markdown key={key} content={content} /> : null;
    }
    case "action":
      // 正常路径下相邻 action 已被 ToolCallsGroup 接管，这里是兜底：
      // renderBlock 无 default 分支，漏掉 case 会静默不渲染。
      return (
        <ActionRow
          key={key}
          text={block.text}
          ok={block.ok}
          detail={block.detail}
          durationMs={block.durationMs}
          diff={block.diff}
        />
      );
    case "notice":
      return <NoticeRow key={key} text={block.text} />;
    case "error":
      return <ErrorRow key={key} text={block.text} detail={block.detail} />;
    case "thinking":
      return <ReasoningRow key={key} text={block.text} running={running} />;
  }
}

// 以下两个组件必须 memo：store 的打字机每 30ms 触发一次 setState，
// 消息流里的每一条都会跟着重新 render。而 store 的 appendBlocks
// 对「非当前消息」保持对象引用不变（只 map 出新的顶层数组），
// 因此浅比较能拦住历史消息——连带其中的 Markdown 不会被重新解析。
// 没有 memo 时，长对话里历史越久、流式输出时越卡：任务越长越慢。
const UserBubble = memo(function UserBubble({
  content,
  userIndex,
}: {
  content: string;
  /**
   * 该消息是第几条用户消息（1-based）。
   *
   * 传**序号**而不是回调：回调每次渲染都是新函数，会让 memo 的浅比较
   * 失效，历史消息跟着重渲染——连带其中的 Markdown 被重新解析。
   * 动作由组件内部从 store 取。
   */
  userIndex: number;
}) {
  const { beginEdit } = useStore();
  // data-turn 是右侧时间线的跳转锚点，序号与 turnRail.buildTurnItems
  // 的 1-based 轮次一一对应。别改成 0-based，否则点击会跳错一轮。
  return (
    <div className="group flex flex-col items-end gap-1" data-turn={userIndex}>
      <div
        data-ctx-message={content}
        className="max-w-[min(75%,75ch)] whitespace-pre-wrap break-words rounded-card bg-bubble-user px-4 py-3 text-md leading-relaxed"
      >
        {content}
      </div>
      <div className="pointer-events-none flex justify-end opacity-0 transition-opacity duration-150 focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
        <button
          type="button"
          onClick={() => beginEdit(userIndex, content)}
          aria-label="编辑这条消息"
          className="pointer-events-auto inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-xs text-secondary transition-colors hover:border-brand hover:text-brand"
        >
          <Pencil size={12} className="shrink-0" />
          <span>编辑</span>
        </button>
      </div>
    </div>
  );
});

const AssistantMessage = memo(function AssistantMessage({
  blocks,
  pending,
  waiting,
  userIndex,
  question,
  onRegenerate,
  messageId,
  versions,
}: {
  blocks: Block[];
  pending: boolean;
  /** 本地模型等待首字的瞬时文案；空表示不显示等待行 */
  waiting?: string | null;
  /** 触发这条回答的用户消息序号（1-based）；无则 undefined */
  userIndex?: number;
  /** 触发这条回答的原问题文本；无则 undefined */
  question?: string;
  /**
   * 重新生成的动作入口。由父级用 useCallback 统一提供，**引用稳定**。
   *
   * 不能在这里自己 useStore 取 actions：store 的 context value 每次
   * setState 都是新对象，订阅它等于每次打字机推进都重渲染，
   * memo 就白做了（MessageList.test.tsx 专门钉这条）。
   */
  onRegenerate: (userIndex: number, question: string) => void;
  /** 消息 id，供版本切换定位 */
  messageId?: string;
  /** 完整消息对象（含版本信息），供版本切换器渲染 */
  versions?: ChatMessage;
}) {
  const { switchMessageVersion } = useStore();

  /**
   * 流式正文重渲染是可打断的低优先级工作（v0.8.1 P04）。
   *
   * 用 useDeferredValue 而不是在 store 里给 setState 套 startTransition：
   * 流式 updater 与「动作卡片插在正文之后」的顺序强耦合，transition 被
   * 高优先级更新中断后会在新 base 上重放，文字可能排到卡片后面
   * （streamOrder.integration.test.tsx 钉的就是这条）。放在渲染层降级，
   * store 的提交顺序完全不动，用户输入/滚动仍优先于这一帧的解析。
   *
   * 历史消息的 blocks 引用恒定，deferred 值不变，不产生额外渲染。
   */
  const deferredBlocks = useDeferredValue(blocks);

  /**
   * 相邻工具调用收进一个折叠组。分组是纯函数，结果随 deferredBlocks 稳定；
   * 历史消息 blocks 引用不变 → 分组不变 → 折叠状态不会因为打字机而重置。
   */
  const groups = useMemo(() => groupBlocks(deferredBlocks), [deferredBlocks]);

  const handleRegenerate = useCallback(() => {
    if (userIndex === undefined || question === undefined) return;
    onRegenerate(userIndex, question);
  }, [onRegenerate, userIndex, question]);

  const handleSwitch = useCallback(
    (index: number) => {
      if (!messageId) return;
      switchMessageVersion(messageId, index);
    },
    [messageId, switchMessageVersion],
  );

  // 极简单行等待态：14px 线性图标 + 13px secondary，无背景/边框。
  const waitingLine = pending && waiting ? (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-1.5 text-[13px] leading-5 text-secondary"
    >
      <LoaderCircle size={14} className="shrink-0 animate-spin" aria-hidden />
      <span>{waiting}</span>
    </div>
  ) : null;

  if (deferredBlocks.length === 0) {
    // 仅等待首字期间显示等待态或呼吸光标；历史空消息不渲染
    if (!pending) return null;
    return (
      <div className="min-h-[1.6em] leading-relaxed">
        {waitingLine ?? <span className="aura-breathing-cursor" aria-hidden="true" />}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3" data-ctx-message={plainTextOf(deferredBlocks)}>
      {groups.map((g) =>
        g.kind === "toolCalls" ? (
          <ToolCallsGroup
            key={`tools-${g.startIndex}`}
            blocks={g.blocks}
            autoCollapse={g.autoCollapse}
          />
        ) : (
          renderBlock(
            g.block,
            g.index,
            pending && g.index === deferredBlocks.length - 1,
          )
        ),
      )}
      {waitingLine}
      {/* 悬停才出现的操作条。放最后一行之下，不占用正文流 */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {versions && <VersionSwitcher message={versions} onSwitch={handleSwitch} />}
        <MessageActions blocks={deferredBlocks} onRegenerate={handleRegenerate} />
      </div>
    </div>
  );
});

export default function MessageList() {
  const { activeSession, busy, resendFrom, waiting } = useStore();
  const messages = activeSession?.messages ?? [];
  const activeWaiting =
    waiting && waiting.sessionId === activeSession?.id ? waiting.text : null;

  /**
   * 重新生成的动作入口。所有 assistant 消息**共用这一个**——
   * 引用稳定是 memo 生效的前提（见 AssistantMessage 的注释）。
   * 具体是哪一条，由调用方以参数传进来。
   */
  const regenerate = useCallback(
    (userIndex: number, question: string) => {
      // archive: 旧回答归档为历史版本，用户可以切回去看
      void resendFrom(userIndex, question, { archive: true });
    },
    [resendFrom],
  );

  // 空会话由 App 渲染开始界面（StartScreen），这里不画。
  if (messages.length === 0) return null;

  const lastIndex = messages.length - 1;

  /**
   * 离屏消息跳过布局与绘制（v0.8.0 的止血措施）。
   *
   * 最后一条是正在流式写入的目标：给它上 content-visibility 会让每次
   * 追加都触发一次重新布局，占位高度也会跟着跳，所以只对历史消息生效。
   */
  const virtualClass = (i: number) => (i === lastIndex ? "" : "aura-msg-virtual");

  return (
    <div className={`mx-auto flex ${CONTENT_WIDTH} flex-col gap-6 px-6 py-6`}>
      {messages.map((m, i) => {
        // 序号：界面消息的 1-based 位置（分角色各自计数）。
        // 重新生成/编辑都要用它们定位到对应的用户消息。
        const userIndex = countBefore(messages, i, "user");
        const assistantIndex = countBefore(messages, i, "assistant");

        if (m.role === "user") {
          return (
            <div key={i} className={virtualClass(i)}>
              <UserBubble content={m.content} userIndex={userIndex} />
            </div>
          );
        }
        // 该回答由第几条用户消息触发，以及那个问题的原文。
        // 两个都是原始值/字符串引用，memo 浅比较能拦住。
        const srcUserIndex = userIndexForAssistant(messages, assistantIndex);
        const question =
          srcUserIndex === null ? undefined : originalQuestion(messages, srcUserIndex) ?? undefined;
        // group 让 MessageActions 的 group-hover 生效：指针进入这条消息
        // 整块才显示操作条，而不是只在按钮那一行生效
        return (
          <div key={i} className={`group ${virtualClass(i)}`}>
            <AssistantMessage
              blocks={m.blocks}
              pending={busy && i === lastIndex}
              waiting={busy && i === lastIndex ? activeWaiting : null}
              userIndex={srcUserIndex ?? undefined}
              question={question}
              onRegenerate={regenerate}
              messageId={m.id}
              versions={m}
            />
          </div>
        );
      })}
    </div>
  );
}

/** messages[0..before) 中该角色的条数（1-based 序号） */
function countBefore(
  messages: ChatMessage[],
  before: number,
  role: "user" | "assistant",
): number {
  let n = 0;
  for (let i = 0; i < before; i++) {
    if (messages[i].role === role) n += 1;
  }
  return n + 1;
}
