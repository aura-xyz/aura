import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listShells: vi.fn(),
  getTerminalShell: vi.fn(),
  setTerminalShell: vi.fn(),
  rememberShell: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("../lib/terminal", () => ({
  listShells: mocks.listShells,
  getTerminalShell: mocks.getTerminalShell,
  setTerminalShell: mocks.setTerminalShell,
  rememberShell: mocks.rememberShell,
}));

vi.mock("../lib/notices", () => ({ notify: mocks.notify }));

import TerminalShellSetting from "./TerminalShellSetting";

const SHELLS = [
  { path: "C:\\Windows\\System32\\cmd.exe", name: "cmd.exe", kind: "cmd", args: [] },
  {
    path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    name: "powershell.exe",
    kind: "powershell",
    args: ["-NoLogo"],
  },
  {
    path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    name: "pwsh.exe",
    kind: "pwsh",
    args: ["-NoLogo"],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listShells.mockResolvedValue(SHELLS);
  mocks.getTerminalShell.mockResolvedValue("");
  mocks.setTerminalShell.mockImplementation(async (p: string) => p);
});

async function openSelect() {
  const trigger = await screen.findByLabelText("集成终端 Shell");
  await waitFor(() => expect(trigger).not.toBeDisabled());
  fireEvent.click(trigger);
  return trigger;
}

describe("集成终端 Shell 设置", () => {
  it("使用设计系统下拉并探测可用 Shell（含系统默认选项）", async () => {
    render(<TerminalShellSetting />);
    const trigger = await screen.findByLabelText("集成终端 Shell");
    expect(trigger).toHaveAttribute("role", "combobox");
    expect(trigger).toHaveTextContent("系统默认（自动检测）");
    expect(trigger.className).toContain("rounded-md");
    expect(trigger.className).toContain("border-default");
    expect(trigger.className).toContain("bg-elevated");
    await waitFor(() => expect(trigger).not.toBeDisabled());

    fireEvent.click(trigger);
    const list = screen.getByRole("listbox", { name: "集成终端 Shell" });
    expect(list.parentElement).toBe(document.body);
    expect(screen.getByRole("option", { name: "系统默认（自动检测）" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "cmd.exe · cmd" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "powershell.exe · powershell" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "pwsh.exe · pwsh" })).toBeInTheDocument();
  });

  it("选择后保存到后端并同步本地启动页偏好", async () => {
    render(<TerminalShellSetting />);
    const trigger = await openSelect();
    fireEvent.click(screen.getByRole("option", { name: "pwsh.exe · pwsh" }));
    await waitFor(() =>
      expect(mocks.setTerminalShell).toHaveBeenCalledWith(SHELLS[2].path),
    );
    await waitFor(() => expect(trigger).toHaveTextContent("pwsh.exe · pwsh"));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(mocks.rememberShell).toHaveBeenCalledWith(SHELLS[2].path);
    expect(mocks.notify).toHaveBeenCalledWith("ok", "默认终端 Shell 已设为 pwsh.exe");
  });

  it("切回系统默认时清理本地偏好", async () => {
    mocks.getTerminalShell.mockResolvedValue(SHELLS[2].path);
    mocks.setTerminalShell.mockResolvedValue("");
    render(<TerminalShellSetting />);
    const trigger = await openSelect();
    expect(trigger).toHaveTextContent("pwsh.exe · pwsh");
    fireEvent.click(screen.getByRole("option", { name: "系统默认（自动检测）" }));
    await waitFor(() => expect(mocks.setTerminalShell).toHaveBeenCalledWith(""));
    await waitFor(() => expect(mocks.rememberShell).toHaveBeenCalledWith(""));
    await waitFor(() => expect(trigger).toHaveTextContent("系统默认（自动检测）"));
    expect(mocks.notify).toHaveBeenCalledWith("ok", "已恢复系统默认终端 Shell");
  });

  it("保存失败时给出可读错误且不改当前值", async () => {
    mocks.setTerminalShell.mockRejectedValueOnce("无法使用所选 Shell：shell 不存在");
    render(<TerminalShellSetting />);
    const trigger = await openSelect();
    fireEvent.click(screen.getByRole("option", { name: "pwsh.exe · pwsh" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法使用所选 Shell");
    expect(trigger).toHaveTextContent("系统默认（自动检测）");
    expect(mocks.rememberShell).not.toHaveBeenCalled();
  });

  it("已保存的 Shell 当前缺失时提前提示会回退系统默认", async () => {
    mocks.getTerminalShell.mockResolvedValue("C:/removed/bash.exe");
    render(<TerminalShellSetting />);
    const trigger = await screen.findByLabelText("集成终端 Shell");
    await waitFor(() =>
      expect(trigger).toHaveTextContent("bash.exe（当前不可用，将回退系统默认）"),
    );
    expect(trigger).toHaveAttribute("title", expect.stringContaining("当前不可用"));
    expect(screen.getByRole("status")).toHaveTextContent("当前不存在");
    fireEvent.click(trigger);
    expect(
      screen.getByRole("option", { name: /bash.exe（当前不可用，将回退系统默认）/ }),
    ).toBeInTheDocument();
  });
});
