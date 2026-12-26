import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api", () => ({
  listWorkspaceDocuments: vi.fn(),
  readFileStream: vi.fn(),
  parseDocument: vi.fn(),
}));

const { revealMock } = vi.hoisted(() => ({
  revealMock: vi.fn(() => Promise.resolve()),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: (...args: unknown[]) => revealMock(...(args as [])),
}));

import {
  listWorkspaceDocuments,
  parseDocument,
  readFileStream,
} from "../lib/api";
import WorkDocsPanel from "./WorkDocsPanel";

const DOCS = [
  {
    path: "/reports/plan.md",
    name: "plan.md",
    ext: "md",
    size: 1200,
    modified_ms: 1_700_000_000_000,
    absolute_path: "C:/work/reports/plan.md",
    root: "workspace" as const,
    status: "ready" as const,
  },
  {
    path: "/data.xlsx",
    name: "data.xlsx",
    ext: "xlsx",
    size: 4096,
    modified_ms: 1_600_000_000_000,
    absolute_path: "C:/work/data.xlsx",
    root: "workspace" as const,
    status: "empty" as const,
  },
  {
    path: "/contract.docx",
    name: "contract.docx",
    ext: "docx",
    size: 8192,
    modified_ms: 1_500_000_000_000,
    absolute_path: "C:/work/contract.docx",
    root: "workspace" as const,
    status: "ready" as const,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listWorkspaceDocuments).mockResolvedValue(DOCS);
  vi.mocked(readFileStream).mockResolvedValue({
    content: "# 标题\n正文",
    truncated: false,
    total_bytes: 10,
    sent_bytes: 10,
  });
  vi.mocked(parseDocument).mockResolvedValue({
    text: "# 解析文本\n正文",
    tables: "| 列A | 列B |\n| --- | --- |\n| 1 | 2 |",
    meta: { truncated: false, original_chars: 100 },
  });
});

describe("WorkDocsPanel", () => {
  it("列出工作区文档并支持筛选", async () => {
    render(<WorkDocsPanel sessionId="s1" workspace="C:\\work" />);
    expect(await screen.findByText("plan.md")).toBeInTheDocument();
    expect(screen.getByText("data.xlsx")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("筛选文档"), "xlsx");
    expect(screen.queryByText("plan.md")).toBeNull();
    expect(screen.getByText("data.xlsx")).toBeInTheDocument();
  });

  it("打开 Markdown 预览并可附加到对话", async () => {
    const insert = vi.fn();
    render(<WorkDocsPanel sessionId="s1" onInsertInput={insert} />);
    await userEvent.click(await screen.findByText("plan.md"));
    await waitFor(() =>
      expect(readFileStream).toHaveBeenCalledWith("s1", "/reports/plan.md"),
    );
    expect(await screen.findByText("标题")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "附加到对话" }));
    expect(insert).toHaveBeenCalledWith("@/reports/plan.md");
  });

  it("Work 模式附加文档产物走附件解析链路", async () => {
    const addDocuments = vi.fn();
    const insert = vi.fn();
    render(
      <WorkDocsPanel
        sessionId="s1"
        appMode="work"
        onInsertInput={insert}
        onAddDocuments={addDocuments}
      />,
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "附加 plan.md" }),
    );
    expect(addDocuments).toHaveBeenCalledWith(["C:/work/reports/plan.md"]);
    expect(insert).not.toHaveBeenCalled();
  });

  it("办公格式解析预览并展示表格与截断提示", async () => {
    vi.mocked(parseDocument).mockResolvedValue({
      text: "# 解析文本\n正文",
      tables: "| 列A |\n| --- |\n| 1 |",
      meta: { truncated: true, original_chars: 24000 },
    });
    render(<WorkDocsPanel sessionId="s1" appMode="work" />);
    await userEvent.click(await screen.findByText("data.xlsx"));
    await waitFor(() =>
      expect(parseDocument).toHaveBeenCalledWith("C:/work/data.xlsx"),
    );
    expect(await screen.findByText("解析文本")).toBeInTheDocument();
    expect(screen.getByText("文档较长，仅预览前面部分内容。")).toBeInTheDocument();
    expect(readFileStream).not.toHaveBeenCalled();
  });

  it("docx 解析失败显示错误提示", async () => {
    vi.mocked(parseDocument).mockRejectedValue(new Error("解析失败"));
    render(<WorkDocsPanel sessionId="s1" appMode="work" />);
    await userEvent.click(await screen.findByText("contract.docx"));
    expect(await screen.findByText(/无法预览/)).toBeInTheDocument();
  });

  it("非文本格式显示说明并可在文件夹中显示", async () => {
    vi.mocked(listWorkspaceDocuments).mockResolvedValue([
      {
        path: "/image.png",
        name: "image.png",
        ext: "png",
        size: 100,
        modified_ms: 1_500_000_000_000,
        absolute_path: "C:/work/image.png",
        root: "workspace" as const,
        status: "ready" as const,
      },
    ]);
    render(<WorkDocsPanel sessionId="s1" />);
    await userEvent.click(await screen.findByText("image.png"));
    expect(readFileStream).not.toHaveBeenCalled();
    expect(parseDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "在文件夹中显示" })[0]);
    await waitFor(() =>
      expect(revealMock).toHaveBeenCalledWith("C:/work/image.png"),
    );
  });

  it("空列表可新建文档并插入指令", async () => {
    vi.mocked(listWorkspaceDocuments).mockResolvedValue([]);
    const insert = vi.fn();
    render(<WorkDocsPanel sessionId="s1" onInsertInput={insert} />);
    expect(await screen.findByText("还没有文档产物")).toBeInTheDocument();
    await userEvent.click(
      screen.getAllByRole("button", { name: /新建文档/ })[0],
    );
    expect(insert).toHaveBeenCalledWith("请帮我创建一份文档，主题：");
  });
});
