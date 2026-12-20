/**
 * Work · 网页研究面板（v0.9.0 占位，P4 完整实现）。
 */
import { NotebookPen } from "lucide-react";

export default function ResearchPanel(_props: { sessionId: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center">
      <NotebookPen size={20} className="text-tertiary" aria-hidden />
      <p className="text-sm font-medium text-primary">网页研究</p>
      <p className="text-xs leading-relaxed text-secondary">
        在浏览器中摘录网页内容后，会在这里整理成笔记。
      </p>
    </div>
  );
}
