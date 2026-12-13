/** 对话外壳的公共类型：刻意不含会话 ID 之外的东西——工作区、工具、路径都属于应用层。 */

export type MessageRole = "user" | "assistant";

export interface ChatMessage {
  id: string;
  role: MessageRole;
  /** Markdown 原文；渲染交给 MessageBubble 内部的 Markdown */
  content: string;
  /** 已格式化的时间字符串，组件不自己取时钟，便于测试与假数据 */
  time?: string;
}

export interface Conversation {
  id: string;
  title: string;
  /** 已格式化，例如「刚刚」/「昨天」 */
  when?: string;
}
