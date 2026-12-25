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
  it("默认折叠时只显示紧凑摘要（无边框文本流），不渲染逐条调用与详情", () => {
    const { container } = render(
      <ToolCallsGroup blocks={calls} autoCollapse />,
    );
    expect(screen.getByText("3 项工具调用")).toBeInTheDocument();
    expect(screen.getByText("1 项失败")).toBeInTheDocument();
    // 总耗时：1200 + 30 = 1230ms → 1.2s
    expect(screen.getByText("1.2s")).toBeInTheDocument();
    expect(container.textContent).not.toContain("npm install");
    expect(screen.queryByText("被拦截")).toBeNull();
    // 无卡片/边框/背景块；整行是按钮
    const card = container.querySelector("[data-testid='tool-calls-group']")!;
    expect(card.className).not.toMatch(/border|rounded|shadow|bg-/);
    expect(screen.getByRole("button", { name: "展开工具调用" }).className).not.toMatch(
      /border|rounded|bg-/,
    );
    // 取消右侧「展开/收起」文字按钮
    expect(screen.queryByText("展开")).toBeNull();
    expect(screen.queryByText("收起")).toBeNull();
  });

  it("点击展开可查看每条调用与耗时，再点收起", async () => {
    render(<ToolCallsGroup blocks={calls} autoCollapse />);
    await userEvent.click(screen.getByRole("button", { name: "展开工具调用" }));
    expect(screen.getAllByText("执行命令").length).toBe(2);
    expect(screen.getByText("npm install")).toBeInTheDocument();
    expect(screen.getByText("查看文件")).toBeInTheDocument();
    expect(screen.getByText("package.json")).toBeInTheDocument();
    expect(screen.getByText("被拦截")).toBeInTheDocument();
    // 每项右侧固定耗时
    expect(screen.getByText("30ms")).toBeInTheDocument();
    expect(screen.getAllByText("1.2s").length).toBeGreaterThanOrEqual(1);
    await userEvent.click(screen.getByRole("button", { name: "折叠工具调用" }));
    expect(screen.queryByText("npm install")).toBeNull();
  });

  it("单项调用摘要显示动作流与耗时", () => {
    const { container } = render(
      <ToolCallsGroup
        blocks={[
          { kind: "action", text: "Read dp_demo.html", ok: true, durationMs: 2 },
        ]}
        autoCollapse
      />,
    );
    expect(container.textContent).toContain("查看文件：dp_demo.html");
    expect(container.textContent).toContain("2ms");
    expect(screen.queryByText("全部成功")).toBeNull();
  });

  it("全部成功时摘要显示「全部成功」，不整行染绿", () => {
    const { container } = render(
      <ToolCallsGroup
        blocks={[
          { kind: "action", text: "Read a.ts", ok: true, durationMs: 2 },
          { kind: "action", text: "Write b.ts", ok: true, durationMs: 0 },
        ]}
        autoCollapse
      />,
    );
    expect(screen.getByText("全部成功")).toBeInTheDocument();
    expect(screen.getByText("2ms")).toBeInTheDocument();
    expect(container.innerHTML).not.toContain("text-success");
  });

  it("超过 6 项时内部折叠，可点「查看全部」展开", async () => {
    const many: Block[] = Array.from({ length: 8 }, (_, i) => ({
      kind: "action",
      text: `Read file${i}.ts`,
      ok: true,
      durationMs: i,
    }));
    render(<ToolCallsGroup blocks={many} autoCollapse={false} />);
    expect(screen.getByText("查看全部（共 8 项）")).toBeInTheDocument();
    expect(screen.queryByText("file7.ts")).toBeNull();
    await userEvent.click(screen.getByText("查看全部（共 8 项）"));
    expect(screen.getByText("file7.ts")).toBeInTheDocument();
    expect(screen.getByText("收起")).toBeInTheDocument();
  });

  it("无正文时默认展开，实时看到工具进度", () => {
    const { container } = render(
      <ToolCallsGroup blocks={calls} autoCollapse={false} />,
    );
    expect(container.querySelector("[data-expanded='true']")).not.toBeNull();
    expect(screen.getByText("npm install")).toBeInTheDocument();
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
