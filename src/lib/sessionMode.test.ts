import { describe, expect, it } from "vitest";
import {
  listedSessionsForMode,
  pickSessionForMode,
  sessionMode,
  sessionsForMode,
  workspacesForMode,
} from "./sessionMode";

interface Fixture {
  id: string;
  workspace: string;
  mode?: "code" | "work";
  messages: unknown[];
}

const sessions: Fixture[] = [
  { id: "c1", workspace: "E:/app", mode: "code", messages: [{ id: "m" }] },
  { id: "w1", workspace: "E:/docs", mode: "work", messages: [{ id: "m" }] },
  { id: "c2", workspace: "E:/docs", mode: "code", messages: [{ id: "m" }] },
  { id: "legacy", workspace: "E:/legacy", messages: [{ id: "m" }] },
  { id: "w-draft", workspace: "E:/docs", mode: "work", messages: [] },
  { id: "c-draft", workspace: "E:/docs", mode: "code", messages: [] },
];

function ids(list: Fixture[]): string[] {
  return list.map((s) => s.id);
}

describe("会话级应用模式隔离（v0.10.0）", () => {
  it("缺失或非法 mode 的旧会话一律按 code 处理", () => {
    expect(sessionMode({})).toBe("code");
    expect(sessionMode({ mode: undefined })).toBe("code");
    expect(sessionMode({ mode: "code" })).toBe("code");
    expect(sessionMode({ mode: "work" })).toBe("work");
  });

  it("sessionsForMode 只保留对应模式的会话且互不混入", () => {
    expect(ids(sessionsForMode(sessions, "code"))).toEqual([
      "c1",
      "c2",
      "legacy",
      "c-draft",
    ]);
    expect(ids(sessionsForMode(sessions, "work"))).toEqual(["w1", "w-draft"]);
  });

  it("listedSessionsForMode 进一步过滤掉无消息的草稿", () => {
    expect(ids(listedSessionsForMode(sessions, "code"))).toEqual([
      "c1",
      "c2",
      "legacy",
    ]);
    expect(ids(listedSessionsForMode(sessions, "work"))).toEqual(["w1"]);
  });

  it("workspacesForMode 去重且只来自当前模式的有消息会话", () => {
    expect(workspacesForMode(sessions, "code")).toEqual([
      "E:/app",
      "E:/docs",
      "E:/legacy",
    ]);
    expect(workspacesForMode(sessions, "work")).toEqual(["E:/docs"]);
    expect(workspacesForMode(sessions, "work").includes("E:/app")).toBe(false);
  });

  it("pickSessionForMode 优先当前工作区有消息的会话，绝不跨模式挑", () => {
    expect(pickSessionForMode(sessions, "work", "E:/docs")?.id).toBe("w1");
    // 当前工作区只有 code 会话时，Work 回落到自己的有消息会话，而不是 c2
    expect(pickSessionForMode(sessions, "work", "E:/app")?.id).toBe("w1");
    expect(pickSessionForMode(sessions, "code", "E:/docs")?.id).toBe("c2");
    expect(pickSessionForMode(sessions, "code", "E:/unknown")?.id).toBe("c1");
  });

  it("当前模式没有有消息会话时回落到同模式草稿；没有则返回 undefined", () => {
    const onlyDrafts: Fixture[] = [
      { id: "c-draft", workspace: "E:/a", mode: "code", messages: [] },
      { id: "w-draft", workspace: "E:/b", mode: "work", messages: [] },
    ];
    expect(pickSessionForMode(onlyDrafts, "work", "E:/a")?.id).toBe("w-draft");
    expect(pickSessionForMode(onlyDrafts, "code", "E:/b")?.id).toBe("c-draft");
    expect(pickSessionForMode(onlyDrafts, "work", "E:/b")?.id).toBe("w-draft");

    const onlyCode: Fixture[] = [sessions[0]];
    expect(pickSessionForMode(onlyCode, "work", "E:/app")).toBeUndefined();
  });
});
