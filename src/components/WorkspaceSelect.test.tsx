import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { openMock } = vi.hoisted(() => ({
  openMock: vi.fn(async (): Promise<string | string[] | null> => "E:/dev/picked"),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock }));

vi.mock("../lib/notices", () => ({ notify: vi.fn() }));
vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return { ...actual, createTempWorkspace: vi.fn() };
});

import { createTempWorkspace } from "../lib/api";
import { notify } from "../lib/notices";
import WorkspaceSelect from "./WorkspaceSelect";

const mockCreateTemp = vi.mocked(createTempWorkspace);

beforeEach(() => {
  vi.clearAllMocks();
  openMock.mockResolvedValue("E:/dev/picked");
});

describe("WorkspaceSelect", () => {
  it("点击胶囊弹出菜单：选择文件夹 / 无工作区（临时目录）", async () => {
    render(<WorkspaceSelect workspace="" onChange={vi.fn(async () => {})} />);
    const trigger = screen.getByRole("button", { name: "选择工作区目录" });
    expect(trigger).toHaveTextContent("选择工作区");
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(screen.queryByRole("menu", { name: "工作区选项" })).toBeNull();

    await userEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "工作区选项" });
    expect(menu).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /选择文件夹/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /无工作区（临时目录）/ })).toBeTruthy();
  });

  it("选择文件夹… 保持原有流程：弹目录选择并回传路径", async () => {
    const onChange = vi.fn(async () => {});
    render(<WorkspaceSelect workspace="" onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: "选择工作区目录" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /选择文件夹/ }));
    await waitFor(() => expect(openMock).toHaveBeenCalledTimes(1));
    expect(openMock).toHaveBeenCalledWith({
      directory: true,
      title: "选择工作区目录",
    });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("E:/dev/picked"));
  });

  it("无工作区（临时目录）：调 create_temp_workspace 并把路径交给上层绑定会话", async () => {
    const path = "C:/Users/JackSai/Aura/2026-12-27-09-07-05";
    mockCreateTemp.mockResolvedValue(path);
    const onChange = vi.fn(async () => {});
    render(<WorkspaceSelect workspace="" onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: "选择工作区目录" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /无工作区（临时目录）/ }));
    await waitFor(() => expect(mockCreateTemp).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(path));
    // 选完菜单收起
    expect(screen.queryByRole("menu", { name: "工作区选项" })).toBeNull();
  });

  it("创建临时目录失败时提示错误且不绑定空路径", async () => {
    mockCreateTemp.mockRejectedValue(new Error("创建临时工作区失败：拒绝访问"));
    const onChange = vi.fn(async () => {});
    render(<WorkspaceSelect workspace="" onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: "选择工作区目录" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /无工作区（临时目录）/ }));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        "error",
        "创建临时工作区失败：Error: 创建临时工作区失败：拒绝访问",
      ),
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it("已绑定工作区显示目录名；点击外部收起菜单", async () => {
    render(
      <WorkspaceSelect
        workspace="C:/Users/JackSai/Aura/2026-12-27-09-07-05"
        onChange={vi.fn(async () => {})}
      />,
    );
    const trigger = screen.getByRole("button", {
      name: "工作区：2026-12-27-09-07-05",
    });
    expect(trigger).toHaveTextContent("2026-12-27-09-07-05");
    await userEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "工作区选项" })).toBeTruthy();
    // 菜单项点击外部（在触发按钮与面板之外）关闭
    const menuItem = screen.getByRole("menuitem", { name: /选择文件夹/ });
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu", { name: "工作区选项" })).toBeNull();
    expect(menuItem).toBeTruthy();
  });
});
