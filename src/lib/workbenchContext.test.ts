import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetWorkbenchContext,
  clearWorkbenchContext,
  formatWorkbenchContext,
  getWorkbenchContext,
  publishWorkbenchContext,
} from "./workbenchContext";

beforeEach(() => {
  __resetWorkbenchContext();
});

describe("workbenchContext", () => {
  it("发布与清理按类型隔离", () => {
    publishWorkbenchContext({ kind: "files", path: "/a.md", title: "a.md" });
    expect(getWorkbenchContext()?.kind).toBe("files");
    clearWorkbenchContext("web");
    expect(getWorkbenchContext()?.kind).toBe("files");
    clearWorkbenchContext("files");
    expect(getWorkbenchContext()).toBeNull();
  });

  it("文件上下文格式化为 @路径", () => {
    expect(
      formatWorkbenchContext({ kind: "files", path: "/src/a.ts" }),
    ).toBe("@/src/a.ts");
    expect(formatWorkbenchContext({ kind: "docs", path: "/report.md" })).toBe(
      "@/report.md",
    );
  });

  it("网页上下文格式化为 Markdown 引用", () => {
    const text = formatWorkbenchContext({
      kind: "web",
      title: "Example",
      url: "https://example.com",
      excerpt: "摘要",
    });
    expect(text).toBe("[Example](https://example.com)\n> 摘要");
  });

  it("终端上下文带目录说明，空上下文返回空串", () => {
    expect(
      formatWorkbenchContext({
        kind: "terminal",
        title: "终端 1",
        path: "C:/work",
      }),
    ).toContain("C:/work");
    expect(formatWorkbenchContext(null)).toBe("");
  });
});
