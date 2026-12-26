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
});
