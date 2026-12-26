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
    expect(screen.getByText("应用模式切换")).toBeTruthy();
    expect(screen.getByText("1 / 3")).toBeTruthy();
    expect(screen.queryByText(/右侧工作台/)).toBeNull();
    expect(screen.queryByText(/命令面板/)).toBeNull();

    // 高亮框外扩 6px 罩住目标；卡片在目标下方 12px 且夹在视口安全边距内
    const highlight = screen.getByTestId("spotlight-highlight");
    expect(highlight.style.left).toBe("14px");
    expect(highlight.style.top).toBe("14px");
    expect(highlight.style.width).toBe("132px");
    expect(highlight.style.height).toBe("36px");
    expect(highlight.className).toContain("pointer-events-none");
    expect(highlight.style.boxShadow).toContain("9999px");

    const card = screen.getByTestId("spotlight-card");
    expect(card.style.top).toBe("56px"); // 20 + 24 + 12
    expect(card.style.left).toBe("8px"); // 居中算 -80 → 夹到 8
    expect(card.className).toContain("w-80");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("下一步 / 上一步切换步骤，末步变为完成并写完成标记", async () => {
    mountDefaultTargets();
    const onClose = vi.fn();
    render(<Spotlight onClose={onClose} />);

    await userEvent.click(screen.getByRole("button", { name: /下一步/ }));
    expect(screen.getByText("复合输入区")).toBeTruthy();
    expect(screen.getByText("2 / 3")).toBeTruthy();
    // 输入区首选上置且上方空间足够：600 - 180 - 12 = 408
    expect(screen.getByTestId("spotlight-card").style.top).toBe("408px");

    await userEvent.click(screen.getByRole("button", { name: /上一步/ }));
    expect(screen.getByText("应用模式切换")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /上一步/ })).toBeNull();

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
});
