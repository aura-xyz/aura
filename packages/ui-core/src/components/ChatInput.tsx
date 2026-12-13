/**
 * 极简输入框：多行、Enter 发送、Shift+Enter 换行。
 *
 * Code 版的 InputArea 带 @ 引用、斜杠命令、附件与工作区选择，那些都是
 * 编程语义；Work 版只需要「打字 → 发送」。
 */
import { useRef, useState, type KeyboardEvent } from "react";
import { ArrowUp } from "lucide-react";

export default function ChatInput({
  onSend,
  placeholder = "输入消息…",
  disabled = false,
}: {
  onSend: (text: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  const canSend = text.trim().length > 0 && !disabled;

  function submit() {
    if (!canSend) return;
    onSend(text.trim());
    setText("");
    if (ref.current) ref.current.style.height = "auto";
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <div className="flex items-end gap-2 rounded-card border border-line bg-surface p-2 shadow-sm focus-within:border-brand/50">
      <textarea
        ref={ref}
        value={text}
        rows={1}
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value);
          const el = e.currentTarget;
          el.style.height = "auto";
          el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
        }}
        onKeyDown={onKeyDown}
        className="max-h-[200px] min-h-[24px] flex-1 resize-none bg-transparent px-1.5 py-1 text-sm leading-relaxed outline-none placeholder:text-subtle"
      />
      <button
        type="button"
        aria-label="发送"
        disabled={!canSend}
        onClick={submit}
        className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-brand text-white transition-opacity disabled:opacity-30"
      >
        <ArrowUp size={15} strokeWidth={2.2} />
      </button>
    </div>
  );
}
