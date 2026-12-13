/**
 * @aura/ui-core：Aura Code 与 Aura Work 共用的界面基础层。
 *
 * 只收「不知道业务是什么」的东西：排版、气泡、输入框、侧栏骨架、
 * 窗口标题栏与设计令牌。工作区、白名单、Git、终端、代码 Diff 等
 * 编程语义一律不进这里——Work 版不得因为复用而继承这些概念。
 */

// 内容呈现
export { default as Markdown } from "./components/Markdown";
export { default as CodeBlockShell } from "./components/CodeBlockShell";
export { default as CopyButton } from "./components/CopyButton";
export { ReasoningRow } from "./components/ReasoningRow";
export { default as ScrollToBottom, NEAR_BOTTOM_PX } from "./components/ScrollToBottom";

// 对话外壳
export { default as MessageBubble } from "./components/MessageBubble";
export { default as ChatInput } from "./components/ChatInput";
export { default as ChatSidebar } from "./components/ChatSidebar";
export type { ChatMessage, Conversation, MessageRole } from "./components/chatTypes";

// 基础控件
export { default as AlertBar } from "./components/AlertBar";
export type { AlertVariant } from "./components/AlertBar";
export { default as Switch } from "./components/Switch";
export { default as Select } from "./components/Select";
export type { SelectOption } from "./components/Select";
export { default as TitleBar } from "./components/TitleBar";

// 纯逻辑（可单测，不含 React）
export { copyText } from "./lib/clipboard";
export { countLines, foldPreview, shouldFold } from "./lib/codeBlock";
export { langLabel } from "./lib/langLabels";
export { hasUnclosedFence, splitMarkdown } from "./lib/markdownSegments";
export { APP_VERSION } from "./lib/version";
export { resolveDesktop, resetDesktopCache, type Desktop } from "./lib/platform";
