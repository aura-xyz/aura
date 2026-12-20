import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { addTodoStep, openUrlMock } = vi.hoisted(() => ({
  addTodoStep: vi.fn(),
  openUrlMock: vi.fn(() => Promise.resolve()),
}));

vi.mock("../store", () => ({
  useStore: () => ({ addTodoStep }),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (...args: unknown[]) => openUrlMock(...(args as [])),
}));

import {
  __resetResearchNotes,
  addResearchNote,
  loadResearchNotes,
} from "../lib/researchNotes";
import ResearchPanel from "./ResearchPanel";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetResearchNotes();
});

describe("ResearchPanel", () => {
  it("空状态引导去浏览器摘录", async () => {
    const openBrowser = vi.fn();
    render(<ResearchPanel sessionId="s1" onOpenBrowser={openBrowser} />);
    expect(screen.getByText("还没有研究笔记")).toBeInTheDocument();
    await userEvent.click(
      screen.getAllByRole("button", { name: /打开浏览器/ })[1],
    );
    expect(openBrowser).toHaveBeenCalled();
  });

  it("列出笔记并支持附加、整理文档、加入任务与删除", async () => {
    addResearchNote("s1", {
      title: "Example",
      url: "https://example.com",
      excerpt: "摘录内容",
    });
    const insert = vi.fn();
    render(<ResearchPanel sessionId="s1" onInsertInput={insert} />);
    expect(screen.getByText("Example")).toBeInTheDocument();
    expect(screen.getByText("摘录内容")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "附加到对话：Example" }));
    expect(insert.mock.calls[0][0]).toContain("[Example](https://example.com)");
    expect(insert.mock.calls[0][0]).toContain("> 摘录内容");

    await userEvent.click(screen.getByRole("button", { name: "整理成文档：Example" }));
    expect(insert.mock.calls[1][0]).toContain("整理成一份结构清晰的文档");

    await userEvent.click(screen.getByRole("button", { name: "加入任务：Example" }));
    expect(addTodoStep).toHaveBeenCalledWith("研究：Example");

    await userEvent.click(screen.getByRole("button", { name: "删除笔记：Example" }));
    expect(loadResearchNotes("s1")).toHaveLength(0);
  });

  it("整理全部为文档", async () => {
    addResearchNote("s1", { title: "A", url: "https://a.test" });
    addResearchNote("s1", { title: "B", url: "https://b.test" });
    const insert = vi.fn();
    render(<ResearchPanel sessionId="s1" onInsertInput={insert} />);
    await userEvent.click(screen.getByRole("button", { name: "整理全部为文档" }));
    const text = insert.mock.calls[0][0] as string;
    expect(text).toContain("## A");
    expect(text).toContain("## B");
  });
});
