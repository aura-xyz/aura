import { describe, expect, it } from "vitest";
import { modelCaption, modelRowInfo } from "./modelDisplay";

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


describe("modelRowInfo 收藏模型行", () => {
  it("本地路径拆成模型名、量化标签与单条次级路径", () => {
    const path = "E:////Models////Qwen3-8B-Q4_K_M.gguf";
    expect(modelRowInfo(path, path)).toEqual({
      name: "Qwen3-8B",
      quant: "Q4_K_M",
      secondary: path,
    });
  });

  it("普通厂商模型显示名称与次级 ID", () => {
    expect(modelRowInfo("DeepSeek V3", "deepseek-chat")).toEqual({
      name: "DeepSeek V3",
      quant: "",
      secondary: "deepseek-chat",
    });
  });

  it("label 与 id 相同不要重复副标题", () => {
    expect(modelRowInfo("qwen3:8b", "qwen3:8b")).toEqual({
      name: "qwen3:8b",
      quant: "",
      secondary: null,
    });
  });
});
