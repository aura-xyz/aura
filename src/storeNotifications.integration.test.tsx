import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 任务完成/失败触发系统通知（v0.10.0 第 4 批，集成层）。
 *
 * 用真实 StoreProvider + mock 的 Tauri invoke 验证两个触发点：
 * 后台时 agent:done / agent:error 调用 notify_native；前台时默认被「仅后台」策略抑制。
 */
type Handler = (e: { payload: unknown }) => void;

const handlers = new Map<string, Handler>();
const calls: { cmd: string; args?: Record<string, unknown> }[] = [];

beforeEach(() => {
  handlers.clear();
  calls.length = 0;
  localStorage.clear();
  localStorage.setItem("aura-markdown-live", "0");
  vi.resetModules();
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case "get_workspace":
          return "E:/ws";
        case "set_workspace":
          return args?.path;
        case "load_sessions":
          return [];
        case "get_models":
          return [];
        case "get_selected_model":
          return "";
        case "send_message":
          return new Promise(() => {});
        default:
          return null;
      }
    }),
  }));
  vi.doMock("@tauri-apps/api/event", () => ({
    listen: vi.fn(async (name: string, cb: Handler) => {
      handlers.set(name, cb);
      return () => handlers.delete(name);
    }),
  }));
});

function fire(name: string, payload: unknown) {
  const h = handlers.get(name);
  if (!h) throw new Error(`事件 ${name} 没有监听者`);
  act(() => h({ payload }));
}

async function mountAndSend() {
  const store = await import("./store");
  let api: ReturnType<typeof store.useStore> | null = null;
  function Probe() {
    api = store.useStore();
    return null;
  }
  const { StoreProvider } = store;
  render(
    <StoreProvider>
      <Probe />
    </StoreProvider>,
  );
  await waitFor(() => expect(api?.activeId).toBeTruthy());
  await act(async () => {
    await api!.setSessionWorkspace("E:/ws");
  });
  const sessionId = api!.activeId;
  act(() => {
    void api!.sendMessage("帮我整理文档");
  });
  return sessionId;
}

describe("Store 任务通知触发", () => {
  it("窗口不在前台时，任务完成触发原生通知", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const sessionId = await mountAndSend();
    fire("agent:done", { session_id: sessionId });
    await waitFor(() =>
      expect(calls.some((c) => c.cmd === "notify_native")).toBe(true),
    );
    const call = calls.find((c) => c.cmd === "notify_native");
    expect(call?.args?.title).toBe("Aura · 任务完成");
    expect(String(call?.args?.body)).toContain("已完成");
    focus.mockRestore();
  });

  it("窗口在前台且开启「仅后台通知」时，完成不触发通知", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const sessionId = await mountAndSend();
    fire("agent:done", { session_id: sessionId });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.some((c) => c.cmd === "notify_native")).toBe(false);
    focus.mockRestore();
  });

  it("任务失败且开关开启时，后台触发失败通知；关闭任务完成通知不影响失败通知", async () => {
    localStorage.setItem(
      "aura.notifications.v1",
      JSON.stringify({ taskDone: false, taskFailed: true, backgroundOnly: true }),
    );
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const sessionId = await mountAndSend();
    fire("agent:error", { session_id: sessionId, text: "请求失败：连接超时" });
    await waitFor(() =>
      expect(calls.some((c) => c.cmd === "notify_native")).toBe(true),
    );
    const call = calls.find((c) => c.cmd === "notify_native");
    expect(call?.args?.title).toBe("Aura · 任务失败");
    expect(String(call?.args?.body)).toContain("网络");
    focus.mockRestore();
  });

  it("关闭任务失败通知后，错误事件不触发原生通知", async () => {
    localStorage.setItem(
      "aura.notifications.v1",
      JSON.stringify({ taskDone: true, taskFailed: false, backgroundOnly: true }),
    );
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const sessionId = await mountAndSend();
    fire("agent:error", { session_id: sessionId, text: "请求失败：连接超时" });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.some((c) => c.cmd === "notify_native")).toBe(false);
    focus.mockRestore();
  });
});
