import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import StartupSetting from "./StartupSetting";

beforeEach(() => {
  localStorage.clear();
});

describe("启动界面设置", () => {
  it("提供「上次打开的项目 / 新聊天」两个选项并持久化", () => {
    render(<StartupSetting />);
    const group = screen.getByRole("group", { name: "启动界面" });
    expect(group).toBeInTheDocument();
    const last = screen.getByRole("button", { name: "上次打开的项目" });
    const fresh = screen.getByRole("button", { name: "新聊天" });
    expect(last).toHaveAttribute("aria-pressed", "true");
    expect(fresh).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(fresh);
    expect(fresh).toHaveAttribute("aria-pressed", "true");
    expect(last).toHaveAttribute("aria-pressed", "false");
    expect(localStorage.getItem("aura.startup.view")).toBe("new");

    fireEvent.click(last);
    expect(last).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("aura.startup.view")).toBe("last");
  });

  it("初始状态读取已保存的偏好", () => {
    localStorage.setItem("aura.startup.view", "new");
    render(<StartupSetting />);
    expect(screen.getByRole("button", { name: "新聊天" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});
