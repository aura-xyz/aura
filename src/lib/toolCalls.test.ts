import { describe, expect, it } from "vitest";
import type { Block } from "../store";
import {
  actionDisplay,
  groupBlocks,
  hasAnswerAfter,
  toolCallDurationMs,
  toolCallStats,
} from "./toolCalls";

const action = (text: string, ok = true): Block => ({
  kind: "action",
  text,
  ok,
});
const text = (s: string): Block => ({ kind: "text", text: s });

describe("工具调用分组", () => {
  it("相邻 action 聚成一段，正文各自独立", () => {
    const blocks: Block[] = [
      text("先看一下"),
      action("Read a.ts"),
      action("Exec 'ls'"),
      text("看完了"),
      action("Write b.ts"),
    ];
    const groups = groupBlocks(blocks);
    expect(groups.map((g) => g.kind)).toEqual([
      "block",
      "toolCalls",
      "block",
      "toolCalls",
    ]);
    const g1 = groups[1];
    const g2 = groups[3];
    if (g1.kind !== "toolCalls" || g2.kind !== "toolCalls") throw new Error("unreachable");
    expect(g1.blocks.map((b) => b.text)).toEqual(["Read a.ts", "Exec 'ls'"]);
    expect(g1.startIndex).toBe(1);
    expect(g2.blocks.map((b) => b.text)).toEqual(["Write b.ts"]);
    expect(g2.startIndex).toBe(4);
  });

  it("段后已有正文 → 自动折叠；只有工具没有正文 → 保持展开", () => {
    const withAnswer: Block[] = [action("Exec 'ls'"), text("执行完了")];
    const onlyTools: Block[] = [action("Exec 'ls'"), action("Read x.ts")];
    const gA = groupBlocks(withAnswer)[0];
    const gB = groupBlocks(onlyTools)[0];
    if (gA.kind !== "toolCalls" || gB.kind !== "toolCalls") throw new Error("unreachable");
    expect(gA.autoCollapse).toBe(true);
    expect(gB.autoCollapse).toBe(false);
  });

  it("空 text 占位不算 answer，纯工具轮次不会误折叠", () => {
    const blocks: Block[] = [action("Exec 'ls'"), text("")];
    const g = groupBlocks(blocks)[0];
    if (g.kind !== "toolCalls") throw new Error("unreachable");
    expect(g.autoCollapse).toBe(false);
    expect(hasAnswerAfter(blocks, 0)).toBe(false);
  });

  it("空白正文不算 answer", () => {
    expect(hasAnswerAfter([action("Exec 'ls'"), text("  \n ")], 1)).toBe(false);
  });

  it("只统计段之后的正文，段之前的正文不触发折叠", () => {
    const blocks: Block[] = [text("我先看看"), action("Exec 'ls'")];
    expect(hasAnswerAfter(blocks, 2)).toBe(false);
    const g = groupBlocks(blocks)[1];
    if (g.kind !== "toolCalls") throw new Error("unreachable");
    expect(g.autoCollapse).toBe(false);
  });

  it("空数组返回空分组", () => {
    expect(groupBlocks([])).toEqual([]);
  });
});

describe("工具调用统计", () => {
  it("失败数只认 ok===false，缺省视为成功", () => {
    const blocks: Block[] = [
      action("Exec 'ok'"),
      action("Exec 'bad'", false),
      { kind: "action", text: "旧事件无 ok" },
    ];
    expect(toolCallStats(blocks)).toEqual({ total: 3, failed: 1 });
  });

  it("总耗时只累计有值的条目；全缺省返回 undefined", () => {
    expect(
      toolCallDurationMs([
        { kind: "action", text: "Read a", durationMs: 1200 },
        { kind: "action", text: "Write b", durationMs: 30 },
        { kind: "action", text: "Exec c" },
      ]),
    ).toBe(1230);
    expect(toolCallDurationMs([{ kind: "action", text: "denied" }])).toBeUndefined();
  });
});

describe("动作文案解析", () => {
  it("后端英文 label 转为中文动作词 + 原目标", () => {
    expect(actionDisplay("Read dp_demo.html")).toMatchObject({
      kind: "read",
      verb: "查看文件",
      target: "dp_demo.html",
    });
    expect(actionDisplay("Read src/")).toMatchObject({
      kind: "list",
      verb: "查看目录",
      target: "src/",
    });
    expect(actionDisplay("Exec 'npm install'")).toMatchObject({
      kind: "exec",
      verb: "执行命令",
      target: "npm install",
    });
    expect(actionDisplay("Exec 'rm -rf /bad'（未获批准）")).toMatchObject({
      verb: "执行命令",
      target: "rm -rf /bad（未获批准）",
    });
    expect(actionDisplay("Write a.ts")).toMatchObject({
      verb: "写入文件",
      target: "a.ts",
    });
    expect(actionDisplay("Search 'foo'")).toMatchObject({
      verb: "搜索",
      target: "foo",
    });
    expect(actionDisplay("Load skill 'pdf' › ref.md")).toMatchObject({
      verb: "加载技能",
      target: "'pdf' › ref.md",
    });
  });

  it("未知文案整段兜底展示，不丢信息", () => {
    expect(actionDisplay("MCP github/list")).toMatchObject({
      kind: "mcp",
      verb: "调用 MCP",
      target: "github/list",
    });
    expect(actionDisplay("Something else")).toEqual({
      kind: "other",
      verb: "Something else",
      target: "",
    });
  });
});
