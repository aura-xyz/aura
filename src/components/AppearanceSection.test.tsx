import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import AppearanceSection from "./AppearanceSection";

type ThemeApi = ReturnType<typeof import("../hooks/useTheme").useTheme>;

function api(overrides: Partial<ThemeApi> = {}): ThemeApi {
  return {
    theme: "light",
    accent: "blue",
    customAccent: null,
    resolved: "light",
    setTheme: vi.fn(),
    setAccent: vi.fn(),
    setCustomAccent: vi.fn(),
    fontSize: 16,
    codeFontSize: 13,
    terminalFontSize: 13,
    setFontSize: vi.fn(),
    setCodeFontSize: vi.fn(),
    setTerminalFontSize: vi.fn(),
    resetFontSizes: vi.fn(),
    ...overrides,
  };
}

describe("外观设置", () => {
  it("主题三档都能选，跟随系统不是摆设", () => {
    const t = api();
    render(<AppearanceSection theme={t} />);
    fireEvent.click(screen.getByRole("button", { name: "跟随系统" }));
    expect(t.setTheme).toHaveBeenCalledWith("system");
    fireEvent.click(screen.getByRole("button", { name: "暗色" }));
    expect(t.setTheme).toHaveBeenCalledWith("dark");
    expect(screen.getByRole("button", { name: "亮色" })).toBeTruthy();
  });

  it("三角色字号各调到自己的 setter，互不串线", () => {
    const t = api();
    render(<AppearanceSection theme={t} />);
    fireEvent.change(screen.getByLabelText("正文字号"), { target: { value: "18" } });
    fireEvent.change(screen.getByLabelText("代码字号"), { target: { value: "14" } });
    fireEvent.change(screen.getByLabelText("终端字号"), { target: { value: "16" } });
    expect(t.setFontSize).toHaveBeenCalledWith(18);
    expect(t.setCodeFontSize).toHaveBeenCalledWith(14);
    expect(t.setTerminalFontSize).toHaveBeenCalledWith(16);
    expect(t.setFontSize).toHaveBeenCalledTimes(1);
  });

  it("恢复默认字号按钮走统一的 reset 入口", () => {
    const t = api();
    render(<AppearanceSection theme={t} />);
    fireEvent.click(screen.getByRole("button", { name: "恢复默认字号" }));
    expect(t.resetFontSizes).toHaveBeenCalledTimes(1);
  });

  it("当前档位用 aria-pressed 标出来", () => {
    const t = api({ theme: "system" });
    render(<AppearanceSection theme={t} />);
    expect(
      screen.getByRole("button", { name: "跟随系统" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("输入框 Markdown 实时渲染开关可关闭并持久化", () => {
    const t = api();
    render(<AppearanceSection theme={t} />);
    const toggle = screen.getByRole("switch", {
      name: "输入框 Markdown 实时渲染",
    });
    const before = toggle.getAttribute("aria-checked");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).not.toBe(before);
    // 再点回来，避免测试之间把默认开启的状态改脏
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe(before);
  });

  /// A8：三档主题各带一枚 12px 预览方块，跟随系统用斜分。
  it("主题选项内带预览方块，跟随系统为斜分", () => {
    const t = api();
    const { container } = render(<AppearanceSection theme={t} />);
    for (const name of ["亮色", "暗色", "跟随系统"]) {
      const btn = screen.getByRole("button", { name });
      expect(btn.querySelector("span[aria-hidden]")).not.toBeNull();
    }
    const system = screen.getByRole("button", { name: "跟随系统" });
    const swatch = system.querySelector("span[aria-hidden]") as HTMLElement;
    // 斜分用 CSS 类里的 135deg 渐变实现（jsdom 不支持渐变，只断言类名）
    expect(swatch.className).toContain("aura-theme-swatch-system");
    // 亮/暗两档是竖分：方块内再套两个半边
    const lightBtn = screen.getByRole("button", { name: "亮色" });
    expect(lightBtn.querySelectorAll("span[aria-hidden] span").length).toBe(2);
    expect(container).toBeTruthy();
  });

  /// C29：五档强调色，点一下写进主题设置
  it("强调色五选一，选中态可辨", () => {
    const t = api();
    render(<AppearanceSection theme={t} />);
    const group = screen.getByRole("group", { name: "强调色" });
    expect(group.querySelectorAll("button")).toHaveLength(5);
    // 默认蓝色已选中
    expect(screen.getByRole("button", { name: "蓝" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "紫" }));
    expect(t.setAccent).toHaveBeenCalledWith("purple");
  });

  it("支持 hex 自定义强调色并在合法时应用", () => {
    const t = api();
    render(<AppearanceSection theme={t} />);
    const hex = screen.getByLabelText("自定义强调色 Hex");
    fireEvent.change(hex, { target: { value: "#339CFF" } });
    expect(t.setCustomAccent).toHaveBeenCalledWith("#339cff");
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.change(hex, { target: { value: "not-a-color" } });
    expect(screen.getByRole("alert")).toHaveTextContent("有效的十六进制颜色");
    expect(t.setCustomAccent).toHaveBeenCalledTimes(1);
  });

  it("调色盘选择颜色时应用 #rrggbb", () => {
    const t = api();
    render(<AppearanceSection theme={t} />);
    fireEvent.change(screen.getByLabelText("调色盘"), {
      target: { value: "#112233" },
    });
    expect(t.setCustomAccent).toHaveBeenCalledWith("#112233");
  });

  it("调色盘预览色块完整填满圆角边框容器（无内边距留白）", () => {
    const t = api({ customAccent: "#339cff" });
    render(<AppearanceSection theme={t} />);
    const input = screen.getByLabelText("调色盘");
    const preview = screen.getByTestId("custom-accent-preview");
    const box = input.parentElement as HTMLElement;
    expect(box.tagName).toBe("LABEL");
    expect(box.className).toContain("h-6");
    expect(box.className).toContain("w-9");
    expect(box.className).toContain("overflow-hidden");
    expect(box.className).toContain("rounded-md");
    expect(box.className).toContain("border-default");
    expect(box.className).not.toContain("p-0.5");
    expect(box.className).toContain("focus-within:ring-2");
    expect(preview.className).toContain("h-full");
    expect(preview.className).toContain("w-full");
    expect(preview.style.backgroundColor).toBe("rgb(51, 156, 255)");
    expect(input.className).toContain("absolute");
    expect(input.className).toContain("inset-0");
    expect(input.className).toContain("h-full");
    expect(input.className).toContain("w-full");
    expect(input.className).toContain("opacity-0");
  });

  it("自定义颜色生效时预设不再显示为选中，并展示当前色值", () => {
    const t = api({ customAccent: "#339cff" });
    render(<AppearanceSection theme={t} />);
    expect(screen.getByRole("button", { name: "蓝" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByText("已应用自定义颜色")).toBeInTheDocument();
    expect(screen.getByLabelText("自定义强调色 Hex")).toHaveValue("#339cff");
  });
});
