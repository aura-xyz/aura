import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedSession } from "./lib/api";

/**
 * Work 任务清单与 Plan / Build todo 同步（v0.10.0 第 3 批）。
 *
 * 用真实 StoreProvider 验证：勾选 / 新增 / 重排 / 删除会即时更新并落盘，
 * 模型事件 todo_plan / todo_update 能同步进清单，切换会话后仍保留。
 */
interface CapturedCall {
  cmd: string;
  args: Record<string, unknown> | undefined;
}

const captured: {
  calls: CapturedCall[];
  handlers: Map<string, (event: { payload: unknown }) => void>;
} = {
  calls: [],
  handlers: new Map(),
};

function fixtureSessions(): SavedSession[] {
  return [
    {
      id: "w1",
      title: "办公会话",
      workspace: "E:/docs",
      mode: "work",
      updated_at: 2,
      messages: [{ id: "m1", role: "user" as const, content: "整理会议记录" }],
      todos: [
        { id: "s1", title: "整理会议记录", status: "pending" },
        { id: "s2", title: "输出纪要文档", status: "pending" },
      ],
    },
    {
      id: "w2",
      title: "另一个会话",
      workspace: "E:/docs",
      mode: "work",
      updated_at: 1,
      messages: [{ id: "m2", role: "user" as const, content: "另一个任务" }],
      todos: [{ id: "s1", title: "另一个步骤", status: "pending" }],
    },
  ];
}

beforeEach(() => {
  captured.calls = [];
  captured.handlers = new Map();
  localStorage.clear();
  localStorage.setItem("aura-mode", "work");
  localStorage.setItem("aura-markdown-live", "0");
  vi.resetModules();
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      captured.calls.push({ cmd, args });
      switch (cmd) {
        case "get_workspace":
          return "E:/docs";
        case "load_sessions":
          return fixtureSessions();
        case "get_models":
          return [];
        case "get_selected_model":
          return "";
        case "save_todos":
          return args?.todos ?? [];
        default:
          return null;
      }
    }),
  }));
  vi.doMock("@tauri-apps/api/event", () => ({
    listen: vi.fn(
      async (name: string, cb: (event: { payload: unknown }) => void) => {
        captured.handlers.set(name, cb);
        return () => {
          captured.handlers.delete(name);
        };
      },
    ),
  }));
});

async function mountStore() {
  const store = await import("./store");
  let api: ReturnType<typeof store.useStore> | null = null;

  function Probe() {
    api = store.useStore();
    return null;
  }

  render(
    <store.StoreProvider>
      <Probe />
    </store.StoreProvider>,
  );
  await waitFor(() => expect(api?.activeId).toBe("w1"));
  await waitFor(() => expect(captured.handlers.has("agent:todo_plan")).toBe(true));
  return {
    get api() {
      return api!;
    },
  };
}

function emit(name: string, payload: unknown) {
  const cb = captured.handlers.get(name);
  if (!cb) throw new Error(`未注册事件监听：${name}`);
  act(() => cb({ payload }));
}

describe("Store 任务清单同步", () => {
  it("勾选、新增、重排、删除即时更新并写入 save_todos", async () => {
    const mounted = await mountStore();
    expect(mounted.api.activeSession?.todos.map((t) => t.title)).toEqual([
      "整理会议记录",
      "输出纪要文档",
    ]);

    act(() => mounted.api.setTodoStatus("s1", "done"));
    await waitFor(() => {
      expect(
        mounted.api.activeSession?.todos.find((t) => t.id === "s1")?.status,
      ).toBe("done");
    });
    let saved = captured.calls.filter((c) => c.cmd === "save_todos").pop();
    expect(saved?.args?.sessionId).toBe("w1");
    expect((saved?.args?.todos as { id: string; status: string }[])[0]).toMatchObject({
      id: "s1",
      status: "done",
    });

    act(() => mounted.api.addTodoStep("发送给客户"));
    await waitFor(() => {
      expect(mounted.api.activeSession?.todos).toHaveLength(3);
    });
    saved = captured.calls.filter((c) => c.cmd === "save_todos").pop();
    expect(
      (saved?.args?.todos as { title: string }[]).some((t) => t.title === "发送给客户"),
    ).toBe(true);

    act(() => mounted.api.moveTodoStep("s2", "down"));
    await waitFor(() => {
      expect(mounted.api.activeSession?.todos.map((t) => t.id)).toEqual([
        "s1",
        "s3",
        "s2",
      ]);
    });
    saved = captured.calls.filter((c) => c.cmd === "save_todos").pop();
    expect((saved?.args?.todos as { id: string }[]).map((t) => t.id)).toEqual([
      "s1",
      "s3",
      "s2",
    ]);

    act(() => mounted.api.deleteTodoStep("s3"));
    await waitFor(() => {
      expect(mounted.api.activeSession?.todos.map((t) => t.id)).toEqual(["s1", "s2"]);
    });
  });

  it("模型 todo_plan / todo_update 事件同步清单并保留，切换会话后不丢", async () => {
    const mounted = await mountStore();
    const savesBefore = captured.calls.filter((c) => c.cmd === "save_todos").length;

    emit("agent:todo_plan", {
      session_id: "w1",
      todos: [
        { id: "p1", title: "解析文档", status: "in_progress" },
        { id: "p2", title: "生成摘要", status: "pending" },
      ],
    });
    await waitFor(() => {
      expect(mounted.api.activeSession?.todos.map((t) => t.id)).toEqual(["p1", "p2"]);
    });

    emit("agent:todo_update", {
      session_id: "w1",
      id: "p2",
      status: "done",
    });
    await waitFor(() => {
      expect(
        mounted.api.activeSession?.todos.find((t) => t.id === "p2")?.status,
      ).toBe("done");
    });
    // todo_update 只改内存不重复落盘（后端已写 todos_json）
    expect(captured.calls.filter((c) => c.cmd === "save_todos").length).toBe(
      savesBefore,
    );

    // 切到另一会话再切回，w1 的清单仍在
    act(() => mounted.api.selectSession("w2"));
    await waitFor(() => expect(mounted.api.activeSession?.id).toBe("w2"));
    expect(mounted.api.activeSession?.todos.map((t) => t.id)).toEqual(["s1"]);

    act(() => mounted.api.selectSession("w1"));
    await waitFor(() => expect(mounted.api.activeSession?.id).toBe("w1"));
    expect(mounted.api.activeSession?.todos.map((t) => t.id)).toEqual(["p1", "p2"]);
    expect(mounted.api.activeSession?.todos[1].status).toBe("done");
  });

  it("全部完成后自动清空并落盘空清单", async () => {
    const mounted = await mountStore();
    act(() => mounted.api.setTodoStatus("s1", "done"));
    await waitFor(() => {
      expect(
        mounted.api.activeSession?.todos.find((t) => t.id === "s1")?.status,
      ).toBe("done");
    });
    act(() => mounted.api.setTodoStatus("s2", "done"));
    await waitFor(() => {
      expect(mounted.api.activeSession?.todos).toEqual([]);
    });
    const saved = captured.calls.filter((c) => c.cmd === "save_todos").pop();
    expect(saved?.args?.todos).toEqual([]);
  });
});
