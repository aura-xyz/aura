/**
 * 消息气泡。Work 版只有「用户 / 助手」两态，因此这里不认工具调用、版本切换
 * 这类 Code 版语义——需要那些能力的界面自己组合，不要往气泡里塞。
 *
 * 用户侧用 `bg-bubble-user`（品牌 20% 着色），助手侧不铺底色：长文阅读时
 * 底色比留白更消耗注意力。
 */
import CopyButton from "./CopyButton";
import Markdown from "./Markdown";
import type { ChatMessage } from "./chatTypes";

export default function MessageBubble({
  message,
  markdown = true,
}: {
  message: ChatMessage;
  /** 关掉可按纯文本渲染（假数据或只读预览用） */
  markdown?: boolean;
}) {
  const isUser = message.role === "user";
  return (
    <div className={`group flex w-full ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`flex min-w-0 max-w-[85%] flex-col gap-1 ${isUser ? "items-end" : "items-start"}`}>
        <div
          className={
            isUser
              ? "rounded-card bg-bubble-user px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap break-words"
              : "min-w-0 text-sm leading-relaxed"
          }
        >
          {isUser || !markdown ? (
            <span className="whitespace-pre-wrap break-words">{message.content}</span>
          ) : (
            <Markdown content={message.content} />
          )}
        </div>
        <div
          className={`flex items-center gap-2 text-[11px] text-subtle ${
            isUser ? "flex-row-reverse" : ""
          }`}
        >
          {message.time && <span>{message.time}</span>}
          <span className="opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            <CopyButton text={message.content} />
          </span>
        </div>
      </div>
    </div>
  );
}
