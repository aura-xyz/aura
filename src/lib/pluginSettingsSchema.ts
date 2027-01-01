/**
 * 插件通用设置表单 schema（v0.10.0 office-toolkit）。
 *
 * 插件在 `settingsSchema` 指向的 JSON 里声明分区与字段（select / number /
 * boolean / text），主应用按 schema 渲染设计系统控件并持久化到后端 DB；
 * 主包不硬编码任何具体插件的设置项与文案。
 */

export interface PluginSettingOption {
  value: string;
  label: string;
}

export type PluginSettingFieldKind = "select" | "number" | "boolean" | "text";

export interface PluginSettingField {
  id: string;
  kind: PluginSettingFieldKind;
  label: string;
  description: string;
  default: string | number | boolean;
  options: PluginSettingOption[];
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  maxLength?: number;
}

export interface PluginSettingSectionDef {
  title: string;
  description: string;
  fields: PluginSettingField[];
}

export interface PluginSettingsSchema {
  title: string;
  description: string;
  sections: PluginSettingSectionDef[];
}

export type PluginSettingValue = string | number | boolean;
export type PluginSettingsValues = Record<string, PluginSettingValue>;

const FIELD_ID_RE = /^[a-zA-Z0-9_-]+$/;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function finite(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function normalizeField(raw: unknown): PluginSettingField | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!FIELD_ID_RE.test(id)) return null;
  const label = typeof rec.label === "string" ? rec.label.trim() : "";
  if (!label) return null;
  const kindRaw = typeof rec.kind === "string" ? rec.kind.trim() : "";
  if (
    kindRaw !== "select" &&
    kindRaw !== "number" &&
    kindRaw !== "boolean" &&
    kindRaw !== "text"
  ) {
    return null;
  }
  const description =
    typeof rec.description === "string" ? rec.description.trim() : "";
  const placeholder =
    typeof rec.placeholder === "string" ? rec.placeholder : "";
  let maxLength = 2000;
  if (rec.maxLength !== undefined) {
    const n = finite(rec.maxLength);
    if (n !== null) maxLength = Math.min(4000, Math.max(1, Math.round(n)));
  }

  if (kindRaw === "select") {
    const optionsRaw = Array.isArray(rec.options) ? rec.options : [];
    const options: PluginSettingOption[] = [];
    for (const o of optionsRaw) {
      if (!o || typeof o !== "object") continue;
      const r = o as Record<string, unknown>;
      const value = typeof r.value === "string" ? r.value.trim() : "";
      if (!value) continue;
      if (options.some((x) => x.value === value)) continue;
      const labelText =
        typeof r.label === "string" && r.label.trim() ? r.label.trim() : value;
      options.push({ value, label: labelText });
    }
    if (options.length === 0) return null;
    const defRaw = typeof rec.default === "string" ? rec.default : options[0].value;
    const def = options.some((o) => o.value === defRaw) ? defRaw : options[0].value;
    return {
      id,
      kind: "select",
      label,
      description,
      default: def,
      options,
    };
  }

  if (kindRaw === "number") {
    const min = finite(rec.min) ?? 0;
    const maxRaw = finite(rec.max) ?? min + 100;
    const max = maxRaw > min ? maxRaw : min + 1;
    const stepRaw = finite(rec.step);
    const step = stepRaw && stepRaw > 0 ? stepRaw : 1;
    const def = Math.min(max, Math.max(min, finite(rec.default) ?? min));
    return {
      id,
      kind: "number",
      label,
      description,
      default: def,
      options: [],
      min,
      max,
      step,
      maxLength,
    };
  }

  if (kindRaw === "boolean") {
    return {
      id,
      kind: "boolean",
      label,
      description,
      default: rec.default === true,
      options: [],
      maxLength,
    };
  }

  const def = typeof rec.default === "string" ? rec.default.slice(0, maxLength) : "";
  return {
    id,
    kind: "text",
    label,
    description,
    default: def,
    options: [],
    placeholder,
    maxLength,
  };
}

/** 校验并归一化插件设置 schema；结构不合法返回 null。 */
export function normalizePluginSettingsSchema(
  raw: unknown,
): PluginSettingsSchema | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const sectionsRaw = Array.isArray(rec.sections) ? rec.sections : [];
  const sections: PluginSettingSectionDef[] = [];
  const seen = new Set<string>();
  for (const s of sectionsRaw) {
    const srec = asRecord(s);
    if (!srec) continue;
    const fieldsRaw = Array.isArray(srec.fields) ? srec.fields : [];
    const fields: PluginSettingField[] = [];
    for (const f of fieldsRaw) {
      const norm = normalizeField(f);
      if (!norm || seen.has(norm.id)) continue;
      seen.add(norm.id);
      fields.push(norm);
    }
    if (fields.length === 0) continue;
    sections.push({
      title:
        typeof srec.title === "string" && srec.title.trim()
          ? srec.title.trim()
          : "设置",
      description:
        typeof srec.description === "string" ? srec.description.trim() : "",
      fields,
    });
  }
  if (sections.length === 0) return null;
  return {
    title:
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim()
        : "插件设置",
    description:
      typeof rec.description === "string" ? rec.description.trim() : "",
    sections,
  };
}

export function allPluginSettingFields(
  schema: PluginSettingsSchema,
): PluginSettingField[] {
  return schema.sections.flatMap((s) => s.fields);
}

export function defaultPluginSettingsValues(
  schema: PluginSettingsSchema,
): PluginSettingsValues {
  const out: PluginSettingsValues = {};
  for (const f of allPluginSettingFields(schema)) out[f.id] = f.default;
  return out;
}

/** 按 schema 归一化字段值：类型不符 / 越界 / 非法选项一律夹回合法值。 */
export function normalizeFieldValue(
  field: PluginSettingField,
  value: unknown,
): PluginSettingValue {
  if (field.kind === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
    return field.default as boolean;
  }
  if (field.kind === "number") {
    const min = field.min ?? 0;
    const max = field.max ?? Number.MAX_SAFE_INTEGER;
    const n = finite(value);
    if (n === null) return field.default as number;
    const clamped = Math.min(max, Math.max(min, n));
    const step = field.step ?? 1;
    if (step > 0) {
      const steps = Math.round((clamped - min) / step);
      return Number(Math.min(max, Math.max(min, min + steps * step)).toFixed(4));
    }
    return clamped;
  }
  if (field.kind === "select") {
    if (typeof value === "string" && field.options.some((o) => o.value === value)) {
      return value;
    }
    return field.default as string;
  }
  const maxLen = field.maxLength ?? 2000;
  if (typeof value === "string") return value.slice(0, maxLen);
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).slice(0, maxLen);
  }
  return field.default as string;
}

/** 合并已保存增量值与 schema 默认值，输出完整合法设置对象。 */
export function normalizePluginSettingsValues(
  schema: PluginSettingsSchema,
  raw: unknown,
): PluginSettingsValues {
  const defaults = defaultPluginSettingsValues(schema);
  const rec = asRecord(raw);
  if (!rec) return defaults;
  const out: PluginSettingsValues = {};
  for (const f of allPluginSettingFields(schema)) {
    out[f.id] = f.id in rec ? normalizeFieldValue(f, rec[f.id]) : defaults[f.id];
  }
  return out;
}
