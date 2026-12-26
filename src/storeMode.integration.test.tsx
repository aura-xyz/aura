import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedSession } from "./lib/api";

/**
 * 会话级应用模式隔离（v0.10.0，集成层）。
 *
 * 用真实 StoreProvider 走一遍「水合 → 模式切换 → 新建/发送/删除工作区」，
 * 验证 Code / Work 的会话列表、工作区、激活会话与落库参数互不串。
 */
interface CapturedCall {
  cmd: string;
  args: Record<string, unknown> | undefined;
}

const captured: {
  calls: CapturedCall[];
  fixture: SavedSession[];
  parseDoc?: (path: string) => Promise<Record<string, unknown>>;
} = {
  calls: [],
  fixture: [],
};

function fixtureSessions(): SavedSession[] {
  const msg = (id: string, text: string) => ({
    id,
    role: "user" as const,
    content: text,
  });
  return [
    {
      id: "c1",
      title: "代码会话",
      workspace: "E:/app",
      mode: "code",
      updated_at: 2,
      messages: [msg("c1u", "修一下测试")],
      todos: [],
    },
    {
      id: "w1",
      title: "办公会话",
      workspace: "E:/docs",
      mode: "work",
      updated_at: 1,
      messages: [msg("w1u", "总结文档")],
      todos: [],
    },
    {
      id: "c-shared",
      title: "Code 共享目录",
      workspace: "E:/shared",
      mode: "code",
      updated_at: 1,
      messages: [msg("csu", "整理代码文件")],
      todos: [],
    },
    {
      id: "w-shared",
      title: "Work 共享目录",
      workspace: "E:/shared",
      mode: "work",
      updated_at: 1,
      messages: [msg("wsu", "整理会议记录")],
      todos: [],
    },
    // 旧会话没有 mode 字段：按 code 处理
    {
      id: "legacy",
      title: "旧会话",
      workspace: "E:/legacy",
      updated_at: 1,
      messages: [msg("lu", "旧问题")],
      todos: [],
    },
  ];
}

beforeEach(() => {
  captured.calls = [];
  captured.fixture = fixtureSessions();
  captured.parseDoc = undefined;
  localStorage.clear();
  localStorage.setItem("aura-markdown-live", "0");
  vi.resetModules();
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      captured.calls.push({ cmd, args });
      switch (cmd) {
        case "get_workspace":
          return "E:/app";
        case "load_sessions":
          return captured.fixture;
        case "get_models":
          return [];
        case "get_selected_model":
          return "";
        case "set_workspace":
          return args?.path;
        case "parse_document":
          return captured.parseDoc ? captured.parseDoc(String(args?.path ?? "")) : null;
        default:
          return null;
      }
    }),
  }));
  vi.doMock("@tauri-apps/api/event", () => ({
    listen: vi.fn(async () => () => {}),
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
  await waitFor(() => expect(api?.activeId).toBeTruthy());
  return {
    get api() {
      return api!;
    },
  };
}

describe("Store 会话级模式隔离", () => {
  it("水合只暴露当前模式的会话与工作区，Work 会话不会混进 Code 列表", async () => {
    localStorage.setItem("aura-mode", "code");
    const mounted = await mountStore();
    const api = mounted.api;

    expect(api.appMode).toBe("code");
    expect(api.sessions.map((s) => s.id)).toEqual(["c1", "c-shared", "legacy"]);
    expect(api.workspaces).toEqual(["E:/app", "E:/shared", "E:/legacy"]);
    expect(api.activeId).toBe("c1");
    expect(api.sessions.some((s) => s.mode === "work")).toBe(false);
  });

  it("切换到 Work 只显示 Work 会话并激活 Work 会话，切回 Code 恢复原会话", async () => {
    localStorage.setItem("aura-mode", "code");
    const mounted = await mountStore();
    const { setAppMode } = await import("./lib/appMode");

    act(() => setAppMode("work"));
    await waitFor(() => expect(mounted.api.appMode).toBe("work"));
    expect(mounted.api.sessions.map((s) => s.id)).toEqual(["w1", "w-shared"]);
    expect(mounted.api.workspaces).toEqual(["E:/docs", "E:/shared"]);
    expect(mounted.api.activeId).toBe("w1");
    expect(mounted.api.activeSession?.mode).toBe("work");

    act(() => setAppMode("code"));
    await waitFor(() => expect(mounted.api.appMode).toBe("code"));
    expect(mounted.api.sessions.map((s) => s.id)).toEqual([
      "c1",
      "c-shared",
      "legacy",
    ]);
    expect(mounted.api.activeId).toBe("c1");
  });

  it("切到没有任何会话的模式时新建该模式的空会话，不借用另一模式的草稿", async () => {
    captured.fixture = fixtureSessions().filter((s) => s.mode !== "work");
    localStorage.setItem("aura-mode", "code");
    const mounted = await mountStore();
    const { setAppMode } = await import("./lib/appMode");

    act(() => setAppMode("work"));
    await waitFor(() => expect(mounted.api.appMode).toBe("work"));
    expect(mounted.api.sessions).toHaveLength(1);
    const draft = mounted.api.sessions[0];
    expect(draft.mode).toBe("work");
    expect(draft.messages).toHaveLength(0);
    expect(mounted.api.activeId).toBe(draft.id);
  });

  it("新建会话绑定当前 appMode", async () => {
    localStorage.setItem("aura-mode", "work");
    const mounted = await mountStore();
    expect(mounted.api.activeSession?.id).toBe("w1");

    await act(async () => {
      await mounted.api.newSession();
    });
    expect(mounted.api.activeSession?.mode).toBe("work");
    expect(mounted.api.activeSession?.id).not.toBe("w1");
    expect(mounted.api.sessions.every((s) => s.mode === "work")).toBe(true);
  });

  it("发送消息与落库都按会话所属模式，而不是只看全局切换状态", async () => {
    localStorage.setItem("aura-mode", "work");
    const mounted = await mountStore();

    await act(async () => {
      await mounted.api.sendMessage("帮我总结这份文档");
    });
    const sent = captured.calls.find((c) => c.cmd === "send_message");
    expect(sent?.args?.sessionId).toBe("w1");
    expect(sent?.args?.appMode).toBe("work");
    const saves = captured.calls.filter((c) => c.cmd === "save_session");
    expect(saves.length).toBeGreaterThan(0);
    for (const s of saves) expect(s.args?.mode).toBe("work");

    // 全局仍是 Work，但若激活的是 Code 会话，发送必须带该会话的 code
    captured.calls = [];
    act(() => mounted.api.selectSession("c-shared"));
    await waitFor(() => expect(mounted.api.activeSession?.id).toBe("c-shared"));
    await act(async () => {
      await mounted.api.sendMessage("帮我看看这个文件");
    });
    const sentCode = captured.calls.find((c) => c.cmd === "send_message");
    expect(sentCode?.args?.sessionId).toBe("c-shared");
    expect(sentCode?.args?.appMode).toBe("code");
    const savesCode = captured.calls.filter((c) => c.cmd === "save_session");
    for (const s of savesCode) expect(s.args?.mode).toBe("code");
  });

  it("启动界面为「新聊天」时激活空白草稿，历史会话与工作区仍保留", async () => {
    localStorage.setItem("aura-mode", "work");
    localStorage.setItem("aura.startup.view", "new");
    const mounted = await mountStore();
    expect(mounted.api.activeSession?.messages).toHaveLength(0);
    expect(mounted.api.activeSession?.id).not.toBe("w1");
    expect(mounted.api.sessions.map((s) => s.id)).toContain("w1");
    expect(mounted.api.workspaces).toContain("E:/docs");
    expect(mounted.api.activeId).not.toBe("w1");
  });

  it("启动界面为「上次打开的项目」时恢复上次会话", async () => {
    localStorage.setItem("aura-mode", "work");
    localStorage.setItem("aura.startup.view", "last");
    const mounted = await mountStore();
    expect(mounted.api.activeId).toBe("w1");
    expect(mounted.api.activeSession?.messages.length).toBeGreaterThan(0);
  });

  it("移除工作区只删除当前模式的会话，不误删另一模式同目录会话", async () => {
    localStorage.setItem("aura-mode", "code");
    const mounted = await mountStore();

    await act(async () => {
      await mounted.api.removeWorkspace("E:/shared");
    });
    const call = captured.calls.find((c) => c.cmd === "remove_workspace");
    expect(call?.args?.path).toBe("E:/shared");
    expect(call?.args?.sessionIds).toEqual(["c-shared"]);
    expect(mounted.api.sessions.map((s) => s.id)).not.toContain("c-shared");

    const { setAppMode } = await import("./lib/appMode");
    act(() => setAppMode("work"));
    await waitFor(() => expect(mounted.api.appMode).toBe("work"));
    expect(mounted.api.sessions.map((s) => s.id)).toContain("w-shared");
  });
});

describe("Store Work 文档附件", () => {
  it("解析成功/失败回填附件状态，支持去重、移除与清空", async () => {
    localStorage.setItem("aura-mode", "work");
    captured.parseDoc = async (path) => {
      if (path.endsWith("broken.docx")) {
        throw new Error("文档结构损坏或不是有效的 Word 文档");
      }
      return {
        kind: "markdown",
        name: "plan.md",
        size: 2048,
        text: "# 计划\n本周完成本地解析",
        meta: { truncated: true, original_chars: 50_000 },
      };
    };
    const mounted = await mountStore();

    act(() => {
      mounted.api.addDocAttachments([
        "E:/docs/plan.md",
        "E:/docs/plan.md",
        "E:/docs/broken.docx",
        "E:/docs/ignore.exe",
      ]);
    });
    expect(mounted.api.docAttachments.map((d) => d.name)).toEqual([
      "plan.md",
      "broken.docx",
    ]);
    expect(mounted.api.docAttachments.every((d) => d.status === "parsing")).toBe(true);

    await waitFor(() => {
      expect(mounted.api.docAttachments.every((d) => d.status !== "parsing")).toBe(true);
    });
    const [ok, bad] = mounted.api.docAttachments;
    expect(ok.status).toBe("ready");
    expect(ok.kind).toBe("markdown");
    expect(ok.size).toBe(2048);
    expect(ok.text).toContain("本周完成本地解析");
    expect(ok.truncated).toBe(true);
    expect(ok.originalChars).toBe(50_000);
    expect(bad.status).toBe("error");
    expect(bad.error).toContain("损坏");

    act(() => mounted.api.removeDocAttachment(bad.id));
    expect(mounted.api.docAttachments.map((d) => d.name)).toEqual(["plan.md"]);

    act(() => mounted.api.clearDocAttachments());
    expect(mounted.api.docAttachments).toEqual([]);
  });
});
