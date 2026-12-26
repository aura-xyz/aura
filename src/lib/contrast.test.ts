import { describe, expect, it } from "vitest";
import { contrastRatioFixed, meetsAA } from "./contrast";
import { ACCENTS, ACCENT_IDS, deriveAccentPalette } from "./theme";

// 令牌值镜像 src/index.css。改动 index.css 时必须同步这里，
// 否则测试会变成「校验旧值」的假阴性。
const LIGHT = {
  surface: "#ffffff",
  surfaceSunken: "#f1f3f6",
  foreground: "#0f172a",
  subtle: "#475569",
  line: "#e9ecf1",
  bubble: "#ffffff",
  bubbleUser: "#dbeafe",
  danger: "#dc2626",
  link: "#2563eb",
  success: "#15803d",
  warning: "#b45309",
  brand: "#2563eb",
};

const DARK = {
  surface: "#0a0a0a",
  surfaceSunken: "#1c1c1e",
  foreground: "#f5f5f7",
  subtle: "#a1a1aa",
  line: "#2a2a2e",
  bubble: "#0a0a0a",
  bubbleUser: "#233040",
  danger: "#ff453a",
  link: "#4da3ff",
  success: "#30d158",
  warning: "#ff9f0a",
  brand: "#4da3ff",
};

// 前景色 × 实际会出现在其上的背景。
// 这一组穷尽了当前界面里的真实组合，不是随意枚举。
const PAIRS: Array<[name: string, fg: keyof typeof LIGHT, bg: keyof typeof LIGHT]> = [
  ["正文", "foreground", "surface"],
  ["正文（凹陷面）", "foreground", "surfaceSunken"],
  ["次级文字", "subtle", "surface"],
  ["次级文字（凹陷面）", "subtle", "surfaceSunken"],
  ["AI 气泡文字", "foreground", "bubble"],
  ["用户气泡文字", "foreground", "bubbleUser"],
  ["危险文字", "danger", "surface"],
  ["链接文字", "link", "surface"],
  ["成功文字", "success", "surface"],
  ["成功文字（凹陷面）", "success", "surfaceSunken"],
  ["警告文字", "warning", "surface"],
  ["警告文字（凹陷面）", "warning", "surfaceSunken"],
  ["品牌文字", "brand", "surface"],
];

describe("contrastRatio", () => {
  it("黑白为最高对比度 21", () => {
    expect(contrastRatioFixed("#000000", "#ffffff")).toBe(21);
  });

  it("同色为最低对比度 1", () => {
    expect(contrastRatioFixed("#3a3a3c", "#3a3a3c")).toBe(1);
  });

  it("顺序无关", () => {
    expect(contrastRatioFixed("#000000", "#ffffff")).toBe(
      contrastRatioFixed("#ffffff", "#000000"),
    );
  });

  it("支持三位缩写形式", () => {
    expect(contrastRatioFixed("#fff", "#000")).toBe(21);
  });

  it("拒绝非十六进制输入", () => {
    // 签名是 string，所以类型层不拦；靠 toRgb 的正则在运行时抛错。
    expect(() => contrastRatioFixed("red", "#ffffff")).toThrow();
  });
});

describe("令牌对比度（验收标准）", () => {
  for (const [themeName, theme] of [
    ["亮色", LIGHT],
    ["暗色", DARK],
  ] as const) {
    describe(themeName, () => {
      for (const [name, fg, bg] of PAIRS) {
        it(`${name}：${theme[fg]} 于 ${theme[bg]}`, () => {
          const ratio = contrastRatioFixed(theme[fg], theme[bg]);
          expect(
            meetsAA(theme[fg], theme[bg]),
            `${themeName}「${name}」对比度 ${ratio}:1，低于 AA 4.5:1`,
          ).toBe(true);
        });
      }
    });
  }
});

describe("气泡底可辨识度", () => {
  // 用户气泡与 AI 气泡底色必须能分辨——这是「对话归属一眼可辨」的量化版。
  // 阈值 1.2 是经验值：低于它肉眼难以区分深浅，高于它又不至于像两个主题。
  it("亮色下用户/AI 气泡底可区分", () => {
    expect(contrastRatioFixed(LIGHT.bubbleUser, LIGHT.bubble)).toBeGreaterThan(1.2);
  });

  it("暗色下用户/AI 气泡底可区分", () => {
    expect(contrastRatioFixed(DARK.bubbleUser, DARK.bubble)).toBeGreaterThan(1.2);
  });

});
describe("强调色五档的对比度", () => {
  /// C29 的硬约束：换强调色不能让链接或用户气泡文字掉出 AA。
  /// 表在 lib/theme.ts，CSS 里的 [data-accent] 块必须与之同步。
  it("每档的 link 在亮暗两种底色上都不低于 4.5:1", () => {
    for (const id of ACCENT_IDS) {
      const { light, dark } = ACCENTS[id];
      expect(
        meetsAA(light.link, "#ffffff"),
        `${id} 亮色链接在白底上不达标`,
      ).toBe(true);
      expect(
        meetsAA(light.link, "#f5f5f7"),
        `${id} 亮色链接在凹陷面上不达标`,
      ).toBe(true);
      expect(
        meetsAA(dark.link, "#0a0a0a"),
        `${id} 暗色链接在纯黑上不达标`,
      ).toBe(true);
      expect(
        meetsAA(dark.link, "#1c1c1e"),
        `${id} 暗色链接在凹陷面上不达标`,
      ).toBe(true);
    }
  });

  it("每档的用户气泡里，正文仍然可读", () => {
    for (const id of ACCENT_IDS) {
      const { light, dark } = ACCENTS[id];
      expect(meetsAA("#0f172a", light.bubbleUser), `${id} 亮色气泡正文`).toBe(true);
      expect(meetsAA("#f5f5f7", dark.bubbleUser), `${id} 暗色气泡正文`).toBe(true);
    }
  });
});

describe("自定义强调色的对比度", () => {
  it("任意十六进制输入派生的令牌都不破 AA", () => {
    for (const input of ["#339CFF", "#FFD400", "#00FF00", "#000000", "#FFFFFF", "#7C3AED"]) {
      const { light, dark } = deriveAccentPalette(input);
      expect(meetsAA(light.link, "#ffffff"), `${input} 亮色白底链接`).toBe(true);
      expect(meetsAA(light.link, "#f1f3f6"), `${input} 亮色浅灰链接`).toBe(true);
      expect(meetsAA(dark.link, "#0a0a0a"), `${input} 暗色黑底链接`).toBe(true);
      expect(meetsAA(dark.link, "#1c1c1e"), `${input} 暗色深灰链接`).toBe(true);
      expect(meetsAA("#0f172a", light.bubbleUser), `${input} 亮色用户气泡`).toBe(true);
      expect(meetsAA("#f5f5f7", dark.bubbleUser), `${input} 暗色用户气泡`).toBe(true);
    }
  });
});
