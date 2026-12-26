import { describe, expect, it } from "vitest";
import {
  DEFAULT_DOC_QUESTION,
  MAX_DOC_CONTEXT_CHARS,
  basenameOf,
  docKindLabel,
  formatDocSize,
  formatDocumentContext,
  hasReadyDoc,
  isDocPath,
  type DocAttachment,
} from "./docAttachments";

function doc(overrides: Partial<DocAttachment> = {}): DocAttachment {
  return {
    id: "d1",
    path: "C:\\Users\\x\\report.docx",
    name: "report.docx",
    status: "ready",
    kind: "docx",
    size: 2048,
    text: "正文内容",
    ...overrides,
  };
}

describe("docAttachments", () => {
  it("识别支持的文档扩展名与文件名", () => {
    expect(isDocPath("C:\\docs\\plan.DOCX")).toBe(true);
    expect(isDocPath("/tmp/table.xlsx")).toBe(true);
    expect(isDocPath("/tmp/notes.md")).toBe(true);
    expect(isDocPath("/tmp/paper.pdf")).toBe(true);
    expect(isDocPath("/tmp/pic.png")).toBe(false);
    expect(isDocPath("/tmp/noext")).toBe(false);
    expect(basenameOf("C:\\Users\\x\\report.docx")).toBe("report.docx");
    expect(basenameOf("/tmp/a/b.txt")).toBe("b.txt");
  });

  it("格式化大小与类型标签", () => {
    expect(formatDocSize(512)).toBe("512 B");
    expect(formatDocSize(2048)).toBe("2.0 KB");
    expect(formatDocSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(formatDocSize(undefined)).toBe("");
    expect(docKindLabel("xlsx")).toBe("Excel");
    expect(docKindLabel("docx")).toBe("Word");
    expect(docKindLabel("pdf")).toBe("PDF");
  });

  it("拼接文档正文、表格与截断提示", () => {
    const docs = [
      doc(),
      doc({
        id: "d2",
        name: "sheet.xlsx",
        kind: "xlsx",
        text: "工作表「Sheet1」：2 行 × 2 列",
        tables: "| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 3 |",
      }),
      doc({
        id: "d3",
        name: "long.pdf",
        kind: "pdf",
        text: "很长的内容",
        truncated: true,
      }),
    ];
    const out = formatDocumentContext(docs, "请总结");
    expect(out).toContain("【文档附件 1/3：report.docx（Word）】");
    expect(out).toContain("正文内容");
    expect(out).toContain("| 苹果 | 3 |");
    expect(out).toContain("（内容过长已截断，仅包含前面部分）");
    expect(out).toContain("用户的问题：\n请总结");
  });

  it("空提问给默认总结指令，跳过解析中/失败/空文档", () => {
    const docs = [
      doc(),
      doc({ id: "d2", status: "parsing", text: undefined }),
      doc({ id: "d3", status: "error", error: "失败", text: undefined }),
      doc({ id: "d4", text: "  " }),
    ];
    const out = formatDocumentContext(docs, "   ");
    expect(out).toContain(DEFAULT_DOC_QUESTION);
    expect(out).not.toContain("用户的问题");
    expect(out).not.toContain("parsing");
    expect(hasReadyDoc(docs)).toBe(true);
    expect(hasReadyDoc([])).toBe(false);
    expect(formatDocumentContext([], "只有文字")).toBe("只有文字");
  });

  it("多附件总长超过上下文预算时按总预算截断并保留用户问题", () => {
    const docs = [
      doc({
        id: "a",
        name: "a.txt",
        kind: "text",
        text: "甲".repeat(15_000),
      }),
      doc({
        id: "b",
        name: "b.txt",
        kind: "text",
        text: "乙".repeat(15_000),
      }),
    ];
    const out = formatDocumentContext(docs, "请对比两份文档");
    expect(out).toContain("【文档附件 1/2：a.txt（文本）】");
    expect(out).toContain("【文档附件 2/2：b.txt（文本）】");
    expect(out).toContain("附件内容总长超出上下文上限");
    expect(out).toContain("用户的问题：\n请对比两份文档");
    expect(out).not.toContain("乙".repeat(15_000));
    const attachmentPart = out.split("\n\n用户的问题：")[0];
    expect(Array.from(attachmentPart).length).toBeLessThanOrEqual(
      MAX_DOC_CONTEXT_CHARS + 200,
    );
  });

  it("总长未超预算时不做额外截断", () => {
    const out = formatDocumentContext([doc({ id: "a", text: "短正文" })], "总结");
    expect(out).not.toContain("附件内容总长超出上下文上限");
    expect(out).toContain("短正文");
  });
});
