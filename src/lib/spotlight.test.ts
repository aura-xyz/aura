import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import {
  SPOTLIGHT_CARD_WIDTH,
  SPOTLIGHT_COMPLETED_KEY,
  SPOTLIGHT_MARGIN,
  SPOTLIGHT_STEPS,
  availableSteps,
  clearSpotlightMirrorForTests,
  fetchSpotlightCompleted,
  localSpotlightCompleted,
  markSpotlightCompleted,
  placeCard,
  placementOrder,
  visibleRect,
  type Box,
} from "./spotlight";

const mockInvoke = vi.mocked(invoke);

beforeEach(() => {
  localStorage.clear();
  mockInvoke.mockReset();
  document.body.innerHTML = "";
});

function fakeEl(rect: Partial<Box> & { left: number; top: number; width: number; height: number }): Element {
  const el = document.createElement("div");
  el.getBoundingClientRect = () =>
    ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }) as DOMRect;
  return el;
}

describe("引导完成状态（后端 settings + 本地镜像）", () => {
  it("后端已完成 → true 并同步镜像", async () => {
    mockInvoke.mockResolvedValue(true);
    await expect(fetchSpotlightCompleted()).resolves.toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith("get_spotlight_completed");
    expect(localStorage.getItem(SPOTLIGHT_COMPLETED_KEY)).toBe("1");
  });

  it("后端不可用回落本地镜像", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("no tauri"));
    await expect(fetchSpotlightCompleted()).resolves.toBe(false);
    localStorage.setItem(SPOTLIGHT_COMPLETED_KEY, "1");
    mockInvoke.mockRejectedValueOnce(new Error("no tauri"));
    await expect(fetchSpotlightCompleted()).resolves.toBe(true);
  });

  it("mark 写镜像并落库；落库失败不抛错", async () => {
    mockInvoke.mockResolvedValue(undefined);
    await markSpotlightCompleted(true);
    expect(mockInvoke).toHaveBeenCalledWith("set_spotlight_completed", { completed: true });
    expect(localSpotlightCompleted()).toBe(true);

    mockInvoke.mockRejectedValueOnce("locked");
    await expect(markSpotlightCompleted(true)).resolves.toBeUndefined();
    clearSpotlightMirrorForTests();
    expect(localSpotlightCompleted()).toBe(false);
  });
});

describe("步骤目标可见性", () => {
  it("宽高为 0 / 完全在视口外 / 不存在都算不可见", () => {
    expect(visibleRect(null)).toBeNull();
    expect(visibleRect(fakeEl({ left: 10, top: 10, width: 0, height: 20 }))).toBeNull();
    expect(visibleRect(fakeEl({ left: 10, top: 10, width: 20, height: 0 }))).toBeNull();
    expect(visibleRect(fakeEl({ left: 2000, top: 10, width: 20, height: 20 }))).toBeNull();
    expect(visibleRect(fakeEl({ left: -50, top: 10, width: 20, height: 20 }))).toBeNull();
    expect(visibleRect(fakeEl({ left: 10, top: 10, width: 20, height: 20 }))).toEqual({
      left: 10,
      top: 10,
      width: 20,
      height: 20,
    });
  });

  it("availableSteps 只保留可见目标，隐藏/折叠的直接跳过", () => {
    const doc = document.implementation.createHTMLDocument("t");
    function add(target: string, style: Partial<Box> | null) {
      const el = document.createElement("div");
      el.setAttribute("data-spotlight", target);
      if (style) {
        el.getBoundingClientRect = () =>
          ({
            ...style,
            right: style.left + style.width,
            bottom: style.top + style.height,
          }) as DOMRect;
      }
      doc.body.appendChild(el);
    }
    add("mode-switcher", { left: 10, top: 10, width: 60, height: 24 });
    add("input-area", { left: 100, top: 500, width: 600, height: 80 });
    // 右侧工作台隐藏（display:none → 矩形为 0）
    add("right-workbench", { left: 0, top: 0, width: 0, height: 0 });
    // 命令面板缺失，sidebar-footer 存在
    add("sidebar-footer", { left: 10, top: 720, width: 200, height: 40 });

    const ids = availableSteps(doc).map((s) => s.id);
    expect(ids).toEqual(["input", "mode", "footer"]);
    // 目标顺序：主输入框 → 模式切换 → 右侧工作台 → 命令面板 → 侧栏底部
    expect(SPOTLIGHT_STEPS.map((s) => s.id)).toEqual([
      "input",
      "mode",
      "workbench",
      "palette",
      "footer",
    ]);
  });
});

describe("气泡卡片定位", () => {
  const viewport = { width: 1024, height: 768 };
  const card = { width: SPOTLIGHT_CARD_WIDTH, height: 180 };

  it("首选下置：气泡居中于目标下方并夹在视口内", () => {
    const target: Box = { left: 400, top: 100, width: 100, height: 30 };
    const pos = placeCard(target, card, viewport, "bottom");
    expect(pos.placement).toBe("bottom");
    expect(pos.top).toBe(100 + 30 + 12);
    expect(pos.left).toBe(400 + 50 - 160);

    // 目标贴左边缘：左边界夹到安全边距
    const edge = placeCard({ left: 2, top: 100, width: 40, height: 30 }, card, viewport, "bottom");
    expect(edge.left).toBe(SPOTLIGHT_MARGIN);
  });

  it("视口下缘空间不够自动翻到目标上方", () => {
    const target: Box = { left: 400, top: 700, width: 100, height: 40 };
    const pos = placeCard(target, card, viewport, "bottom");
    expect(pos.placement).toBe("top");
    expect(pos.top).toBe(700 - 180 - 12);
  });

  it("首选上置放不下翻到下方", () => {
    const target: Box = { left: 400, top: 40, width: 100, height: 30 };
    const pos = placeCard(target, card, viewport, "top");
    expect(pos.placement).toBe("bottom");
    expect(pos.top).toBe(40 + 30 + 12);
  });

  it("右侧面板首选左置；左边没空间翻到右边", () => {
    const wide: Box = { left: 700, top: 100, width: 300, height: 600 };
    const pos = placeCard(wide, card, viewport, "left");
    expect(pos.placement).toBe("left");
    expect(pos.left).toBe(700 - SPOTLIGHT_CARD_WIDTH - 12);

    const narrow: Box = { left: 20, top: 100, width: 100, height: 40 };
    const flipped = placeCard(narrow, card, viewport, "left");
    expect(flipped.placement).toBe("right");
    expect(flipped.left).toBe(20 + 100 + 12);
  });

  it("四处都放不下时选空间最大一侧并留在视口内", () => {
    // 目标几乎铺满整个视口
    const huge: Box = { left: 10, top: 10, width: 1000, height: 740 };
    const pos = placeCard(huge, card, viewport, "bottom");
    expect(pos.left).toBeGreaterThanOrEqual(SPOTLIGHT_MARGIN);
    expect(pos.top).toBeGreaterThanOrEqual(SPOTLIGHT_MARGIN);
    expect(pos.left + card.width).toBeLessThanOrEqual(viewport.width - SPOTLIGHT_MARGIN);
    expect(pos.top + card.height).toBeLessThanOrEqual(viewport.height - SPOTLIGHT_MARGIN);
  });

  it("候选顺序：首选 → 对侧 → 其余两侧", () => {
    expect(placementOrder("bottom")).toEqual(["bottom", "top", "right", "left"]);
    expect(placementOrder("top")).toEqual(["top", "bottom", "right", "left"]);
    expect(placementOrder("left")).toEqual(["left", "right", "bottom", "top"]);
    expect(placementOrder("right")).toEqual(["right", "left", "bottom", "top"]);
  });
});
