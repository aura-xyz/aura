import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./AllowlistSection", () => ({ default: () => <div>白名单占位</div> }));
vi.mock("./SystemSettingsSection", () => ({ default: () => <div>系统设置占位</div> }));
vi.mock("./TerminalShellSetting", () => ({ default: () => <div>终端占位</div> }));
vi.mock("./StartupSetting", () => ({ default: () => <div>启动占位</div> }));
vi.mock("../lib/notices", () => ({ notify: vi.fn() }));
vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    getSkillMirror: vi.fn(async () => ""),
    setSkillMirror: vi.fn(async () => {}),
  };
});

import GeneralSection from "./GeneralSection";

function props(over: Partial<React.ComponentProps<typeof GeneralSection>> = {}) {
  return {
    rules: "",
    setRules: vi.fn(),
    saved: false,
    setSaved: vi.fn(),
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("通用设置 · 首次运行向导入口", () => {
  it("传入回调时显示「首次运行向导」与「重新运行」按钮，点击回调", async () => {
    const onRerunOnboarding = vi.fn();
    render(<GeneralSection {...props({ onRerunOnboarding })} />);
    expect(screen.getByText("首次运行向导")).toBeTruthy();
    const btn = screen.getByRole("button", { name: "重新运行" });
    await userEvent.click(btn);
    expect(onRerunOnboarding).toHaveBeenCalledTimes(1);
  });

  it("未传回调时不渲染向导入口（App 没提供能力就不给空按钮）", () => {
    render(<GeneralSection {...props()} />);
    expect(screen.queryByText("首次运行向导")).toBeNull();
    expect(screen.queryByRole("button", { name: "重新运行" })).toBeNull();
  });

  it("传入回调时显示「界面引导」与「重新查看界面引导」按钮", async () => {
    const onReplaySpotlight = vi.fn();
    render(<GeneralSection {...props({ onReplaySpotlight })} />);
    expect(screen.getByText("界面引导")).toBeTruthy();
    await userEvent.click(
      screen.getByRole("button", { name: "重新查看界面引导" }),
    );
    expect(onReplaySpotlight).toHaveBeenCalledTimes(1);
    // 互不依赖：没传向导回调时仍可单独显示引导入口
    expect(screen.queryByText("首次运行向导")).toBeNull();
  });

  it("未传界面引导回调时不渲染入口", () => {
    render(<GeneralSection {...props()} />);
    expect(screen.queryByText("界面引导")).toBeNull();
    expect(screen.queryByRole("button", { name: "重新查看界面引导" })).toBeNull();
  });
});
