/**
 * Work · 文档 / 产物面板（v0.9.0 占位，P4 完整实现）。
 */
import { FileText } from "lucide-react";

export default function WorkDocsPanel(_props: { sessionId: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center">
      <FileText size={20} className="text-tertiary" aria-hidden />
      <p className="text-sm font-medium text-primary">文档 / 产物</p>
      <p className="text-xs leading-relaxed text-secondary">
        当前会话生成的文档会汇总在这里，可预览、定位或附加到对话。
      </p>
    </div>
  );
}
