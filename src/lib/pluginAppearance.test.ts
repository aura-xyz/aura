import { beforeEach, describe, expect, it } from "vitest";
import { contrastRatioFixed, meetsAA } from "./contrast";
import { ACCENTS, ACCENT_IDS, deriveAccentPalette } from "./theme";
import type { PluginRuntime } from "./plugins";
import {
  APPEARANCE_STATE_PREFIX,
  PRESET_TOKEN_ALLOWLIST,
  appearanceStorageKey,
  applyPluginAppearance,
  clampControlValue,
  clearPluginAppearance,
  clearPluginLocalState,
  defaultAppearanceState,
  formatControlDisplay,
  formatControlStyleValue,
  loadAppearanceState,
  normalizeAppearanceConfig,
  normalizeAppearanceState,
  normalizeHexColor,
  saveAppearanceState,
  syncActivePluginAppearance,
  validateAppearanceImageFile,
  type PluginAppearanceConfig,
} from "./pluginAppearance";

const RAW_CONFIG = {
  title: "外观增强",
  description: "说明",
  presets: [
    { id: "default", name: "默认", description: "不覆盖" },
    {
      id: "soft",
      name: "柔和",
      description: "暖色纸感",
      tokens: {
        light: {
          "--bg-canvas": "#fbfaf8",
          "--bg-subtle": "#f2eee8",
          "--text-primary": "#1f1a15",
          // 非法令牌名与非法颜色都应被丢弃
          "--brand": "#ff0000",
          "--bubble-user": "#000000",
          "--text-secondary": "red",
        },
        dark: { "--bg-canvas": "#141210" },
      },
    },
    {
      id: "dark",
      name: "深色",
      description: "",
      theme: "dark",
      tokens: { dark: { "--bg-canvas": "#0b0d12" } },
    },
  ],
  background: {
    label: "背景",
    description: "说明",
    colors: ["#ffffff", "#F6F7FB", "#xyz", "#fff"],
    image: {
      accept: ["image/png", "image/jpeg", "image/webp", "image/svg+xml"],
      maxBytes: 1000, // 会被收敛到下限 16KB
      maxSide: 1920,
      maxOutputBytes: 120,
    },
  },
  controls: [
    {
      id: "radius",
      kind: "range",
      label: "圆角",
      min: 0,
      max: 24,
      step: 1,
      default: 16,
      unit: "px",
      token: "--ap-radius",
    },
    {
      id: "opacity",
      kind: "range",
      label: "面板不透明度",
      min: 0.88,
      max: 1,
      step: 0.02,
      default: 1,
      unit: "%",
      token: "--ap-panel-opacity",
    },
    // 非 --ap-* 令牌（可能触碰强调色）必须被拒绝
    {
      id: "evil",
      kind: "range",
      label: "恶意",
      min: 0,
      max: 1,
      step: 0.1,
      default: 1,
      unit: "",
      token: "--brand",
    },
  ],
};

let config: PluginAppearanceConfig;

beforeEach(() => {
  localStorage.clear();
  clearPluginAppearance();
  document.documentElement.removeAttribute("style");
  config = normalizeAppearanceConfig(RAW_CONFIG)!;
});

function runtime(over: Partial<PluginRuntime> = {}): PluginRuntime {
  return {
    id: "appearance-plus",
    name: "外观增强",
    version: "1.0.0",
    description: "",
    minAppVersion: "0.9.0",
    modes: ["code", "work"],
    permissions: ["appearance:override"],
    commands: [],
    settings: [
      {
        id: "appearance",
        label: "外观增强",
        icon: "Palette",
        order: 12,
        panel: "appearance",
      },
    ],
    entry: "appearance-plus",
    source: "official",
    styleSheets: [],
    appearanceConfig: RAW_CONFIG,
    ...over,
  };
}

describe("外观配置归一化", () => {
  it("校验并收敛预设、令牌、背景与控件", () => {
    expect(config.title).toBe("外观增强");
    expect(config.presets.map((p) => p.id)).toEqual(["default", "soft", "dark"]);
    const softLight = config.presets[1].tokens.light!;
    expect(softLight["--bg-canvas"]).toBe("#fbfaf8");
    expect(softLight["--brand"]).toBeUndefined();
    expect(softLight["--bubble-user"]).toBeUndefined();
    expect(softLight["--text-secondary"]).toBeUndefined();
    expect(config.presets[2].theme).toBe("dark");
    expect(config.background?.colors).toEqual(["#ffffff", "#f6f7fb"]);
    expect(config.background?.image.accept).toEqual([
      "image/png",
      "image/jpeg",
      "image/webp",
    ]);
    expect(config.background?.image.maxBytes).toBe(16 * 1024);
    expect(config.controls.map((c) => c.id)).toEqual(["radius", "opacity"]);
  });

  it("缺少有效预设 / 非对象返回 null", () => {
    expect(normalizeAppearanceConfig(null)).toBeNull();
    expect(normalizeAppearanceConfig({ presets: [] })).toBeNull();
    expect(
      normalizeAppearanceConfig({ presets: [{ id: "x", name: "" }] }),
    ).toBeNull();
    expect(normalizeHexColor("#abc")).toBe("#aabbcc");
    expect(normalizeHexColor("#AABBCC")).toBe("#aabbcc");
    expect(normalizeHexColor("red")).toBeNull();
  });
});

describe("外观状态与持久化", () => {
  it("默认状态取首个预设、无背景、控件默认值", () => {
    const state = defaultAppearanceState(config);
    expect(state.preset).toBe("default");
    expect(state.background).toEqual({ color: null, image: null });
    expect(state.values).toEqual({ radius: 16, opacity: 1 });
  });

  it("非法持久化内容被收敛：未知预设、越界值、非法背景丢弃", () => {
    const tooLong = `data:image/png;base64,${"A".repeat(60_000)}`;
    const state = normalizeAppearanceState(
      {
        preset: "ghost",
        background: { color: "#ABCDEF", image: tooLong },
        values: { radius: 999, opacity: -5 },
      },
      config,
    );
    expect(state.preset).toBe("default");
    expect(state.background.color).toBe("#abcdef");
    expect(state.background.image).toBeNull(); // 超过 maxOutputBytes=120
    expect(state.values).toEqual({ radius: 24, opacity: 0.88 });

    const okImage = "data:image/webp;base64,AAAA";
    expect(
      normalizeAppearanceState({ background: { image: okImage } }, config).background
        .image,
    ).toBe(okImage);
    const longImage = `data:image/webp;base64,${"A".repeat(50_100)}`;
    expect(
      normalizeAppearanceState({ background: { image: longImage } }, config).background
        .image,
    ).toBeNull();
    expect(
      normalizeAppearanceState(
        { background: { image: "data:image/svg+xml;base64,AAAA" } },
        config,
      ).background.image,
    ).toBeNull();
  });

  it("按插件 id 持久化并读取；clearPluginLocalState 清理卸载遗留", () => {
    const state = defaultAppearanceState(config);
    state.preset = "soft";
    state.background.color = "#f6f7fb";
    state.values.radius = 8;
    saveAppearanceState("appearance-plus", state);
    expect(localStorage.getItem(appearanceStorageKey("appearance-plus"))).toBeTruthy();
    expect(appearanceStorageKey("x")).toBe(`${APPEARANCE_STATE_PREFIX}x`);
    expect(loadAppearanceState("appearance-plus", config)).toEqual(state);

    clearPluginLocalState("appearance-plus");
    expect(localStorage.getItem(appearanceStorageKey("appearance-plus"))).toBeNull();
    expect(loadAppearanceState("appearance-plus", config)).toEqual(
      defaultAppearanceState(config),
    );
  });

  it("控件值按步进对齐并夹在范围内", () => {
    const radius = config.controls[0];
    expect(clampControlValue(radius, 7.4)).toBe(7);
    expect(clampControlValue(radius, 100)).toBe(24);
    expect(clampControlValue(radius, -3)).toBe(0);
    expect(formatControlStyleValue(radius, 16)).toBe("16px");
    expect(formatControlStyleValue(config.controls[1], 0.92)).toBe("0.92");
    expect(formatControlDisplay(config.controls[1], 0.9)).toBe("90%");
    expect(formatControlDisplay(radius, 16)).toBe("16px");
  });
});

describe("外观应用到 DOM 与清理", () => {
  it("应用预设令牌、控件变量与背景；清理后不残留且不误删其他变量", () => {
    document.documentElement.style.setProperty("--brand", "#123456");
    const state = defaultAppearanceState(config);
    state.preset = "soft";
    state.values.radius = 8;
    state.background = {
      color: "#f6f7fb",
      image: "data:image/png;base64,AAAA",
    };
    applyPluginAppearance("appearance-plus", config, state, "light");

    const root = document.documentElement;
    expect(root.getAttribute("data-plugin-appearance")).toBe("appearance-plus");
    expect(root.getAttribute("data-ap-preset")).toBe("soft");
    expect(root.getAttribute("data-ap-has-color")).toBe("true");
    expect(root.getAttribute("data-ap-has-image")).toBe("true");
    expect(root.style.getPropertyValue("--bg-canvas")).toBe("#fbfaf8");
    expect(root.style.getPropertyValue("--ap-radius")).toBe("8px");
    expect(root.style.getPropertyValue("--ap-panel-opacity")).toBe("1");
    expect(root.style.getPropertyValue("--ap-bg-color")).toBe("#f6f7fb");
    expect(root.style.getPropertyValue("--ap-bg-image")).toContain("data:image/png");
    // 白名单外的令牌不会被写入
    expect(root.style.getPropertyValue("--brand")).toBe("#123456");

    // 暗色解析时取对应暗色令牌
    applyPluginAppearance("appearance-plus", config, state, "dark");
    expect(root.style.getPropertyValue("--bg-canvas")).toBe("#141210");
    expect(root.style.getPropertyValue("--ap-radius")).toBe("8px");

    clearPluginAppearance();
    expect(root.getAttribute("data-plugin-appearance")).toBeNull();
    expect(root.getAttribute("data-ap-preset")).toBeNull();
    expect(root.getAttribute("data-ap-has-color")).toBeNull();
    expect(root.getAttribute("data-ap-has-image")).toBeNull();
    expect(root.style.getPropertyValue("--bg-canvas")).toBe("");
    expect(root.style.getPropertyValue("--ap-radius")).toBe("");
    expect(root.style.getPropertyValue("--ap-bg-color")).toBe("");
    expect(root.style.getPropertyValue("--ap-bg-image")).toBe("");
    expect(root.style.getPropertyValue("--brand")).toBe("#123456");
  });

  it("预设令牌白名单不含强调色与用户气泡令牌", () => {
    expect(PRESET_TOKEN_ALLOWLIST).not.toContain("--brand");
    expect(PRESET_TOKEN_ALLOWLIST).not.toContain("--link");
    expect(PRESET_TOKEN_ALLOWLIST).not.toContain("--bubble-user");
  });

  it("syncActivePluginAppearance 按已启用外观插件应用，禁用/移除后清理", () => {
    const state = defaultAppearanceState(config);
    state.preset = "soft";
    saveAppearanceState("appearance-plus", state);

    expect(syncActivePluginAppearance([runtime()], "light")).toBe("appearance-plus");
    expect(document.documentElement.getAttribute("data-ap-preset")).toBe("soft");

    // 禁用后运行时列表为空：立即清理
    expect(syncActivePluginAppearance([], "light")).toBeNull();
    expect(document.documentElement.getAttribute("data-plugin-appearance")).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--bg-canvas")).toBe("");

    // 未声明 appearance 面板的普通插件不会误触发
    expect(
      syncActivePluginAppearance([runtime({ appearanceConfig: null })], "light"),
    ).toBeNull();
  });
});

describe("背景图片校验", () => {
  const rules = normalizeAppearanceConfig(RAW_CONFIG)!.background!.image;
  it("按类型与大小校验上传图片", () => {
    expect(
      validateAppearanceImageFile(
        { type: "image/png", size: 1024, name: "a.png" },
        rules,
      ),
    ).toBeNull();
    expect(
      validateAppearanceImageFile(
        { type: "image/gif", size: 1024, name: "a.gif" },
        rules,
      ),
    ).toContain("不支持的图片类型");
    expect(
      validateAppearanceImageFile(
        { type: "image/png", size: 20 * 1024, name: "big.png" },
        rules,
      ),
    ).toContain("图片过大");
    expect(
      validateAppearanceImageFile(
        { type: "image/png", size: 0, name: "empty.png" },
        rules,
      ),
    ).toContain("为空");
  });
});

// ── 对比度门禁：插件预设令牌镜像（与 appearance-plus/appearance.json 同步） ──
type Palette = Record<string, string>;
const P: Record<string, { light?: Palette; dark?: Palette }> = {
  light: {
    light: {
      "--bg-canvas": "#ffffff",
      "--bg-sidebar": "#f7f8fa",
      "--bg-subtle": "#f1f3f6",
      "--bg-elevated": "#ffffff",
      "--text-primary": "#0f172a",
      "--text-secondary": "#475569",
      "--text-tertiary": "#5b677a",
    },
  },
  dark: {
    dark: {
      "--bg-canvas": "#0b0d12",
      "--bg-sidebar": "#10131a",
      "--bg-subtle": "#151923",
      "--bg-elevated": "#131720",
      "--text-primary": "#f3f5f9",
      "--text-secondary": "#a8b0bf",
      "--text-tertiary": "#8b93a3",
    },
  },
  soft: {
    light: {
      "--bg-canvas": "#fbfaf8",
      "--bg-sidebar": "#f5f2ee",
      "--bg-subtle": "#f2eee8",
      "--bg-elevated": "#fffdf9",
      "--text-primary": "#1f1a15",
      "--text-secondary": "#574c40",
      "--text-tertiary": "#6b5f52",
    },
    dark: {
      "--bg-canvas": "#141210",
      "--bg-sidebar": "#1a1714",
      "--bg-subtle": "#201c18",
      "--bg-elevated": "#1c1815",
      "--text-primary": "#f5efe8",
      "--text-secondary": "#c9bfb4",
      "--text-tertiary": "#a89d91",
    },
  },
  eyecare: {
    light: {
      "--bg-canvas": "#f4f8ee",
      "--bg-sidebar": "#eef4e5",
      "--bg-subtle": "#e9f0df",
      "--bg-elevated": "#f9fcf5",
      "--text-primary": "#1a2414",
      "--text-secondary": "#3f4d34",
      "--text-tertiary": "#56664a",
    },
    dark: {
      "--bg-canvas": "#0f150d",
      "--bg-sidebar": "#121a10",
      "--bg-subtle": "#172114",
      "--bg-elevated": "#131c11",
      "--text-primary": "#eef4e8",
      "--text-secondary": "#b9c6ad",
      "--text-tertiary": "#93a386",
    },
  },
  contrast: {
    light: {
      "--bg-canvas": "#ffffff",
      "--bg-sidebar": "#ffffff",
      "--bg-subtle": "#f2f2f2",
      "--bg-elevated": "#ffffff",
      "--text-primary": "#000000",
      "--text-secondary": "#1f2937",
      "--text-tertiary": "#374151",
    },
    dark: {
      "--bg-canvas": "#000000",
      "--bg-sidebar": "#000000",
      "--bg-subtle": "#0a0a0a",
      "--bg-elevated": "#050505",
      "--text-primary": "#ffffff",
      "--text-secondary": "#f3f4f6",
      "--text-tertiary": "#e5e7eb",
    },
  },
};

describe("插件预设主题的对比度门禁", () => {
  for (const [presetId, schemes] of Object.entries(P)) {
    for (const [scheme, palette] of Object.entries(schemes)) {
      if (!palette) continue;
      it(`${presetId}/${scheme}：正文与次级文字在各表面 ≥ AA`, () => {
        for (const fg of ["--text-primary", "--text-secondary", "--text-tertiary"]) {
          for (const bg of [
            "--bg-canvas",
            "--bg-sidebar",
            "--bg-subtle",
            "--bg-elevated",
          ]) {
            expect(
              meetsAA(palette[fg], palette[bg]),
              `${presetId}/${scheme} ${fg} on ${bg} = ${contrastRatioFixed(
                palette[fg],
                palette[bg],
              ).toFixed(2)}`,
            ).toBe(true);
          }
        }
      });

      it(`${presetId}/${scheme}：各强调色用户气泡正文 ≥ AA，链接在画布/卡片上 ≥ AA`, () => {
        const accents = ACCENT_IDS.map((id) => ({
          id,
          light: ACCENTS[id].light,
          dark: ACCENTS[id].dark,
        }));
        // 自定义强调色同样走派生表
        for (const hex of ["#339cff", "#ffd400", "#7c3aed"]) {
          const d = deriveAccentPalette(hex);
          accents.push({ id: hex, light: d.light, dark: d.dark });
        }
        for (const a of accents) {
          const pal = scheme === "dark" ? a.dark : a.light;
          expect(
            meetsAA(palette["--text-primary"], pal.bubbleUser),
            `${presetId}/${scheme} 用户气泡 / ${a.id}`,
          ).toBe(true);
          expect(
            meetsAA(pal.link, palette["--bg-canvas"]),
            `${presetId}/${scheme} 链接 on canvas / ${a.id}`,
          ).toBe(true);
          expect(
            meetsAA(pal.link, palette["--bg-elevated"]),
            `${presetId}/${scheme} 链接 on elevated / ${a.id}`,
          ).toBe(true);
        }
      });
    }
  }

  it("图片背景 + 最低面板不透明度 88% 时，最坏纯黑/纯白图片下正文仍 ≥ AA", () => {
    // 与 theme.css 一致的 scrim：亮 84% 白，暗 84% 近黑；panel 最低 88%
    function composite(fg: string, alpha: number, bg: string): string {
      const parse = (h: string) => {
        const v = h.replace("#", "");
        return [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16));
      };
      const f = parse(fg);
      const b = parse(bg);
      const mix = f.map((c, i) => Math.round(c * alpha + b[i] * (1 - alpha)));
      return `#${mix.map((n) => n.toString(16).padStart(2, "0")).join("")}`;
    }
    for (const [presetId, schemes] of Object.entries(P)) {
      for (const [scheme, palette] of Object.entries(schemes)) {
        if (!palette) continue;
        const scrim = scheme === "light" ? "#ffffff" : "#0a0a0a";
        const image = scheme === "light" ? "#000000" : "#ffffff";
        for (const bgKey of ["--bg-canvas", "--bg-sidebar", "--bg-subtle"]) {
          const backdrop = composite(scrim, 0.84, image);
          const panel = composite(palette[bgKey], 0.88, backdrop);
          expect(
            meetsAA(palette["--text-primary"], panel),
            `${presetId}/${scheme} 正文 on ${bgKey}`,
          ).toBe(true);
          expect(
            meetsAA(palette["--text-secondary"], panel),
            `${presetId}/${scheme} 次级文字 on ${bgKey}`,
          ).toBe(true);
        }
      }
    }
  });
});
