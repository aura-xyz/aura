/**
 * 插件通用外观面板的声明式配置、状态与 DOM 应用（v0.10.0 appearance-plus）。
 *
 * 主应用不硬编码任何具体插件的外观内容：
 * - 配置来自插件包的 `appearance.json`（经后端读取校验后随运行时下发）；
 * - 预设主题的令牌只允许外观类变量（表面/边框/文字/遮罩），不触碰品牌色、
 *   强调色与用户气泡色，避免破坏现有对比度门禁；
 * - 控件只允许写入 `--ap-*` 命名空间变量，由插件自己的 CSS 消费；
 * - 状态按插件 id 存在 localStorage：禁用保留、卸载由 uninstallPlugin 清理；
 * - 禁用/卸载时 `clearPluginAppearance` 移除全部属性与变量，不残留覆盖。
 */
import type { PluginRuntime } from "./plugins";

export const APPEARANCE_PERMISSION = "appearance:override";
export const APPEARANCE_STATE_PREFIX = "aura.plugin.appearance.";

/** 外观预设允许覆盖的令牌白名单（不包含 --brand / --link / --bubble-user 等强调色令牌）。 */
export const PRESET_TOKEN_ALLOWLIST: readonly string[] = [
  "--bg-canvas",
  "--bg-sidebar",
  "--bg-subtle",
  "--bg-muted",
  "--bg-elevated",
  "--border-subtle",
  "--border-default",
  "--border-strong",
  "--text-primary",
  "--text-secondary",
  "--text-tertiary",
  "--text-inverse",
  "--overlay",
];

const CONTROL_TOKEN_RE = /^--ap-[a-z0-9-]+$/;
const CONTROL_ID_RE = /^[a-zA-Z0-9_-]+$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3}$|^#[0-9a-fA-F]{6}$/;
const CSS_COLOR_RE =
  /^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\))$/;
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i;
const DEFAULT_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_IMAGE_MAX_SIDE = 1920;
const DEFAULT_IMAGE_MAX_OUTPUT = 700_000;

export type ResolvedScheme = "light" | "dark";

export interface AppearancePreset {
  id: string;
  name: string;
  description: string;
  /** 选择该预设时同步切换的主应用主题偏好（可选） */
  theme?: "light" | "dark";
  tokens: Partial<Record<ResolvedScheme, Record<string, string>>>;
}

export interface AppearanceImageRules {
  accept: string[];
  maxBytes: number;
  maxSide: number;
  maxOutputBytes: number;
}

export interface AppearanceBackgroundConfig {
  label: string;
  description: string;
  colors: string[];
  image: AppearanceImageRules;
}

export interface AppearanceControl {
  id: string;
  kind: "range";
  label: string;
  description: string;
  min: number;
  max: number;
  step: number;
  default: number;
  unit: string;
  token: string;
}

export interface PluginAppearanceConfig {
  title: string;
  description: string;
  presets: AppearancePreset[];
  background: AppearanceBackgroundConfig | null;
  controls: AppearanceControl[];
}

export interface PluginAppearanceState {
  preset: string;
  background: {
    color: string | null;
    image: string | null;
  };
  values: Record<string, number>;
}

export interface ThemeLike {
  resolved: ResolvedScheme;
  setTheme: (next: "light" | "dark" | "system") => void;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/** 归一化 `#rgb` / `#rrggbb`，非法返回 null。 */
export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let h = value.trim();
  if (!HEX_COLOR_RE.test(h)) return null;
  if (h.length === 4) {
    h = `#${h
      .slice(1)
      .split("")
      .map((c) => c + c)
      .join("")}`;
  }
  return h.toLowerCase();
}

function safePresetColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().replace(/\s+/g, " ");
  return CSS_COLOR_RE.test(v) ? v : null;
}

function finiteNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

function normalizeImageRules(raw: unknown): AppearanceImageRules {
  const rec = asRecord(raw) ?? {};
  const acceptRaw = Array.isArray(rec.accept) ? rec.accept : [];
  const allowed = ["image/png", "image/jpeg", "image/webp"];
  const accept = acceptRaw
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.toLowerCase().trim())
    .filter((x) => allowed.includes(x));
  return {
    accept: accept.length ? accept : allowed,
    maxBytes: clamp(
      finiteNumber(rec.maxBytes, DEFAULT_IMAGE_MAX_BYTES),
      16 * 1024,
      16 * 1024 * 1024,
    ),
    maxSide: clamp(
      Math.round(finiteNumber(rec.maxSide, DEFAULT_IMAGE_MAX_SIDE)),
      128,
      4096,
    ),
    maxOutputBytes: clamp(
      finiteNumber(rec.maxOutputBytes, DEFAULT_IMAGE_MAX_OUTPUT),
      50_000,
      2_000_000,
    ),
  };
}

function normalizePreset(raw: unknown): AppearancePreset | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!CONTROL_ID_RE.test(id)) return null;
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  if (!name) return null;
  const description = typeof rec.description === "string" ? rec.description.trim() : "";
  const theme = rec.theme === "light" || rec.theme === "dark" ? rec.theme : undefined;
  const tokens: Partial<Record<ResolvedScheme, Record<string, string>>> = {};
  const tokensRaw = asRecord(rec.tokens);
  if (tokensRaw) {
    for (const scheme of ["light", "dark"] as const) {
      const map = asRecord(tokensRaw[scheme]);
      if (!map) continue;
      const clean: Record<string, string> = {};
      for (const key of PRESET_TOKEN_ALLOWLIST) {
        const val = safePresetColor(map[key]);
        if (val) clean[key] = val;
      }
      if (Object.keys(clean).length) tokens[scheme] = clean;
    }
  }
  return { id, name, description, ...(theme ? { theme } : {}), tokens };
}

function normalizeControl(raw: unknown): AppearanceControl | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!CONTROL_ID_RE.test(id)) return null;
  const label = typeof rec.label === "string" ? rec.label.trim() : "";
  if (!label) return null;
  const token = typeof rec.token === "string" ? rec.token.trim() : "";
  if (!CONTROL_TOKEN_RE.test(token)) return null;
  const min = finiteNumber(rec.min, 0);
  const max = finiteNumber(rec.max, 1);
  if (!(max > min)) return null;
  const step = Math.abs(finiteNumber(rec.step, 1)) || 1;
  const def = clamp(finiteNumber(rec.default, min), min, max);
  const description = typeof rec.description === "string" ? rec.description.trim() : "";
  const unit = typeof rec.unit === "string" ? rec.unit : "";
  return {
    id,
    kind: "range",
    label,
    description,
    min,
    max,
    step,
    default: def,
    unit,
    token,
  };
}

/** 校验并归一化插件下发的外观配置；结构不合法返回 null。 */
export function normalizeAppearanceConfig(raw: unknown): PluginAppearanceConfig | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const presetsRaw = Array.isArray(rec.presets) ? rec.presets : [];
  const presets: AppearancePreset[] = [];
  const seenPresets = new Set<string>();
  for (const p of presetsRaw) {
    const norm = normalizePreset(p);
    if (norm && !seenPresets.has(norm.id)) {
      seenPresets.add(norm.id);
      presets.push(norm);
    }
  }
  if (presets.length === 0) return null;

  const controls: AppearanceControl[] = [];
  const seenControls = new Set<string>();
  const controlsRaw = Array.isArray(rec.controls) ? rec.controls : [];
  for (const c of controlsRaw) {
    const norm = normalizeControl(c);
    if (norm && !seenControls.has(norm.id)) {
      seenControls.add(norm.id);
      controls.push(norm);
    }
  }

  let background: AppearanceBackgroundConfig | null = null;
  const bgRec = asRecord(rec.background);
  if (bgRec) {
    const colorsRaw = Array.isArray(bgRec.colors) ? bgRec.colors : [];
    const colors: string[] = [];
    for (const c of colorsRaw) {
      const norm = normalizeHexColor(c);
      if (norm && !colors.includes(norm)) colors.push(norm);
    }
    background = {
      label: typeof bgRec.label === "string" && bgRec.label.trim() ? bgRec.label.trim() : "背景",
      description:
        typeof bgRec.description === "string" ? bgRec.description.trim() : "",
      colors,
      image: normalizeImageRules(bgRec.image),
    };
  }

  return {
    title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : "外观",
    description: typeof rec.description === "string" ? rec.description.trim() : "",
    presets,
    background,
    controls,
  };
}

export function clampControlValue(control: AppearanceControl, value: unknown): number {
  const n = finiteNumber(value, control.default);
  const clamped = clamp(n, control.min, control.max);
  // 对齐到步进，避免浮点误差累积
  const steps = Math.round((clamped - control.min) / control.step);
  const snapped = control.min + steps * control.step;
  return Number(clamp(snapped, control.min, control.max).toFixed(4));
}

export function defaultAppearanceState(config: PluginAppearanceConfig): PluginAppearanceState {
  const values: Record<string, number> = {};
  for (const c of config.controls) values[c.id] = c.default;
  return {
    preset: config.presets[0].id,
    background: { color: null, image: null },
    values,
  };
}

function isAcceptableImageDataUrl(value: unknown, rules: AppearanceImageRules): value is string {
  if (typeof value !== "string") return false;
  if (value.length > rules.maxOutputBytes) return false;
  return IMAGE_DATA_URL_RE.test(value);
}

/** 校验并归一化持久化状态：未知预设回默认、控件值夹回范围、非法背景丢弃。 */
export function normalizeAppearanceState(
  raw: unknown,
  config: PluginAppearanceConfig,
): PluginAppearanceState {
  const def = defaultAppearanceState(config);
  const rec = asRecord(raw);
  if (!rec) return def;
  const preset =
    typeof rec.preset === "string" && config.presets.some((p) => p.id === rec.preset)
      ? rec.preset
      : def.preset;
  const values: Record<string, number> = { ...def.values };
  const rawValues = asRecord(rec.values);
  if (rawValues) {
    for (const c of config.controls) {
      if (c.id in rawValues) values[c.id] = clampControlValue(c, rawValues[c.id]);
    }
  }
  let color: string | null = null;
  let image: string | null = null;
  const bg = asRecord(rec.background);
  if (bg && config.background) {
    color = normalizeHexColor(bg.color);
    if (isAcceptableImageDataUrl(bg.image, config.background.image)) {
      image = bg.image;
    }
  }
  return { preset, background: { color, image }, values };
}

export function appearanceStorageKey(pluginId: string): string {
  return `${APPEARANCE_STATE_PREFIX}${pluginId}`;
}

export function loadAppearanceState(
  pluginId: string,
  config: PluginAppearanceConfig,
): PluginAppearanceState {
  try {
    const raw = localStorage.getItem(appearanceStorageKey(pluginId));
    if (!raw) return defaultAppearanceState(config);
    return normalizeAppearanceState(JSON.parse(raw), config);
  } catch {
    return defaultAppearanceState(config);
  }
}

export function saveAppearanceState(pluginId: string, state: PluginAppearanceState): void {
  try {
    localStorage.setItem(appearanceStorageKey(pluginId), JSON.stringify(state));
  } catch {
    // 存储不可用 / 配额不足：本次会话仍生效，不打断预览
  }
}

/** 卸载插件时清理其本地外观设置与背景图片。 */
export function clearPluginLocalState(pluginId: string): void {
  try {
    localStorage.removeItem(appearanceStorageKey(pluginId));
  } catch {
    // ignore
  }
}

export function formatControlStyleValue(control: AppearanceControl, value: number): string {
  const v = Number(value.toFixed(4));
  if (control.unit === "px") return `${v}px`;
  return String(v);
}

export function formatControlDisplay(control: AppearanceControl, value: number): string {
  const v = Number(value.toFixed(2));
  if (control.unit === "%") return `${Math.round(v * 100)}%`;
  if (control.unit === "×") return `${v}×`;
  return `${v}${control.unit}`;
}

// ── 图片校验与压缩 ─────────────────────────────────────────────

/** 校验用户选择的上传图片；合法返回 null，否则返回可展示的错误原因。 */
export function validateAppearanceImageFile(
  file: Pick<File, "type" | "size" | "name">,
  rules: AppearanceImageRules,
): string | null {
  const type = (file.type || "").toLowerCase();
  if (!rules.accept.includes(type)) {
    const labels: Record<string, string> = {
      "image/png": "PNG",
      "image/jpeg": "JPEG",
      "image/webp": "WebP",
    };
    const allowed = rules.accept.map((t) => labels[t] ?? t).join(" / ");
    return `不支持的图片类型${file.type ? `（${file.type}）` : ""}，仅支持 ${allowed}`;
  }
  if (file.size <= 0) return "图片文件为空";
  if (file.size > rules.maxBytes) {
    return `图片过大（${(file.size / 1024 / 1024).toFixed(1)} MB），上限 ${(
      rules.maxBytes /
      1024 /
      1024
    ).toFixed(1)} MB`;
  }
  return null;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("读取图片失败"));
    };
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("图片解码失败"));
    img.src = src;
  });
}

/**
 * 压缩上传图片为 data URL：等比缩到最长边 `maxSide` 内，优先 WebP / JPEG
 * 并逐档降质量直到不超过 `maxOutputBytes`。失败时抛错由调用方展示。
 */
export async function fileToAppearanceImage(
  file: File,
  rules: AppearanceImageRules,
): Promise<string> {
  const dataUrl = await readFileAsDataUrl(file);
  const img = await loadImageElement(dataUrl);
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (!(width > 0) || !(height > 0)) throw new Error("图片尺寸无效");
  const scale = Math.min(1, rules.maxSide / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("当前环境不支持图片压缩");
  ctx.drawImage(img, 0, 0, w, h);

  const qualities = [0.86, 0.74, 0.62, 0.5];
  const mime = file.type === "image/png" ? "image/webp" : file.type;
  for (const mimeType of [mime, "image/jpeg"]) {
    for (const q of qualities) {
      const out = canvas.toDataURL(mimeType, q);
      if (!out.startsWith("data:image/")) continue;
      if (IMAGE_DATA_URL_RE.test(out) && out.length <= rules.maxOutputBytes) return out;
    }
  }
  throw new Error("图片压缩后仍超过大小限制，请选择更小的图片");
}

// ── DOM 应用与清理 ─────────────────────────────────────────────

const ROOT_ATTRS = [
  "data-plugin-appearance",
  "data-ap-preset",
  "data-ap-has-image",
  "data-ap-has-color",
] as const;

let appliedVars = new Set<string>();

/** 移除宿主设置的全部外观属性与变量（不影响 useTheme 管理的主体/强调色变量）。 */
export function clearPluginAppearance(doc: Document = document): void {
  const root = doc.documentElement;
  if (!root) return;
  for (const attr of ROOT_ATTRS) root.removeAttribute(attr);
  for (const key of appliedVars) root.style.removeProperty(key);
  appliedVars = new Set();
}

/**
 * 应用一份外观状态：设置根属性（供插件 CSS 匹配）、预设令牌与控件变量。
 * 每次调用先完整清理自己的旧覆盖，保证切换预设 / 恢复默认无残留。
 */
export function applyPluginAppearance(
  pluginId: string,
  config: PluginAppearanceConfig,
  state: PluginAppearanceState,
  resolved: ResolvedScheme,
  doc: Document = document,
): void {
  clearPluginAppearance(doc);
  const root = doc.documentElement;
  if (!root) return;
  const norm = normalizeAppearanceState(state, config);

  const setVar = (key: string, value: string) => {
    root.style.setProperty(key, value);
    appliedVars.add(key);
  };

  root.setAttribute("data-plugin-appearance", pluginId);
  root.setAttribute("data-ap-preset", norm.preset);
  if (norm.background.color) {
    root.setAttribute("data-ap-has-color", "true");
    setVar("--ap-bg-color", norm.background.color);
  }
  if (norm.background.image) {
    root.setAttribute("data-ap-has-image", "true");
    setVar("--ap-bg-image", `url("${norm.background.image}")`);
  }

  const preset = config.presets.find((p) => p.id === norm.preset) ?? config.presets[0];
  const tokens = preset.tokens[resolved] ?? {};
  for (const [key, value] of Object.entries(tokens)) {
    if (PRESET_TOKEN_ALLOWLIST.includes(key)) setVar(key, value);
  }

  for (const control of config.controls) {
    const value = norm.values[control.id] ?? control.default;
    setVar(control.token, formatControlStyleValue(control, value));
  }
}

/** 运行时列表变化时同步当前生效的外观插件；无有效外观插件则清理全部覆盖。 */
export function syncActivePluginAppearance(
  runtimes: readonly PluginRuntime[],
  resolved: ResolvedScheme,
  doc: Document = document,
): string | null {
  const active = runtimes.find((r) => {
    const config = normalizeAppearanceConfig(r.appearanceConfig);
    return !!config && r.settings.some((s) => s.panel === "appearance");
  });
  if (!active) {
    clearPluginAppearance(doc);
    return null;
  }
  const config = normalizeAppearanceConfig(active.appearanceConfig);
  if (!config) {
    clearPluginAppearance(doc);
    return null;
  }
  const state = loadAppearanceState(active.id, config);
  applyPluginAppearance(active.id, config, state, resolved, doc);
  return active.id;
}
