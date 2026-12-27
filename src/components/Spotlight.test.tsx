import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/spotlight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/spotlight")>();
  return {
    ...actual,
    markSpotlightCompleted: vi.fn(async () => {}),
  };
});

import { markSpotlightCompleted, type Box } from "../lib/spotlight";
import { closeTopOverlay } from "../lib/overlayStack";
import Spotlight from "./Spotlight";

const mockMark = vi.mocked(markSpotlightCompleted);

interface Target {
  el: HTMLElement;
  rect: Box;
}

let targets: Target[] = [];

function addTarget(name: string, rect: Box): Target {
  const el = document.createElement("div");
  el.setAttribute("data-spotlight", name);
  const local = { ...rect };
  el.getBoundingClientRect = () =>
    ({
      left: local.left,
      top: local.top,
      width: local.width,
      height: local.height,
      right: local.left + local.width,
      bottom: local.top + local.height,
      x: local.left,
      y: local.top,
      toJSON: () => ({}),
    }) as DOMRect;
  document.body.appendChild(el);
  const t = { el, rect: local };
  targets.push(t);
  return t;
}

/** 默认场景：只有模式切换 / 输入区 / 侧栏底部三个可见目标。 */
function mountDefaultTargets() {
  addTarget("mode-switcher", { left: 20, top: 20, width: 120, height: 24 });
  addTarget("input-area", { left: 200, top: 600, width: 600, height: 80 });
  addTarget("sidebar-footer", { left: 16, top: 720, width: 200, height: 40 });
}

beforeEach(() => {
  vi.clearAllMocks();
  targets = [];
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
});

afterEach(() => {
  targets.forEach((t) => t.el.remove());
  targets = [];
});

describe("Spotlight 引导", () => {
  it("只渲染可见目标对应的步骤，缺失（未打开工作台/命令面板）自动跳过", async () => {
    mountDefaultTargets();
    const onClose = vi.fn();
    render(<Spotlight onClose={onClose} />);

    const dialog = screen.getByRole("dialog", { name: "界面引导" });
    expect(dialog).toBeTruthy();
    // 主输入框优先于模式切换
    expect(screen.getByText("复合输入区")).toBeTruthy();
    expect(screen.getByText("1 / 3")).toBeTruthy();
    expect(screen.queryByText(/右侧工作台/)).toBeNull();
    expect(screen.queryByText(/命令面板/)).toBeNull();

    // 高亮框外扩 6px 罩住目标，且不做位移动画（避免滚动时高亮滞后偏移）
    const highlight = screen.getByTestId("spotlight-highlight");
    expect(highlight.style.left).toBe("194px");
    expect(highlight.style.top).toBe("594px");
    expect(highlight.style.width).toBe("612px");
    expect(highlight.style.height).toBe("92px");
    expect(highlight.className).toContain("pointer-events-none");
    expect(highlight.className).not.toContain("transition");
    expect(highlight.style.boxShadow).toContain("9999px");

    // 首选上置：600 - 180 - 12 = 408；水平居中 200 + 300 - 160 = 340
    const card = screen.getByTestId("spotlight-card");
    expect(card.style.top).toBe("408px");
    expect(card.style.left).toBe("340px");
    expect(card.className).toContain("w-80");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("下一步 / 上一步切换步骤，末步变为完成并写完成标记", async () => {
    mountDefaultTargets();
    const onClose = vi.fn();
    render(<Spotlight onClose={onClose} />);

    expect(screen.getByText("复合输入区")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /上一步/ })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /下一步/ }));
    expect(screen.getByText("应用模式切换")).toBeTruthy();
    expect(screen.getByText("2 / 3")).toBeTruthy();
    // 模式切换首选下置：20 + 24 + 12
    expect(screen.getByTestId("spotlight-card").style.top).toBe("56px");

    await userEvent.click(screen.getByRole("button", { name: /上一步/ }));
    expect(screen.getByText("复合输入区")).toBeTruthy();
    // 输入区首选上置且上方空间足够：600 - 180 - 12 = 408
    expect(screen.getByTestId("spotlight-card").style.top).toBe("408px");

    await userEvent.click(screen.getByRole("button", { name: /下一步/ }));
    await userEvent.click(screen.getByRole("button", { name: /下一步/ }));
    expect(screen.getByText("设置与用户区")).toBeTruthy();
    expect(screen.getByText("3 / 3")).toBeTruthy();
    // 底部目标首选上置：720 - 180 - 12 = 528，且不显示下一步
    expect(screen.getByTestId("spotlight-card").style.top).toBe("528px");
    expect(screen.queryByRole("button", { name: /下一步/ })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(mockMark).toHaveBeenCalledWith(true);
    expect(onClose).toHaveBeenCalled();
  });

  it("跳过、关闭按钮、Esc 都写完成标记并关闭", async () => {
    mountDefaultTargets();
    const onClose1 = vi.fn();
    const { unmount } = render(<Spotlight onClose={onClose1} />);
    await userEvent.click(screen.getByRole("button", { name: "跳过" }));
    expect(mockMark).toHaveBeenCalledWith(true);
    expect(onClose1).toHaveBeenCalled();
    unmount();

    mockMark.mockClear();
    const onClose2 = vi.fn();
    const r2 = render(<Spotlight onClose={onClose2} />);
    await userEvent.click(screen.getByRole("button", { name: "关闭引导" }));
    expect(mockMark).toHaveBeenCalledWith(true);
    expect(onClose2).toHaveBeenCalled();
    r2.unmount();

    mockMark.mockClear();
    const onClose3 = vi.fn();
    render(<Spotlight onClose={onClose3} />);
    // Esc 由全局浮层栈分发：只关最上层
    act(() => {
      expect(closeTopOverlay()).toBe(true);
    });
    expect(mockMark).toHaveBeenCalledWith(true);
    expect(onClose3).toHaveBeenCalled();
  });

  it("点击遮罩空白处跳过；点卡片内部不关闭", async () => {
    mountDefaultTargets();
    const onClose = vi.fn();
    render(<Spotlight onClose={onClose} />);
    await userEvent.click(screen.getByRole("dialog", { name: "界面引导" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("spotlight-overlay"));
    expect(mockMark).toHaveBeenCalledWith(true);
    expect(onClose).toHaveBeenCalled();
  });

  it("resize 重算位置：目标移到下缘放不下时自动翻到上方", () => {
    const mode = addTarget("mode-switcher", { left: 20, top: 20, width: 120, height: 24 });
    render(<Spotlight onClose={vi.fn()} />);
    expect(screen.getByTestId("spotlight-card").style.top).toBe("56px");

    // 目标移动到视口底部附近（下方只余 44px，放不下 180px 卡片）
    mode.rect.top = 700;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    const card = screen.getByTestId("spotlight-card");
    expect(card.style.top).toBe("508px"); // 700 - 180 - 12
    expect(screen.getByTestId("spotlight-highlight").style.top).toBe("694px");
  });

  it("当前目标消失（折叠/隐藏）时自动跳到下个可用步骤，全没了直接结束", () => {
    const mode = addTarget("mode-switcher", { left: 20, top: 20, width: 120, height: 24 });
    const input = addTarget("input-area", { left: 200, top: 600, width: 600, height: 80 });
    const onClose = vi.fn();
    render(<Spotlight onClose={onClose} />);
    expect(screen.getByText("1 / 2")).toBeTruthy();

    mode.el.remove();
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.getByText("复合输入区")).toBeTruthy();
    expect(screen.getByText("1 / 1")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    input.el.remove();
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(mockMark).toHaveBeenCalledWith(true);
    expect(onClose).toHaveBeenCalled();
  });

  it("一个可见目标都没有时不渲染、不阻塞并直接结束", () => {
    const onClose = vi.fn();
    render(<Spotlight onClose={onClose} />);
    expect(screen.queryByRole("dialog", { name: "界面引导" })).toBeNull();
    expect(mockMark).toHaveBeenCalledWith(true);
    expect(onClose).toHaveBeenCalled();
  });

  it("滚动或目标移动后按实时矩形重算高亮，无过渡延迟", () => {
    const input = addTarget("input-area", { left: 200, top: 600, width: 600, height: 80 });
    render(<Spotlight onClose={vi.fn()} />);
    expect(screen.getByTestId("spotlight-highlight").style.left).toBe("194px");

    input.rect.left = 100;
    input.rect.top = 500;
    input.rect.height = 120;
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    const highlight = screen.getByTestId("spotlight-highlight");
    expect(highlight.style.left).toBe("94px");
    expect(highlight.style.top).toBe("494px");
    expect(highlight.style.height).toBe("132px");
    expect(highlight.className).not.toContain("transition");
  });

  it("当前目标仍在时不因前面的步骤消失而跳步", async () => {
    const input = addTarget("input-area", { left: 200, top: 600, width: 600, height: 80 });
    addTarget("mode-switcher", { left: 20, top: 20, width: 120, height: 24 });
    const footer = addTarget("sidebar-footer", { left: 16, top: 720, width: 200, height: 40 });
    render(<Spotlight onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: /下一步/ }));
    expect(screen.getByText("应用模式切换")).toBeTruthy();
    expect(screen.getByText("2 / 3")).toBeTruthy();

    input.el.remove();
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    // 当前「应用模式切换」仍在：继续展示它，序号变为 1 / 2，不跳到后面的步骤
    expect(screen.getByText("应用模式切换")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    footer.el.remove();
  });

  it("目标部分超出视口时高亮框夹在视口内，不溢出屏幕", () => {
    addTarget("mode-switcher", { left: -20, top: 700, width: 200, height: 100 });
    render(<Spotlight onClose={vi.fn()} />);
    const highlight = screen.getByTestId("spotlight-highlight");
    expect(highlight.style.left).toBe("0px");
    expect(highlight.style.top).toBe("694px");
    expect(highlight.style.width).toBe("186px");
    expect(highlight.style.height).toBe("74px");
  });
});
