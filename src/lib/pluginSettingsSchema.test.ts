import { describe, expect, it } from "vitest";
import {
  allPluginSettingFields,
  defaultPluginSettingsValues,
  normalizePluginSettingsSchema,
  normalizePluginSettingsValues,
} from "./pluginSettingsSchema";

const RAW = {
  title: "办公工具箱",
  description: "设置",
  sections: [
    {
      title: "输出",
      fields: [
        {
          id: "format",
          kind: "select",
          label: "默认输出格式",
          options: [
            { value: "markdown", label: "Markdown" },
            { value: "text", label: "纯文本" },
          ],
          default: "markdown",
        },
        {
          id: "batchLimit",
          kind: "number",
          label: "批量文件上限",
          min: 1,
          max: 20,
          step: 1,
          default: 6,
        },
        { id: "autoWrite", kind: "boolean", label: "自动写入", default: true },
        { id: "outputDir", kind: "text", label: "产物目录", default: "outputs", maxLength: 10 },
      ],
    },
  ],
};

describe("通用设置 schema 归一化", () => {
  it("解析合法字段并补齐默认结构", () => {
    const schema = normalizePluginSettingsSchema(RAW)!;
    expect(schema.title).toBe("办公工具箱");
    expect(allPluginSettingFields(schema).map((f) => f.id)).toEqual([
      "format",
      "batchLimit",
      "autoWrite",
      "outputDir",
    ]);
    expect(defaultPluginSettingsValues(schema)).toEqual({
      format: "markdown",
      batchLimit: 6,
      autoWrite: true,
      outputDir: "outputs",
    });
  });

  it("非法字段 / 重复 id / 空选项被剔除；无有效字段返回 null", () => {
    const schema = normalizePluginSettingsSchema({
      sections: [
        {
          fields: [
            { id: "bad id", kind: "text", label: "x" },
            { id: "a", kind: "unknown", label: "x" },
            { id: "b", kind: "select", label: "空选项", options: [] },
            { id: "ok", kind: "text", label: "可用", default: "v" },
            { id: "ok", kind: "text", label: "重复", default: "v2" },
          ],
        },
      ],
    })!;
    expect(allPluginSettingFields(schema).map((f) => f.id)).toEqual(["ok"]);
    expect(normalizePluginSettingsSchema(null)).toBeNull();
    expect(normalizePluginSettingsSchema({ sections: [] })).toBeNull();
    expect(normalizePluginSettingsSchema({ sections: [{ fields: [] }] })).toBeNull();
  });

  it("select 默认值不在选项内回落首项；number 越界夹取并按步进对齐", () => {
    const schema = normalizePluginSettingsSchema({
      sections: [
        {
          fields: [
            {
              id: "fmt",
              kind: "select",
              label: "格式",
              options: [
                { value: "a", label: "A" },
                { value: "b", label: "B" },
              ],
              default: "nope",
            },
            { id: "n", kind: "number", label: "数量", min: 1, max: 10, step: 2, default: 999 },
          ],
        },
      ],
    })!;
    expect(defaultPluginSettingsValues(schema)).toEqual({ fmt: "a", n: 10 });
  });
});

describe("设置值合并与归一化", () => {
  const schema = normalizePluginSettingsSchema(RAW)!;

  it("保存的增量值覆盖默认值，越界/非法值被收敛，未知字段丢弃", () => {
    const values = normalizePluginSettingsValues(schema, {
      format: "nope",
      batchLimit: 100,
      autoWrite: "false",
      outputDir: "a-very-long-directory-name",
      ghost: true,
    });
    expect(values).toEqual({
      format: "markdown",
      batchLimit: 20,
      autoWrite: false,
      outputDir: "a-very-lon", // maxLength 10
    });
  });

  it("缺失字段使用默认值，非对象输入返回默认值", () => {
    expect(normalizePluginSettingsValues(schema, { format: "text" })).toEqual({
      format: "text",
      batchLimit: 6,
      autoWrite: true,
      outputDir: "outputs",
    });
    expect(normalizePluginSettingsValues(schema, null)).toEqual(
      defaultPluginSettingsValues(schema),
    );
  });
});
