import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetResearchNotes,
  addResearchNote,
  buildResearchDocPrompt,
  deleteResearchNote,
  formatResearchNotes,
  loadResearchNotes,
} from "./researchNotes";

beforeEach(() => {
  localStorage.clear();
  __resetResearchNotes();
});

describe("researchNotes", () => {
  it("按会话隔离存储，可新增与删除", () => {
    const a = addResearchNote("s1", {
      title: "Example",
      url: "https://example.com",
      excerpt: "Hello",
    });
    addResearchNote("s2", { url: "https://other.test" });
    expect(a).not.toBeNull();
    expect(loadResearchNotes("s1")).toHaveLength(1);
    expect(loadResearchNotes("s2")).toHaveLength(1);
    expect(loadResearchNotes("s3")).toHaveLength(0);
    deleteResearchNote("s1", a!.id);
    expect(loadResearchNotes("s1")).toHaveLength(0);
    expect(loadResearchNotes("s2")).toHaveLength(1);
  });

  it("相同标题/链接/摘录不重复添加", () => {
    addResearchNote("s1", { url: "https://example.com", excerpt: "x" });
    addResearchNote("s1", { url: "https://example.com", excerpt: "x" });
    expect(loadResearchNotes("s1")).toHaveLength(1);
  });

  it("格式化笔记并生成整理文档指令", () => {
    const notes = [
      {
        id: "1",
        title: "A",
        url: "https://a.test",
        excerpt: "line1\nline2",
        createdAt: 1,
      },
    ];
    const text = formatResearchNotes(notes);
    expect(text).toContain("## A");
    expect(text).toContain("来源：https://a.test");
    expect(text).toContain("> line1\n> line2");
    const prompt = buildResearchDocPrompt(notes);
    expect(prompt).toContain("整理成一份结构清晰的文档");
    expect(prompt).toContain("## A");
    expect(buildResearchDocPrompt([])).toBe("");
  });
});
