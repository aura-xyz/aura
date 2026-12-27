import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import HelpTip from "./HelpTip";

describe("HelpTip", () => {
  it("默认折叠隐藏说明，hover 后展示气泡，移出后收起", async () => {
    const user = userEvent.setup();
    render(<HelpTip label="这里是说明文字" />);
    expect(screen.queryByRole("tooltip")).toBeNull();
    const tip = screen.getByRole("tooltip", { hidden: true });
    expect(tip).toHaveTextContent("这里是说明文字");
    expect(tip).not.toBeVisible();

    await user.hover(screen.getByLabelText("查看说明"));
    expect(screen.getByRole("tooltip")).toBeVisible();

    await user.unhover(screen.getByLabelText("查看说明"));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("键盘聚焦同样展示，且通过 aria-describedby 关联", async () => {
    const user = userEvent.setup();
    render(<HelpTip label="键盘可读" ariaLabel="帮助" />);
    const btn = screen.getByLabelText("帮助");
    const tip = screen.getByRole("tooltip", { hidden: true });
    expect(btn).toHaveAttribute("aria-describedby", tip.id);
    await user.tab();
    expect(btn).toHaveFocus();
    expect(screen.getByRole("tooltip")).toBeVisible();
  });

  it("点击图标获得焦点时展示，失焦后收起", async () => {
    const user = userEvent.setup();
    render(<HelpTip label="点击切换" />);
    const btn = screen.getByLabelText("查看说明");
    await user.click(btn);
    expect(screen.getByRole("tooltip")).toBeVisible();
    await user.tab();
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
