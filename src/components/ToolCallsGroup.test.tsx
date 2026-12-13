import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { Block } from "../store";
import { ToolCallsGroup } from "./ToolCallsGroup";

const calls: Block[] = [
  { kind: "action", text: "Exec 'npm install'", ok: true, durationMs: 1200 },
  { kind: "action", text: "Read package.json", ok: true, durationMs: 30 },
  { kind: "action", text: "Exec 'rm -rf /bad'", ok: false, detail: "被拦截" },
];

describe("工具调用折叠组", () => {
  it("默认折叠时只显示摘要，不渲染逐条调用与详情", () => {
    const { container } = render(
      <ToolCallsGroup blocks={calls} autoCollapse />,
    );
    expect(screen.getByText("3 项工具调用")).toBeInTheDocument();
    expect(screen.getByText("1 项失败")).toBeInTheDocument();
    expect(container.textContent).not.toContain("Exec 'npm install'");
    expect(screen.queryByText("被拦截")).toBeNull();
  });

  it("点击展开可查看每条调用，再点收起", async () => {
    render(<ToolCallsGroup blocks={calls} autoCollapse />);
    await userEvent.click(screen.getByRole("button", { name: "展开工具调用" }));
    expect(screen.getByText("Exec 'npm install'")).toBeInTheDocument();
    expect(screen.getByText("被拦截")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "折叠工具调用" }));
    expect(screen.queryByText("Exec 'npm install'")).toBeNull();
  });

  it("无正文时默认展开，实时看到工具进度", () => {
    const { container } = render(
      <ToolCallsGroup blocks={calls} autoCollapse={false} />,
    );
    expect(container.querySelector("[data-expanded='true']")).not.toBeNull();
    expect(screen.getByText("Exec 'npm install'")).toBeInTheDocument();
  });

  it("用户手动展开后，正文到达也不重新折叠", async () => {
    const { container, rerender } = render(
      <ToolCallsGroup blocks={calls} autoCollapse={false} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "折叠工具调用" }));
    expect(container.querySelector("[data-expanded='false']")).not.toBeNull();

    // 模拟正文开始到达：autoCollapse 翻转，但用户已手动折叠，应保持折叠
    rerender(<ToolCallsGroup blocks={calls} autoCollapse />);
    expect(container.querySelector("[data-expanded='false']")).not.toBeNull();
  });

  it("用户手动折叠后，无正文阶段也不自动展开", async () => {
    const { container, rerender } = render(
      <ToolCallsGroup blocks={calls} autoCollapse={false} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "折叠工具调用" }));
    expect(container.querySelector("[data-expanded='false']")).not.toBeNull();

    // autoCollapse=false 重新渲染时，不应把用户折叠态改回展开
    rerender(<ToolCallsGroup blocks={calls} autoCollapse={false} />);
    expect(container.querySelector("[data-expanded='false']")).not.toBeNull();
  });

  it("流式期间未手动干预时，正文到达会自动折叠", async () => {
    const { container, rerender } = render(
      <ToolCallsGroup blocks={calls} autoCollapse={false} />,
    );
    expect(container.querySelector("[data-expanded='true']")).not.toBeNull();
    rerender(<ToolCallsGroup blocks={calls} autoCollapse />);
    expect(container.querySelector("[data-expanded='false']")).not.toBeNull();
  });
});
