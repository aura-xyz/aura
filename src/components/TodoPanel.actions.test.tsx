import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import TodoPanel from "./TodoPanel";

describe("TodoPanel 工作台操作", () => {
  it("支持上移、下移与重新执行回调", async () => {
    const onMove = vi.fn();
    const onRestart = vi.fn();
    render(
      <TodoPanel
        todos={[
          { id: "1", title: "第一步", status: "pending" },
          { id: "2", title: "第二步", status: "pending" },
          { id: "3", title: "第三步", status: "done" },
        ]}
        onMoveStep={onMove}
        onRestartStep={onRestart}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "下移步骤：第一步" }));
    expect(onMove).toHaveBeenCalledWith("1", "down");
    await userEvent.click(screen.getByRole("button", { name: "重新执行：第三步" }));
    expect(onRestart).toHaveBeenCalledWith("3");
  });
});
