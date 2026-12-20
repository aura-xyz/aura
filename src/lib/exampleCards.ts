import type { SkillView } from "./api";

/**
 * 空状态示例卡片（v0.7.0）。
 *
 * 卡片内容**从内置技能列表动态生成**，不写死：
 * 后续加了新技能，卡片自动跟着变，不用改代码。
 *
 * 卡片同时承担**技能入口的分发职能**——点一下就把引导语填进输入框，
 * 用户改改就能发。
 */

/**
 * 最多展示几张卡片（v0.8.0 由 3 提到 6）。
 *
 * 双列网格下 6 张正好两行；再多就要滚动，开始界面反而变得难扫。
 */
export const MAX_CARDS = 6;

/** 一张示例卡片 */
export interface ExampleCard {
  /** 技能名 */
  name: string;
  /** 卡片标题（技能名） */
  title: string;
  /** 卡片副标题（技能说明，截断） */
  subtitle: string;
  /** 点击后填入输入框的引导语 */
  prompt: string;
}

/**
 * 数据层的兜底上限只防超长文本；常规说明不预先切断（旧版 40 字会在窄列里
 * 过早出现「触发场景：提…」）。真实两行截断交给 CSS `line-clamp-2`，
 * 列宽拉宽后能完整显示一行半以上再省略。
 */
const SUBTITLE_MAX = 96;

/** 引导语的模板。按技能名生成，用户一眼知道这条消息会做什么 */
function promptFor(name: string): string {
  return `用 ${name} 技能帮我`;
}

/**
 * Aura Work 空状态的办公技能卡（v0.9.0 第一阶段）。
 *
 * 与 Code 的「内置技能」不同：Work 固定为办公语义，不依赖技能安装状态，
 * 点击后把引导语填进输入框，用户补充细节即可发送。
 */
export const WORK_EXAMPLE_CARDS: ExampleCard[] = [
  {
    name: "文档总结",
    title: "文档总结",
    subtitle: "总结附上的文档，提炼核心要点与待办",
    prompt: "请总结我附上的文档，提炼核心要点与待办事项",
  },
  {
    name: "表格提取",
    title: "表格提取",
    subtitle: "从表格中提取关键数据并整理成 Markdown 表格",
    prompt: "请从附上的表格中提取关键数据，整理成 Markdown 表格",
  },
  {
    name: "邮件润色",
    title: "邮件润色",
    subtitle: "润色邮件表达，使语气更专业、简洁",
    prompt: "帮我润色下面这封邮件，使表达更专业、简洁：",
  },
  {
    name: "会议纪要",
    title: "会议纪要",
    subtitle: "把会议记录整理成结构化纪要与行动项",
    prompt: "请把下面这段会议记录整理成结构化会议纪要，列出决议与行动项：",
  },
  {
    name: "网页整理",
    title: "网页整理",
    subtitle: "把摘录的网页内容整理成要点与结论",
    prompt: "请把我摘录的网页内容整理成结构化要点与结论",
  },
  {
    name: "模板生成",
    title: "模板生成",
    subtitle: "生成可复用的 Markdown 办公模板",
    prompt: "请帮我生成一份可复用的 Markdown 模板，主题：",
  },
];

/**
 * 从技能列表生成示例卡片。
 *
 * 只取**内置**技能：内置技能是随包发布的，出厂即有、必定可用。
 * 市场/本地技能依赖用户自己装，出现在引导卡片里可能点不动。
 */
export function buildExampleCards(skills: SkillView[]): ExampleCard[] {
  const builtin = skills.filter(
    (s) => s.source === "builtin" && s.enabled && s.description,
  );
  return builtin.slice(0, MAX_CARDS).map((s) => ({
    name: s.name,
    title: s.name,
    subtitle: truncateDescription(s.description, SUBTITLE_MAX),
    prompt: promptFor(s.name),
  }));
}

/**
 * 截断说明时优先回退到自然断点（句读/空白），再清掉悬空的 `、` `_` 等符号；
 * 避免出现「…、」「…_」或半截英文单词。CSS 端仍有 line-clamp-2 兜底。
 */
const BREAK_CHARS = ["。", "；", "，", "、", " ", ",", ";", "."];

function truncateDescription(desc: string, max: number): string {
  const flat = desc.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  let cut = flat.slice(0, max);
  let boundary = -1;
  for (const ch of BREAK_CHARS) boundary = Math.max(boundary, cut.lastIndexOf(ch));
  if (boundary >= Math.floor(max * 0.6)) {
    cut = cut.slice(0, boundary);
  } else {
    // 没找到标点时至少别把英文单词/下划线词根从中间劈开
    cut = cut.replace(/[A-Za-z0-9_\-/\\]+$/, "");
  }
  cut = cut.replace(/[\s、，,;；:：_\-]+$/g, "").trim();
  return `${cut || flat.slice(0, max).trim()}…`;
}
