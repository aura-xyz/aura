import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { openUrlMock } = vi.hoisted(() => ({
  openUrlMock: vi.fn(() => Promise.resolve()),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (...args: unknown[]) => openUrlMock(...(args as [])),
}));

vi.mock("../lib/api", () => ({
  // 默认挂起：未显式 mock 元信息的用例不应有异步 setState 干扰 fake timers / act
  fetchPageMeta: vi.fn(() => new Promise(() => {})),
}));

import { fetchPageMeta } from "../lib/api";
import { __resetResearchNotes, loadResearchNotes } from "../lib/researchNotes";
import { WebBrowserPanel } from "./WebBrowserPanel";

function go(raw: string, container?: HTMLElement) {
  const scope = container ?? document.body;
  const input = within(scope).getByLabelText("网址");
  fireEvent.change(input, { target: { value: raw } });
  fireEvent.submit(input.closest("form") as HTMLFormElement);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  __resetResearchNotes();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("内置浏览器面板", () => {
  it("未输入网址时不渲染 iframe", () => {
    render(<WebBrowserPanel />);
    expect(screen.queryByTitle("内置浏览器")).toBeNull();
    expect(screen.getByText(/输入网址开始浏览/)).toBeInTheDocument();
  });

  /// 暗色下 bg-white 是一块刺眼的白板；背景必须跟 --surface 走。
  it("iframe 背景使用 surface 令牌而非硬编码白色", () => {
    render(<WebBrowserPanel />);
    go("example.com");

    const frame = screen.getByTitle("内置浏览器");
    expect(frame).toHaveAttribute("src", "https://example.com");
    expect(frame.className).toContain("bg-surface");
    expect(frame.className).not.toContain("bg-white");
  });

  it("加载完成前显示骨架屏，onLoad 后移除", () => {
    render(<WebBrowserPanel />);
    go("example.com");

    expect(
      screen.getByRole("status", { name: "正在加载网页" }),
    ).toBeInTheDocument();
    fireEvent.load(screen.getByTitle("内置浏览器"));
    expect(screen.queryByRole("status", { name: "正在加载网页" })).toBeNull();
  });

  /// 跨域站点不会回报「被拒绝嵌入」，只能靠超时推断；此时必须给出出口。
  it("8 秒未触发 onLoad 时提示拒绝嵌入，可转系统浏览器打开", () => {
    vi.useFakeTimers();
    render(<WebBrowserPanel />);
    go("example.com");

    expect(screen.queryByText("该站点拒绝嵌入")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(8000);
    });

    expect(screen.getByText("该站点拒绝嵌入")).toBeInTheDocument();
    // 工具栏也有同名按钮，限定在引导卡内部点击。
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button"));
    expect(openUrlMock).toHaveBeenCalledWith("https://example.com");
  });

  it("页面正常加载后即使超时也不误报拒绝嵌入", () => {
    vi.useFakeTimers();
    render(<WebBrowserPanel />);
    go("example.com");

    fireEvent.load(screen.getByTitle("内置浏览器"));
    act(() => {
      vi.advanceTimersByTime(8000);
    });

    expect(screen.queryByText("该站点拒绝嵌入")).toBeNull();
  });

  it("加载中可停止，工具栏出现停止按钮后回到刷新", () => {
    render(<WebBrowserPanel />);
    go("example.com");
    fireEvent.click(screen.getByRole("button", { name: "停止加载" }));
    expect(screen.queryByRole("status", { name: "正在加载网页" })).toBeNull();
    expect(screen.getByRole("button", { name: "刷新" })).toBeInTheDocument();
  });

  it("元信息返回后自动更新标签标题", async () => {
    vi.mocked(fetchPageMeta).mockResolvedValueOnce({
      url: "https://example.com",
      final_url: "https://example.com",
      status: 200,
      title: "Example Domain Title",
      description: "Demo desc",
      excerpt: "Body excerpt",
      content_type: "text/html",
    });
    const rename = vi.fn();
    render(
      <WebBrowserPanel
        tab={{
          id: "t1",
          kind: "web",
          contentId: "web:1",
          title: "新标签页",
        }}
        onRenameTab={rename}
      />,
    );
    go("example.com");
    await waitFor(() =>
      expect(rename).toHaveBeenCalledWith("t1", "Example Domain Title"),
    );
  });

  it("页面操作菜单可附加当前页到对话", async () => {
    vi.mocked(fetchPageMeta).mockResolvedValueOnce({
      url: "https://example.com",
      final_url: "https://example.com",
      status: 200,
      title: "Example Title",
      description: "Demo desc",
      excerpt: "Body excerpt",
      content_type: "text/html",
    });
    const insert = vi.fn();
    render(<WebBrowserPanel onInsertInput={insert} />);
    go("example.com");
    await waitFor(() => expect(fetchPageMeta).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "页面操作" }));
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "附加当前页到对话" })).not.toBeDisabled(),
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: "附加当前页到对话" }),
    );
    expect(insert).toHaveBeenCalledTimes(1);
    const text = insert.mock.calls[0][0] as string;
    expect(text).toContain("[Example Title](https://example.com)");
    expect(text).toContain("> Demo desc");
  });

  it("工具栏显式附加当前页按钮可把页面附加到对话", async () => {
    vi.mocked(fetchPageMeta).mockResolvedValueOnce({
      url: "https://example.com",
      final_url: "https://example.com",
      status: 200,
      title: "Example Title",
      description: "Demo desc",
      excerpt: "Body excerpt",
      content_type: "text/html",
    });
    const insert = vi.fn();
    render(<WebBrowserPanel onInsertInput={insert} />);
    go("example.com");
    await waitFor(() => expect(fetchPageMeta).toHaveBeenCalled());
    const btn = screen.getByRole("button", { name: "附加当前页到对话" });
    await waitFor(() => expect(btn).not.toBeDisabled());
    await userEvent.click(btn);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert.mock.calls[0][0]).toContain("[Example Title](https://example.com)");
  });

  it("无输入框回调时工具栏附加当前页按钮禁用", () => {
    render(<WebBrowserPanel />);
    go("example.com");
    expect(screen.getByRole("button", { name: "附加当前页到对话" })).toBeDisabled();
  });

  it("主页按钮清空当前页面回到起始态", () => {
    render(<WebBrowserPanel />);
    go("example.com");
    expect(screen.getByTitle("内置浏览器")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "主页" }));
    expect(screen.queryByTitle("内置浏览器")).toBeNull();
  });

  it("摘录当前页到网页研究（按会话保存）", async () => {
    vi.mocked(fetchPageMeta).mockResolvedValueOnce({
      url: "https://example.com",
      final_url: "https://example.com",
      status: 200,
      title: "Example Title",
      description: "Demo desc",
      excerpt: "Body excerpt",
      content_type: "text/html",
    });
    const rename = vi.fn();
    render(
      <WebBrowserPanel
        sessionId="s1"
        tab={{ id: "t1", kind: "web", contentId: "web:1", title: "新标签页" }}
        onRenameTab={rename}
      />,
    );
    go("example.com");
    await waitFor(() =>
      expect(rename).toHaveBeenCalledWith("t1", "Example Title"),
    );
    fireEvent.click(screen.getByRole("button", { name: "页面操作" }));
    await userEvent.click(
      screen.getByRole("menuitem", { name: "摘录到网页研究" }),
    );
    const notes = loadResearchNotes("s1");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      title: "Example Title",
      url: "https://example.com",
      excerpt: "Demo desc",
    });
  });
});
