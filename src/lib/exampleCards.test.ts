import { describe, expect, it } from "vitest";
import type { SkillView } from "./api";
import { MAX_CARDS, buildExampleCards } from "./exampleCards";

function skill(over: Partial<SkillView>): SkillView {
  return {
    name: "docx",
    description: "生成与编辑 Word 文档",
    version: "1.0.0",
    source: "builtin",
    allowed_tools: [],
    enabled: true,
    dir: "C:/skills/docx",
    path: "C:/skills/docx/SKILL.md",
    ...over,
  };
}

describe("buildExampleCards", () => {
  it("从内置技能生成卡片", () => {
    const cards = buildExampleCards([
      skill({ name: "docx" }),
      skill({ name: "pdf", description: "处理 PDF 文件" }),
    ]);
    expect(cards).toHaveLength(2);
    expect(cards[0].name).toBe("docx");
    expect(cards[0].subtitle).toBe("生成与编辑 Word 文档");
  });

  it("只取内置技能", () => {
    const cards = buildExampleCards([
      skill({ name: "market-one", source: "market" }),
      skill({ name: "local-one", source: "local" }),
      skill({ name: "docx" }),
    ]);
    expect(cards).toHaveLength(1);
    expect(cards[0].name).toBe("docx");
  });

  it("不取被禁用的技能", () => {
    const cards = buildExampleCards([skill({ name: "docx", enabled: false })]);
    expect(cards).toHaveLength(0);
  });

  it("不取没有说明的技能", () => {
    const cards = buildExampleCards([skill({ name: "docx", description: "" })]);
    expect(cards).toHaveLength(0);
  });

  it("最多展示 MAX_CARDS 张", () => {
    const many = Array.from({ length: 10 }, (_, i) =>
      skill({ name: `s${i}`, description: `技能 ${i}` }),
    );
    expect(buildExampleCards(many)).toHaveLength(MAX_CARDS);
  });

  it("说明过长会截断并加省略号", () => {
    const cards = buildExampleCards([
      skill({ name: "long", description: "x".repeat(100) }),
    ]);
    expect(cards[0].subtitle.endsWith("…")).toBe(true);
    expect(cards[0].subtitle.length).toBeLessThan(100);
  });

  it("内置长描述只取用途句：不带触发场景前缀，也不把枚举带进卡片", () => {
    const cards = buildExampleCards([
      skill({
        name: "pdf",
        description:
          "处理 PDF 文件时使用。包括读取或提取文本/表格、合并拆分、旋转页面、加水印、新建 PDF、填写 PDF 表单、加密解密、提取图片，以及对扫描件做 OCR 使其可检索。用户提到 .pdf 文件或要求产出 PDF 时都用本技能。",
      }),
      skill({
        name: "docx",
        description:
          "创建、读取或修改 Word 文档（.docx/.dotx）时使用。触发场景：提到 Word 文档、.docx/.dotx 后缀、需要目录/标题/页码/页眉信纸等排版的专业文档，或从现有 docx 提取、重排内容，插入替换图片，查找替换，处理修订（红线）与批注。",
      }),
    ]);
    expect(cards[0].subtitle).toBe("处理 PDF 文件时使用。");
    expect(cards[1].subtitle).toBe(
      "创建、读取或修改 Word 文档（.docx/.dotx）时使用。",
    );
    expect(cards[0].subtitle).not.toContain("加水");
    expect(cards[1].subtitle).not.toContain("触发场景");
  });

  it("以触发场景开头的描述去掉前缀并交给超长截断兜底", () => {
    const desc =
      "触发场景：提取文档要点并整理成结构化清单，再补充引用出处与待确认的问题";
    const cards = buildExampleCards([skill({ name: "docx", description: desc })]);
    expect(cards[0].subtitle).toBe(
      "提取文档要点并整理成结构化清单，再补充引用出处与待确认的问题",
    );
    expect(cards[0].subtitle.endsWith("…")).toBe(false);
  });

  it("截断回退到自然断点，不留悬空标点/下划线", () => {
    const cards = buildExampleCards([
      skill({
        name: "clean",
        description:
          "处理文档、表格与演示文稿，并整理归档_需要更长的说明才能触发截断逻辑_结尾还要继续补充一些文字，保证超过上限并且在自然断点处停止，避免悬空标点，后面再补一些内容确保长度足够长。",
      }),
    ]);
    const s = cards[0].subtitle;
    expect(s.endsWith("…")).toBe(true);
    expect(s.length).toBeLessThanOrEqual(35);
    expect(s).not.toMatch(/[、，,；;:_\-]…$/);
  });

  it("引导语带上技能名", () => {
    const cards = buildExampleCards([skill({ name: "docx" })]);
    expect(cards[0].prompt).toContain("docx");
  });

  it("空列表返回空数组", () => {
    expect(buildExampleCards([])).toEqual([]);
  });

  it("Code 模式不展示内置办公技能卡片，保留原有通用技能卡", () => {
    const cards = buildExampleCards([
      skill({ name: "doc-summary", description: "总结办公文档" }),
      skill({ name: "email-polish", description: "润色邮件" }),
      skill({ name: "meeting-notes", description: "整理会议纪要" }),
      skill({ name: "office-template", description: "生成办公模板" }),
      skill({ name: "sheet-extract", description: "提取表格数据" }),
      skill({ name: "docx", description: "生成 Word 文档" }),
      skill({ name: "pdf", description: "处理 PDF" }),
      skill({ name: "skill-creator", description: "创建技能" }),
    ]);
    expect(cards.map((c) => c.name)).toEqual(["docx", "pdf", "skill-creator"]);
  });

  it("Work 模式保留办公内置技能卡片", () => {
    const cards = buildExampleCards(
      [
        skill({ name: "doc-summary", description: "总结办公文档" }),
        skill({ name: "docx", description: "生成 Word 文档" }),
      ],
      "work",
    );
    expect(cards.map((c) => c.name)).toEqual(["doc-summary", "docx"]);
  });
});
