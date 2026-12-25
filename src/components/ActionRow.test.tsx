import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ErrorRow, formatMs } from "./ActionRow";

describe("formatMs", () => {
  it("毫秒级原样显示", () => {
    expect(formatMs(0)).toBe("0ms");
    expect(formatMs(340)).toBe("340ms");
    expect(formatMs(999)).toBe("999ms");
  });

  it("秒级保留一位小数", () => {
    expect(formatMs(1000)).toBe("1.0s");
    expect(formatMs(1200)).toBe("1.2s");
    expect(formatMs(9999)).toBe("10.0s");
  });

  it("十秒以上取整，避免无意义的小数", () => {
    expect(formatMs(10000)).toBe("10s");
    expect(formatMs(12345)).toBe("12s");
    expect(formatMs(60000)).toBe("60s");
  });

  it("负值与 0 都按 0ms 显示（时钟回拨时不该出现 -5ms）", () => {
    expect(formatMs(0)).toBe("0ms");
    expect(formatMs(-5)).toBe("0ms");
  });
});

describe("ErrorRow", () => {
  it("默认显示摘要，点击详情露出后端原始错误", () => {
    render(
      <ErrorRow
        text="模型请求被拒绝，请展开详情检查模型名或参数。"
        detail="请求失败：请求被拒绝：Support for tools is not implemented"
      />,
    );
    expect(screen.getByText(/模型请求被拒绝/)).toBeTruthy();
    expect(screen.queryByText(/Support for tools/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /展开错误详情/ }));
    expect(screen.getByText(/Support for tools/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /收起错误详情/ }));
    expect(screen.queryByText(/Support for tools/)).toBeNull();
  });

  it("没有额外详情时不出现详情按钮", () => {
    render(<ErrorRow text="请求失败，请重试。" />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
