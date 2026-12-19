import { describe, expect, it } from "vitest";
import { modelCaption } from "./modelDisplay";

describe("modelCaption 模型标题去重", () => {
  it("label 与 id 相同只保留一份", () => {
    expect(modelCaption("qwen3:8b", "qwen3:8b")).toEqual({
      primary: "qwen3:8b",
      secondary: null,
    });
  });

  it("本地模型路径与 id 重复时只保留一条主路径", () => {
    const path = "E:\\Models\\Qwen3-8B-Q4_K_M.gguf";
    expect(modelCaption(path, path)).toEqual({ primary: path, secondary: null });
    expect(modelCaption(path, "Qwen3-8B-Q4_K_M.gguf")).toEqual({
      primary: path,
      secondary: null,
    });
    expect(modelCaption("Qwen3-8B-Q4_K_M.gguf", path)).toEqual({
      primary: path,
      secondary: null,
    });
  });

  it("不同名字正常显示主标题与等宽副标题", () => {
    expect(modelCaption("DeepSeek V3", "deepseek-chat")).toEqual({
      primary: "DeepSeek V3",
      secondary: "deepseek-chat",
    });
  });

  it("label 为空时回退到 id", () => {
    expect(modelCaption("", "gpt-4o")).toEqual({
      primary: "gpt-4o",
      secondary: null,
    });
  });
});
