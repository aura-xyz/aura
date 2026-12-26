import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useTheme } from "./useTheme";
import { deriveAccentPalette, loadTheme } from "../lib/theme";

beforeEach(() => {
  localStorage.clear();
  document.documentElement.className = "";
  document.documentElement.removeAttribute("data-accent");
  document.documentElement.removeAttribute("style");
});

describe("useTheme 自定义强调色", () => {
  it("自定义颜色写入行内 CSS 变量并持久化；切回预设时清理覆盖", () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setCustomAccent("#339CFF"));
    expect(result.current.customAccent).toBe("#339cff");
    expect(loadTheme().customAccent).toBe("#339cff");
    expect(document.documentElement.dataset.accent).toBe("custom");
    const expected = deriveAccentPalette("#339cff").light;
    expect(document.documentElement.style.getPropertyValue("--brand")).toBe(
      expected.brand,
    );
    expect(document.documentElement.style.getPropertyValue("--link")).toBe(
      expected.link,
    );
    expect(document.documentElement.style.getPropertyValue("--bubble-user")).toBe(
      expected.bubbleUser,
    );

    act(() => result.current.setAccent("purple"));
    expect(result.current.customAccent).toBeNull();
    expect(document.documentElement.dataset.accent).toBe("purple");
    expect(document.documentElement.style.getPropertyValue("--brand")).toBe("");
    expect(loadTheme().customAccent).toBeNull();
  });

  it("非法颜色不会写入设置", () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setCustomAccent("not-a-color"));
    expect(result.current.customAccent).toBeNull();
    expect(loadTheme().customAccent).toBeNull();
  });

  it("亮暗主题切换时重新派生对应色阶", () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setCustomAccent("#339cff"));
    act(() => result.current.setTheme("dark"));
    const dark = deriveAccentPalette("#339cff").dark;
    expect(document.documentElement.style.getPropertyValue("--brand")).toBe(
      dark.brand,
    );
    act(() => result.current.setTheme("light"));
    const light = deriveAccentPalette("#339cff").light;
    expect(document.documentElement.style.getPropertyValue("--brand")).toBe(
      light.brand,
    );
  });
});
