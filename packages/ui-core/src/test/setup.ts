import "@testing-library/jest-dom/vitest";
import { vi } from "vitest";

// Tauri 的 invoke/listen 在 jsdom 里不存在。共享包不直接 invoke，但
// TitleBar 读 @tauri-apps/api 的窗口/版本；这里给最小桩，具体行为由
// 各测试文件自己 vi.mock 覆写。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

// jsdom 没有 ResizeObserver；ScrollToBottom 之类依赖布局观察的组件会直接抛错。
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
