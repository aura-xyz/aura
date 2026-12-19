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

  it("常见长度的说明不在数据层预先切断，交给 CSS 两行 clamp", () => {
    const desc =
      "触发场景：提取文档要点并整理成结构化清单，再补充引用出处与待确认的问题";
    const cards = buildExampleCards([skill({ name: "docx", description: desc })]);
    expect(cards[0].subtitle).toBe(desc);
    expect(cards[0].subtitle.endsWith("…")).toBe(false);
  });

  it("截断回退到自然断点，不留悬空标点/下划线", () => {
    const cards = buildExampleCards([
      skill({
        name: "clean",
        description:
          "处理文档、表格与演示文稿，并整理归档_需要更长的说明才能触发截断逻辑_结尾还要继续补充一些文字，保证超过九十六个字符的上限并且在自然断点处停止，避免悬空标点。后面再补一些内容确保长度足够长，不会因为太短而跳过截断分支",
      }),
    ]);
    const s = cards[0].subtitle;
    expect(s.endsWith("…")).toBe(true);
    expect(s).not.toMatch(/[、，,；;:_\-]…$/);
  });

  it("引导语带上技能名", () => {
    const cards = buildExampleCards([skill({ name: "docx" })]);
    expect(cards[0].prompt).toContain("docx");
  });

  it("空列表返回空数组", () => {
    expect(buildExampleCards([])).toEqual([]);
  });
});
