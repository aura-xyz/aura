import { describe, expect, it } from "vitest";
import {
  clampFontSize,
  deriveAccentPalette,
  fontSizeField,
  normalizeCustomAccent,
  resolvedFontSizeVariable,
  resolveTheme,
} from "./theme";
import { meetsAA } from "./contrast";

describe("主题字号变量", () => {
  it("三角色变量名必须与 useTheme 写入 body 的名字一致", () => {
    // 旧实现把字号、动效、圆角拆成 --dsh-* / --ds-* / --dsw-* 四套前缀，
    // 现在统一到 --dsw-alias-*，写入端与消费端必须同名。
    expect(resolvedFontSizeVariable("text")).toBe("--dsw-alias-font-size-content");
    expect(resolvedFontSizeVariable("code")).toBe("--dsw-alias-font-size-code");
    expect(resolvedFontSizeVariable("terminal")).toBe("--dsw-alias-font-size-terminal");
  });

  it("字号字段映射与上下限钳制", () => {
    expect(fontSizeField("text")).toBe("fontSize");
    expect(fontSizeField("code")).toBe("codeFontSize");
    expect(fontSizeField("terminal")).toBe("terminalFontSize");
    expect(clampFontSize(999)).toBe(22);
    expect(clampFontSize(1)).toBe(12);
  });

  it("固定档直接解析，不依赖系统媒体查询", () => {
    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("dark")).toBe("dark");
  });
});

describe("自定义强调色", () => {
  it("hex 归一化为小写 #rrggbb，非法输入返回 null", () => {
    expect(normalizeCustomAccent("#339CFF")).toBe("#339cff");
    expect(normalizeCustomAccent("339cff")).toBe("#339cff");
    expect(normalizeCustomAccent("#abc")).toBe("#aabbcc");
    expect(normalizeCustomAccent("  #ABCDEF ")).toBe("#abcdef");
    expect(normalizeCustomAccent("#12345")).toBeNull();
    expect(normalizeCustomAccent("red")).toBeNull();
    expect(normalizeCustomAccent(null)).toBeNull();
    expect(normalizeCustomAccent(123)).toBeNull();
  });

  it("派生令牌保持品牌色并满足亮暗对比度", () => {
    for (const input of ["#339CFF", "#FFD400", "#E11D48", "#000000", "#FFFFFF"]) {
      const { light, dark } = deriveAccentPalette(input);
      expect(meetsAA(light.link, "#ffffff"), `${input} 亮色白底`).toBe(true);
      expect(meetsAA(light.brand, "#f1f3f6"), `${input} 亮色浅灰`).toBe(true);
      expect(meetsAA(dark.link, "#0a0a0a"), `${input} 暗色黑底`).toBe(true);
      expect(meetsAA(dark.brand, "#1c1c1e"), `${input} 暗色深灰`).toBe(true);
      expect(meetsAA("#0f172a", light.bubbleUser), `${input} 亮色气泡正文`).toBe(true);
      expect(meetsAA("#f5f5f7", dark.bubbleUser), `${input} 暗色气泡正文`).toBe(true);
      expect(light.brand).toMatch(/^#[0-9a-f]{6}$/);
      expect(dark.brand).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it("#339CFF 这种偏亮颜色在亮色下会被压暗到可读", () => {
    const { light } = deriveAccentPalette("#339cff");
    expect(light.brand).not.toBe("#339cff");
    expect(meetsAA(light.brand, "#ffffff")).toBe(true);
    const { dark } = deriveAccentPalette("#339cff");
    expect(dark.brand).toBe("#339cff");
  });
});
