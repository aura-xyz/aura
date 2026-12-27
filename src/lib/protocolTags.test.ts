import { describe, expect, it } from "vitest";
import { stripProtocolTags } from "./protocolTags";

describe("stripProtocolTags", () => {
  it("普通文本与数学式原样保留", () => {
    expect(stripProtocolTags("纯文本")).toBe("纯文本");
    expect(stripProtocolTags("1 < 2 且 3 > 2")).toBe("1 < 2 且 3 > 2");
    expect(stripProtocolTags("<kbd>Ctrl</kbd>")).toBe("<kbd>Ctrl</kbd>");
  });

  it("剥掉 answer 标签但保留内容", () => {
    const text = stripProtocolTags("<answer>最终结论</answer>");
    expect(text.trim()).toBe("最终结论");
    expect(text).not.toContain("answer");
  });

  it("大小写与标签内空白容错", () => {
    expect(stripProtocolTags("<ANSWER >正文</ answer>").trim()).toBe("正文");
    expect(stripProtocolTags("结果</ ANSWER>").trim()).toBe("结果");
  });

  it("裸闭合标签不展示", () => {
    expect(stripProtocolTags("正文</answer>")).not.toContain("answer");
  });

  it("工具、计划、思考块连同内容整体移除", () => {
    const raw =
      "开始处理。\n<tool>{\"name\":\"read_file\"}</tool>\n读取完成。\n<todo_plan>{\"todos\":[]}</todo_plan>\n结论";
    const text = stripProtocolTags(raw);
    expect(text).toContain("开始处理。");
    expect(text).toContain("读取完成。");
    expect(text).toContain("结论");
    expect(text).not.toContain("read_file");
    expect(text).not.toContain("todos");
  });

  it("未闭合的协议块整段丢弃", () => {
    const text = stripProtocolTags("正常文字\n<tool>{\"name\":\"read_fi");
    expect(text).toContain("正常文字");
    expect(text).not.toContain("read_fi");
  });

  it("尾部半截标签丢弃且不吞前文", () => {
    expect(stripProtocolTags("正常正文<answer")).toBe("正常正文");
    expect(stripProtocolTags("正常正文<ans")).toBe("正常正文");
    expect(stripProtocolTags("正常正文<")).toBe("正常正文");
  });

  it("多行思考块跨行移除", () => {
    const text = stripProtocolTags("前言\n<think>\n第一行\n第二行\n</think>\n正文");
    expect(text).toContain("前言");
    expect(text).toContain("正文");
    expect(text).not.toContain("第二行");
  });
});
