import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * v0.8.1 P06 的前端契约：后端换成「结构 + 截断标记」后，面板必须把
 * 截断明确告诉用户，而不是静默少显示一堆条目 / 半截文件。
 */
vi.mock("../lib/api", () => ({
  listDirectory: vi.fn(),
  readFileStream: vi.fn(),
  searchWorkspaceFiles: vi.fn(),
  createWorkspaceFile: vi.fn(),
  writeWorkspaceFile: vi.fn(),
  renameWorkspaceEntry: vi.fn(),
  deleteWorkspaceEntry: vi.fn(),
}));

import {
  createWorkspaceFile,
  deleteWorkspaceEntry,
  listDirectory,
  readFileStream,
  renameWorkspaceEntry,
  searchWorkspaceFiles,
} from "../lib/api";
import { FileBrowserPanel } from "./FileBrowserPanel";

const ONE_FILE = [
  { name: "a.txt", path: "/a.txt", is_dir: false, size: 12, modified_ms: 0 },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listDirectory).mockResolvedValue({
    entries: ONE_FILE,
    truncated: false,
    total: 1,
  });
  vi.mocked(readFileStream).mockResolvedValue({
    content: "文件内容",
    truncated: false,
    total_bytes: 12,
    sent_bytes: 12,
  });
});

describe("FileBrowserPanel 截断提示", () => {
  it("未截断时不显示任何提示", async () => {
    render(<FileBrowserPanel sessionId="s1" workspace="E:/dev/aura" />);
    await waitFor(() => expect(listDirectory).toHaveBeenCalled());
    expect(screen.queryByText(/目录条目过多/)).toBeNull();
  });

  it("目录超过上限时显示真实总数与已显示条数", async () => {
    vi.mocked(listDirectory).mockResolvedValue({
      entries: ONE_FILE,
      truncated: true,
      total: 5000,
    });
    render(<FileBrowserPanel sessionId="s1" workspace="E:/dev/aura" />);
    expect(await screen.findByText(/目录条目过多/)).toHaveTextContent("5000");
  });

  it("大文件被截断时显示已预览量与总量", async () => {
    vi.mocked(readFileStream).mockResolvedValue({
      content: "前 2MB 内容",
      truncated: true,
      total_bytes: 5 * 1024 * 1024,
      sent_bytes: 2 * 1024 * 1024,
    });
    render(<FileBrowserPanel sessionId="s1" workspace="E:/dev/aura" />);
    await waitFor(() => expect(listDirectory).toHaveBeenCalled());
    await userEvent.click(await screen.findByRole("button", { name: /^a\.txt/ }));
    const notice = await screen.findByText(/文件较大，仅预览前/);
    expect(notice).toHaveTextContent("2.00 MB");
    expect(notice).toHaveTextContent("5.00 MB");
  });
});

describe("FileBrowserPanel 工作台交互", () => {
  it("全文搜索命中高亮并可预览", async () => {
    vi.mocked(searchWorkspaceFiles).mockResolvedValue([
      { path: "/src/a.ts", line: 3, snippet: "const foo = 1;" },
    ]);
    render(<FileBrowserPanel sessionId="s1" workspace="E:/dev/aura" />);
    await waitFor(() => expect(listDirectory).toHaveBeenCalled());
    await userEvent.click(screen.getByRole("button", { name: "全文搜索" }));
    await userEvent.type(screen.getByLabelText("搜索工作区内容"), "foo");
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(searchWorkspaceFiles).toHaveBeenCalledWith("s1", "foo", 40),
    );
    const hit = await screen.findByRole("button", { name: /\/src\/a\.ts/ });
    expect(hit.querySelector("mark")).toHaveTextContent("foo");
    await userEvent.click(hit);
    await waitFor(() =>
      expect(readFileStream).toHaveBeenCalledWith("s1", "/src/a.ts"),
    );
    expect(await screen.findByRole("button", { name: "关闭预览" })).toBeTruthy();
  });

  it("预览后附加到对话会回传 @ 路径", async () => {
    const onInsert = vi.fn();
    render(<FileBrowserPanel sessionId="s1" workspace="E:/dev/aura" onInsertInput={onInsert} />);
    await waitFor(() => expect(listDirectory).toHaveBeenCalled());
    await userEvent.click(await screen.findByRole("button", { name: /^a\.txt/ }));
    await userEvent.click(await screen.findByRole("button", { name: "附加到对话" }));
    expect(onInsert).toHaveBeenCalledWith("@/a.txt");
  });

  it("新建文件调用后端创建并刷新目录", async () => {
    vi.mocked(createWorkspaceFile).mockResolvedValue("/notes.md");
    render(<FileBrowserPanel sessionId="s1" workspace="E:/dev/aura" />);
    await waitFor(() => expect(listDirectory).toHaveBeenCalled());
    await userEvent.click(screen.getByRole("button", { name: "新建文件" }));
    await userEvent.type(screen.getByLabelText("新文件名"), "notes.md");
    await userEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() =>
      expect(createWorkspaceFile).toHaveBeenCalledWith("s1", "/notes.md", ""),
    );
  });

  it("右键菜单可触发重命名与删除的后端命令", async () => {
    vi.mocked(renameWorkspaceEntry).mockResolvedValue("/b.txt");
    vi.mocked(deleteWorkspaceEntry).mockResolvedValue(undefined);
    render(<FileBrowserPanel sessionId="s1" workspace="E:/dev/aura" />);
    await waitFor(() => expect(listDirectory).toHaveBeenCalled());

    await userEvent.click(screen.getByRole("button", { name: "更多操作 a.txt" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
    const input = await screen.findByLabelText("新名称");
    await userEvent.clear(input);
    await userEvent.type(input, "b.txt");
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(renameWorkspaceEntry).toHaveBeenCalledWith("s1", "/a.txt", "b.txt"),
    );

    await userEvent.click(screen.getByRole("button", { name: "更多操作 a.txt" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    await waitFor(() =>
      expect(deleteWorkspaceEntry).toHaveBeenCalledWith("s1", "/a.txt"),
    );
  });

  it("未选工作区时不拉取目录、不显示空目录列表，只给引导文案", () => {
    render(<FileBrowserPanel sessionId="s1" workspace="" />);
    expect(listDirectory).not.toHaveBeenCalled();
    expect(screen.getByText("尚未选择工作区")).toBeInTheDocument();
    expect(screen.queryByText("空目录")).toBeNull();
    expect(screen.queryByRole("button", { name: "新建文件" })).toBeNull();
  });

  it("工作区被清空后不残留上一工作区的列表项与预览", async () => {
    const { rerender } = render(
      <FileBrowserPanel sessionId="s1" workspace="E:/dev/aura" />,
    );
    expect(
      await screen.findByRole("button", { name: /^a\.txt/ }),
    ).toBeInTheDocument();
    rerender(<FileBrowserPanel sessionId="s1" workspace="" />);
    expect(screen.queryByText("a.txt")).toBeNull();
    expect(screen.queryByText("空目录")).toBeNull();
    expect(screen.getByText("尚未选择工作区")).toBeInTheDocument();
  });
});
