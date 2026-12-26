import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import Select from "./Select";

const OPTIONS = [
  { value: "", label: "跟随系统默认", title: "系统默认（自动检测）" },
  { value: "cmd", label: "cmd.exe · cmd" },
  {
    value: "pwsh",
    label:
      "C:/Program Files/PowerShell/7/pwsh.exe · 一个非常非常长的选项名称用于验证截断与悬浮提示",
  },
  { value: "bash", label: "bash.exe · bash" },
];

function trigger() {
  return screen.getByRole("combobox", { name: "终端 Shell" });
}

describe("Select 设计系统下拉", () => {
  it("触发器使用统一 Token 并截断长文本、带完整标题提示", () => {
    render(
      <Select
        value="pwsh"
        options={OPTIONS}
        onChange={vi.fn()}
        aria-label="终端 Shell"
      />,
    );
    const btn = trigger();
    expect(btn.className).toContain("rounded-md");
    expect(btn.className).toContain("border-default");
    expect(btn.className).toContain("bg-elevated");
    expect(btn.className).toContain("text-sm");
    expect(btn.className).toContain("focus-visible:ring-2");
    expect(btn.querySelector(".truncate")).not.toBeNull();
    expect(btn).toHaveAttribute("title", expect.stringContaining("pwsh.exe"));
    expect(btn.querySelector("svg")).toHaveAttribute("width", "14");
  });

  it("弹层通过 Portal 挂到 body、fixed 定位并使用统一圆角/边框/阴影", () => {
    render(
      <Select
        value=""
        options={OPTIONS}
        onChange={vi.fn()}
        aria-label="终端 Shell"
      />,
    );
    fireEvent.click(trigger());
    const list = screen.getByRole("listbox", { name: "终端 Shell" });
    expect(list.parentElement).toBe(document.body);
    expect(list.style.position).toBe("fixed");
    expect(list.className).toContain("rounded-lg");
    expect(list.className).toContain("border-subtle");
    expect(list.className).toContain("shadow-md");
    expect(list.className).toContain("overflow-y-auto");
    expect(list.className).toContain("p-1.5");

    const selected = screen.getByRole("option", { name: "跟随系统默认" });
    expect(selected).toHaveAttribute("aria-selected", "true");
    expect(selected.className).toContain("bg-primary-50");
    expect(selected.className).toContain("font-medium");
    // 长选项完整文本放 title，便于截断后悬浮查看
    const longOption = screen.getByRole("option", { name: /pwsh\.exe/ });
    expect(longOption).toHaveAttribute("title", expect.stringContaining("pwsh.exe"));
  });

  it("点击选项回传值并关闭弹层，相同值不触发 onChange", async () => {
    const onChange = vi.fn();
    render(
      <Select
        value="cmd"
        options={OPTIONS}
        onChange={onChange}
        aria-label="终端 Shell"
      />,
    );
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("option", { name: "bash.exe · bash" }));
    expect(onChange).toHaveBeenCalledWith("bash");
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("option", { name: "cmd.exe · cmd" }));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("键盘支持上下、Home/End、Enter 与 Esc", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Select
        value="cmd"
        options={OPTIONS}
        onChange={onChange}
        aria-label="终端 Shell"
      />,
    );
    const btn = trigger();
    btn.focus();
    // 向下打开并聚焦当前选中项
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(btn).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "cmd.exe · cmd" }).id,
    );
    // 向上循环到首项
    await user.keyboard("{ArrowUp}");
    expect(btn).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "跟随系统默认" }).id,
    );
    // End 跳到末项，Home 回到首项，再向下移动
    await user.keyboard("{End}");
    expect(btn).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "bash.exe · bash" }).id,
    );
    await user.keyboard("{Home}");
    expect(btn).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: "跟随系统默认" }).id,
    );
    await user.keyboard("{ArrowDown}{ArrowDown}");
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledWith("pwsh");
    expect(screen.queryByRole("listbox")).toBeNull();

    // Esc 关闭且不改值
    onChange.mockClear();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("点击外部关闭，禁用态无法展开", () => {
    render(
      <Select
        value="cmd"
        options={OPTIONS}
        onChange={vi.fn()}
        aria-label="终端 Shell"
      />,
    );
    fireEvent.click(trigger());
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();

    const { rerender } = render(
      <Select
        value="cmd"
        options={OPTIONS}
        onChange={vi.fn()}
        aria-label="禁用下拉"
        disabled
      />,
    );
    const disabled = screen.getByRole("combobox", { name: "禁用下拉" });
    expect(disabled).toBeDisabled();
    fireEvent.click(disabled);
    expect(screen.queryByRole("listbox")).toBeNull();
    rerender(<div />);
  });

  it("靠近窗口底部时向上翻转并限制高度，避免被裁切", () => {
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
    render(
      <Select
        value="cmd"
        options={OPTIONS}
        onChange={vi.fn()}
        aria-label="终端 Shell"
        maxHeight={200}
      />,
    );
    const btn = trigger();
    btn.getBoundingClientRect = () =>
      ({
        top: 540,
        bottom: 572,
        left: 40,
        right: 240,
        width: 200,
        height: 32,
        x: 40,
        y: 540,
        toJSON: () => ({}),
      }) as DOMRect;
    fireEvent.click(btn);
    const list = screen.getByRole("listbox");
    expect(list.style.position).toBe("fixed");
    expect(list.style.bottom).not.toBe("");
    expect(list.style.top).toBe("");
    expect(list.style.maxHeight).toBe("200px");
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: originalHeight,
    });
  });
});
