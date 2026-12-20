import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Badge, Button, Input, Modal, SettingsCard, SidebarItem, ToolCallCard } from "./index";

describe("v0.9.0 核心 UI 组件", () => {
  it("Button 四态变体与点击", async () => {
    const onClick = vi.fn();
    render(
      <>
        <Button variant="primary" onClick={onClick}>
          主按钮
        </Button>
        <Button variant="secondary">次按钮</Button>
        <Button variant="ghost">幽灵</Button>
        <Button variant="danger">删除</Button>
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "主按钮" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "主按钮" }).className).toContain("bg-primary-500");
    expect(screen.getByRole("button", { name: "删除" }).className).toContain("bg-danger-bg");
  });

  it("Input 支持受控输入与等宽开关", async () => {
    function Wrap() {
      const [v, setV] = useState("");
      return <Input aria-label="路径" mono value={v} onChange={(e) => setV(e.target.value)} />;
    }
    render(<Wrap />);
    const input = screen.getByRole("textbox", { name: "路径" });
    await userEvent.type(input, "models/llama");
    expect(input).toHaveValue("models/llama");
    expect(input.className).toContain("font-mono");
  });

  it("Badge 使用语义成对色并可等宽", () => {
    render(
      <Badge variant="success" mono>
        v0.9.0
      </Badge>,
    );
    const badge = screen.getByText("v0.9.0");
    expect(badge.className).toContain("bg-success-bg");
    expect(badge.className).toContain("border-success-border");
    expect(badge.className).toContain("font-mono");
  });

  it("SidebarItem 激活态带 aria-current 与主色指示条", () => {
    const { container } = render(
      <SidebarItem active icon={<span />} label="会话一" meta="刚刚" />,
    );
    const btn = screen.getByRole("button", { name: /会话一/ });
    expect(btn).toHaveAttribute("aria-current", "page");
    expect(btn.className).toContain("bg-primary-50");
    expect(container.querySelector("span.bg-primary-500")).not.toBeNull();
  });

  it("ToolCallCard 折叠/展开并渲染 children", async () => {
    function Wrap() {
      const [open, setOpen] = useState(false);
      return (
        <ToolCallCard
          expanded={open}
          onToggle={() => setOpen((v) => !v)}
          toggleLabel={open ? "折叠工具调用" : "展开工具调用"}
          title="3 项工具调用"
        >
          <p>明细</p>
        </ToolCallCard>
      );
    }
    render(<Wrap />);
    expect(screen.queryByText("明细")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "展开工具调用" }));
    expect(screen.getByText("明细")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "折叠工具调用" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("SettingsCard 渲染标题、说明与内容", () => {
    render(
      <SettingsCard title="外观" description="主题与字号">
        <p>内容</p>
      </SettingsCard>,
    );
    expect(screen.getByRole("heading", { name: "外观" })).toBeInTheDocument();
    expect(screen.getByText("主题与字号")).toBeInTheDocument();
    expect(screen.getByText("内容")).toBeInTheDocument();
  });

  it("Modal 渲染 dialog、遮罩点击可关闭、busy 时禁用", async () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Modal title="确认操作" onClose={onClose} overlayTestId="overlay">
        正文
      </Modal>,
    );
    expect(screen.getByRole("dialog", { name: "确认操作" })).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("overlay"));
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <Modal title="确认操作" onClose={onClose} closeDisabled overlayTestId="overlay">
        正文
      </Modal>,
    );
    onClose.mockClear();
    await userEvent.click(screen.getByTestId("overlay"));
    expect(onClose).not.toHaveBeenCalled();
  });
});
