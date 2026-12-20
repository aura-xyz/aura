import { describe, expect, it } from "vitest";
import {
  formatCodeQuote,
  formatFileAttachment,
  formatTaskList,
  formatTerminalSelection,
  formatWebReference,
} from "./workbenchComposer";

describe("工作台上下文格式化", () => {
  it("文件路径附加去空并加 @", () => {
    expect(formatFileAttachment([" /src/a.ts ", "", "/b.md"])).toBe(
      "@/src/a.ts @/b.md",
    );
    expect(formatFileAttachment([])).toBe("");
  });

  it("代码引用带路径与围栏，嵌套反引号自动加长", () => {
    const out = formatCodeQuote({
      path: "/a.ts",
      content: "const a = 1;\n",
      line: 3,
    });
    expect(out).toContain("// 引用自 /a.ts:3");
    expect(out).toContain("const a = 1;");
    expect(formatCodeQuote({ path: "/a.ts", content: "```x\n```" })).toContain(
      "````",
    );
  });

  it("终端输出与网页摘要格式", () => {
    expect(
      formatTerminalSelection({ terminalName: "终端 1", content: "$ ls\n" }),
    ).toContain("# 终端输出（终端 1）");
    expect(
      formatWebReference({ title: "Aura", url: "https://x.dev", excerpt: "第一行\n第二行" }),
    ).toBe("[Aura](https://x.dev)\n> 第一行\n> 第二行");
    expect(formatWebReference({ url: "https://x.dev" })).toBe(
      "[https://x.dev](https://x.dev)",
    );
  });

  it("任务清单按状态打勾", () => {
    expect(
      formatTaskList([
        { title: "写文档", status: "done" },
        { title: "做验证", status: "in_progress" },
        { title: "发版", status: "pending" },
      ]),
    ).toBe("1. [x] 写文档\n2. [~] 做验证\n3. [ ] 发版");
  });
});
