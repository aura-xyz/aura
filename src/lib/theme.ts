/**
 * 主题状态（v0.8.0）。
 *
 * 支持 light / dark / system 三档，以及内容、代码、终端三角色的字体大小。
 * 语义色令牌统一用 --dsw-alias-* 前缀，与 dsh 的 ui-theme 包对齐，
 * 后续组件统一引用，避免颜色分散在各个组件里。
 */

import { contrastRatio } from "./contrast";

export type ThemePreference = "light" | "dark" | "system";

export type FontRole = "text" | "code" | "terminal";

/** 强调色五档。`blue` 是默认值，与 v0.6.3 起的品牌色一致。 */
export type AccentId = "blue" | "purple" | "green" | "orange" | "pink";

export interface AccentPalette {
  /** 品牌锚点：发送按钮、进行中指示、选中竖线 */
  brand: string;
  /** 悬停/按下态（自定义强调色时按主题派生） */
  brandStrong?: string;
  link: string;
  /** 用户气泡底色（2 成 tint，v0.6.3 定的对比度下限） */
  bubbleUser: string;
}

type Rgb = [number, number, number];

function hexToRgb(hex: string): Rgb {
  const h = hex.replace(/^#/, "");
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function rgbToHex(rgb: Rgb): string {
  return `#${rgb
    .map((v) =>
      Math.max(0, Math.min(255, Math.round(v)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function scaleRgb(a: Rgb, factor: number): Rgb {
  return [a[0] * factor, a[1] * factor, a[2] * factor];
}

/** 把任意输入收敛成小写 `#rrggbb`；不合法返回 null。 */
export function normalizeCustomAccent(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let h = value.trim().replace(/^#/, "");
  if (h.length === 3) {
    h = h
      .split("")
      .map((c) => c + c)
      .join("");
  }
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return null;
  return `#${h.toLowerCase()}`;
}

/**
 * 自定义强调色派生：以用户选的颜色为色相来源，派生亮/暗两套可用令牌。
 *
 * - `brand` / `brandStrong` / `link` 收敛到对表面底色 ≥ AA（4.5:1）的色阶，
 *   避免 #339CFF 这类偏亮颜色直接当文字/按钮底色时对比度不足；
 * - `bubbleUser` 用原色向表面混合出浅 tint（亮色）/ 深 tint（暗色），
 *   正文在气泡上仍保持高对比度。
 */
export function deriveAccentPalette(hex: string): {
  light: AccentPalette;
  dark: AccentPalette;
} {
  const normalized = normalizeCustomAccent(hex) ?? "#2563eb";
  const base = hexToRgb(normalized);
  const white: Rgb = [255, 255, 255];
  const nearBlack: Rgb = [10, 10, 10];
  const threshold = 4.6;

  const passesOn = (rgb: Rgb, backgrounds: string[]): boolean => {
    const candidate = rgbToHex(rgb);
    return backgrounds.every((bg) => contrastRatio(candidate, bg) >= threshold);
  };

  // 亮色：太亮就向黑色压暗（保留色相）；底色取白与浅灰两档
  const lightSurfaces = ["#ffffff", "#f1f3f6"];
  let lightRgb = base;
  if (!passesOn(base, lightSurfaces)) {
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (passesOn(scaleRgb(base, mid), lightSurfaces)) lo = mid;
      else hi = mid;
    }
    lightRgb = scaleRgb(base, lo);
  }
  const lightBrand = rgbToHex(lightRgb);
  const lightStrong = rgbToHex(scaleRgb(hexToRgb(lightBrand), 0.85));
  const lightBubble = rgbToHex(mixRgb(white, base, 0.16));

  // 暗色：太暗就向白色提亮；底色取纯黑与暗灰两档
  const darkSurfaces = ["#0a0a0a", "#1c1c1e"];
  let darkRgb = base;
  if (!passesOn(base, darkSurfaces)) {
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (passesOn(mixRgb(base, white, mid), darkSurfaces)) hi = mid;
      else lo = mid;
    }
    darkRgb = mixRgb(base, white, hi);
  }
  const darkBrand = rgbToHex(darkRgb);
  const darkStrong = rgbToHex(mixRgb(hexToRgb(darkBrand), white, 0.15));
  const darkBubble = rgbToHex(mixRgb(nearBlack, base, 0.22));

  return {
    light: {
      brand: lightBrand,
      brandStrong: lightStrong,
      link: lightBrand,
      bubbleUser: lightBubble,
    },
    dark: {
      brand: darkBrand,
      brandStrong: darkStrong,
      link: darkBrand,
      bubbleUser: darkBubble,
    },
  };
}

/**
 * 强调色表：index.css 里的 `[data-accent]` 覆盖块必须与此同步
 * （contrast.test 会把这张表逐档过一遍 AA，CSS 则是实际渲染值）。
 */
export const ACCENTS: Record<
  AccentId,
  { label: string; light: AccentPalette; dark: AccentPalette }
> = {
  blue: {
    label: "蓝",
    // v0.9.0 默认品牌主色（Design System §3.3），保持 AA 对比度
    light: { brand: "#2563eb", link: "#2563eb", bubbleUser: "#dbeafe" },
    dark: { brand: "#4da3ff", link: "#4da3ff", bubbleUser: "#233040" },
  },
  purple: {
    label: "紫",
    light: { brand: "#6b3fd4", link: "#6b3fd4", bubbleUser: "#e2dbf7" },
    dark: { brand: "#b39cff", link: "#b39cff", bubbleUser: "#2a2338" },
  },
  green: {
    label: "绿",
    light: { brand: "#1f7a45", link: "#1f7a45", bubbleUser: "#d6ebdf" },
    dark: { brand: "#4ade80", link: "#4ade80", bubbleUser: "#1f2a24" },
  },
  orange: {
    label: "橙",
    light: { brand: "#b25000", link: "#b25000", bubbleUser: "#fae0c9" },
    dark: { brand: "#ffb066", link: "#ffb066", bubbleUser: "#33261a" },
  },
  pink: {
    label: "粉",
    light: { brand: "#b8005e", link: "#b8005e", bubbleUser: "#fbd9e8" },
    dark: { brand: "#ff8fc0", link: "#ff8fc0", bubbleUser: "#331f28" },
  },
};

/**
 * 终端 ANSI 十六色（v0.9.0 从 TerminalPanel 收进主题表）。
 *
 * 不随 CSS 令牌走：xterm 需要精确的 16 色映射，显式给出两套手挑配色，
 * 避免内置亮黄/亮白在浅底上不可见；组件不再内嵌 hex。
 */
export const TERMINAL_PALETTES = {
  dark: {
    black: "#98989d",
    red: "#ff453a",
    green: "#30d158",
    yellow: "#ffd60a",
    blue: "#4da3ff",
    magenta: "#bf5af2",
    cyan: "#64d2ff",
    white: "#f5f5f7",
    brightBlack: "#c7c7cc",
    brightRed: "#ff6961",
    brightGreen: "#5ce672",
    brightYellow: "#ffe066",
    brightBlue: "#7ab8ff",
    brightMagenta: "#d9a0ff",
    brightCyan: "#9be7ff",
    brightWhite: "#ffffff",
  },
  light: {
    black: "#3a3a3c",
    red: "#c40017",
    green: "#22603f",
    yellow: "#7a5200",
    blue: "#0059b3",
    magenta: "#5b3fbf",
    cyan: "#005f6b",
    white: "#8e8e93",
    brightBlack: "#6e6e73",
    brightRed: "#d70015",
    brightGreen: "#2f6b4a",
    brightYellow: "#8a5a00",
    brightBlue: "#0066cc",
    brightMagenta: "#7c5cff",
    brightCyan: "#006d77",
    brightWhite: "#1c1c1e",
  },
} as const;

export const ACCENT_IDS: AccentId[] = ["blue", "purple", "green", "orange", "pink"];

/** 未知值一律回落到默认强调色，避免脏 localStorage 让界面失去主色。 */
export function normalizeAccent(value: unknown): AccentId {
  return typeof value === "string" && ACCENT_IDS.includes(value as AccentId)
    ? (value as AccentId)
    : "blue";
}

export interface ThemeSettings {
  preference: ThemePreference;
  /** 强调色预设（v0.8.0） */
  accent: AccentId;
  /** 自定义强调色（v0.10.0，`#rrggbb`；非空时优先于预设） */
  customAccent: string | null;
  fontSize: number;        // 内容字体大小 (px)
  codeFontSize: number;    // 代码字体大小 (px)
  terminalFontSize: number; // 终端字体大小 (px)
}

export const DEFAULT_THEME: ThemeSettings = {
  preference: "system",
  accent: "blue",
  customAccent: null,
  fontSize: 16,
  codeFontSize: 13,
  terminalFontSize: 13,
};

export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 22;

const STORAGE_KEY = "aura-theme";

export function loadTheme(): ThemeSettings {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    /* localStorage 不可用时使用默认值 */
  }
  if (!raw) return { ...DEFAULT_THEME };
  try {
    const parsed = JSON.parse(raw) as Partial<ThemeSettings>;
    return {
      ...DEFAULT_THEME,
      accent: normalizeAccent(parsed.accent),
      customAccent: normalizeCustomAccent(parsed.customAccent),
      preference:
        parsed.preference === "light" || parsed.preference === "dark" || parsed.preference === "system"
          ? parsed.preference
          : DEFAULT_THEME.preference,
      fontSize: clampFontSize(parsed.fontSize ?? DEFAULT_THEME.fontSize),
      codeFontSize: clampFontSize(parsed.codeFontSize ?? DEFAULT_THEME.codeFontSize),
      terminalFontSize: clampFontSize(parsed.terminalFontSize ?? DEFAULT_THEME.terminalFontSize),
    };
  } catch {
    return { ...DEFAULT_THEME };
  }
}

export function saveTheme(settings: ThemeSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* 忽略写入失败 */
  }
}

export function clampFontSize(px: number): number {
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(px)));
}

export function resolveTheme(preference: ThemePreference): "light" | "dark" {
  if (preference === "system") {
    return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return preference;
}

/** useTheme 写入 body 的变量名。三角色名字不统一是历史遗留，别再靠拼字符串取。 */
export function resolvedFontSizeVariable(role: FontRole): string {
  switch (role) {
    case "text":
      return "--dsw-alias-font-size-content";
    case "code":
      return "--dsw-alias-font-size-code";
    case "terminal":
      return "--dsw-alias-font-size-terminal";
  }
}

/** 字号设置在 ThemeSettings 里对应的字段名。 */
export function fontSizeField(
  role: FontRole,
): "fontSize" | "codeFontSize" | "terminalFontSize" {
  switch (role) {
    case "text":
      return "fontSize";
    case "code":
      return "codeFontSize";
    case "terminal":
      return "terminalFontSize";
  }
}
