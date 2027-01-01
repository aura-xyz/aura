import { describe, expect, it } from "vitest";
import { appendExamplePrompt, removeExamplePrompt } from "./examplePrompt";

describe("示例提示词合并", () => {
  const prompt = "请总结我附上的文档，提炼核心要点与待办事项";

  it("空输入直接填入", () => {
    expect(appendExamplePrompt("", prompt)).toBe(prompt);
    expect(appendExamplePrompt("   ", prompt)).toBe(prompt);
  });

  it("同一提示词重复点击不重复追加", () => {
    const once = appendExamplePrompt("", prompt);
    expect(appendExamplePrompt(once, prompt)).toBe(once);
    expect(appendExamplePrompt(once, prompt).split(prompt).length - 1).toBe(1);
  });

  it("已有其它内容时用空行分隔追加，不覆盖用户内容", () => {
    const merged = appendExamplePrompt("我自己的草稿", prompt);
    expect(merged).toBe(`我自己的草稿\n\n${prompt}`);
    // 再点另一张卡追加另一种提示词
    const merged2 = appendExamplePrompt(merged, "帮我润色邮件");
    expect(merged2).toContain("我自己的草稿");
    expect(merged2).toContain(prompt);
    expect(merged2).toContain("帮我润色邮件");
  });

  it("移除示例提示词只去掉目标块，保留其它内容", () => {
    expect(removeExamplePrompt(prompt, prompt)).toBe("");
    expect(removeExamplePrompt(`草稿\n\n${prompt}`, prompt)).toBe("草稿");
    expect(removeExamplePrompt(`${prompt}\n\n后续问题`, prompt)).toBe("后续问题");
    expect(removeExamplePrompt("其它内容", prompt)).toBe("其它内容");
  });
});
