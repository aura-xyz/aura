import type { SkillView } from "./api";
import type { AppMode } from "./appMode";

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
 * 卡片副标题上限：约两行 13px 中文（卡片列宽约 240px）。
 * 控制在数据层先把长描述收干净，避免 CSS 两行 clamp 在词中间硬切
 * （如「触发场景：提…」「加水…」）。CSS 仍保留 line-clamp 作兜底。
 */
const SUBTITLE_MAX = 34;

/** 内置技能描述常在用途句后拼接「触发场景：…」，卡片只展示用途句。 */
const TRIGGER_MARKER = /触发场景\s*[:：]/;
/** 第一个完整句（句号 / 感叹号 / 问号结尾）。 */
const FIRST_SENTENCE = /^([\s\S]+?[。！？])/;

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
/** 内置办公技能：只在 Aura Work 展示为推荐卡，Code 空状态不出现。 */
export const OFFICE_BUILTIN_SKILLS: readonly string[] = [
  "doc-summary",
  "sheet-extract",
  "email-polish",
  "meeting-notes",
  "office-template",
];

export function buildExampleCards(
  skills: SkillView[],
  appMode: AppMode = "code",
): ExampleCard[] {
  const builtin = skills.filter(
    (s) =>
      s.source === "builtin" &&
      s.enabled &&
      s.description &&
      !(appMode === "code" && OFFICE_BUILTIN_SKILLS.includes(s.name)),
  );
  return builtin.slice(0, MAX_CARDS).map((s) => ({
    name: s.name,
    title: s.name,
    subtitle: summarizeDescription(s.description),
    prompt: promptFor(s.name),
  }));
}

/**
 * 卡片副标题整理：
 * 1. 去掉「触发场景：」及其后的触发条件长尾（只保留用途句）；
 * 2. 只取第一个完整句，避免把「包括…/加水印/…」这类长枚举带进卡片；
 * 3. 仍超长时在自然断点截断并加省略号，去掉末尾悬空标点。
 */
function summarizeDescription(raw: string): string {
  let text = raw.replace(/\s+/g, " ").trim();
  const trigger = text.search(TRIGGER_MARKER);
  if (trigger > 0) {
    text = text.slice(0, trigger).trim();
  } else if (trigger === 0) {
    text = text.replace(/^触发场景\s*[:：]\s*/, "").trim();
  }
  const sentence = FIRST_SENTENCE.exec(text);
  if (sentence?.[1]?.trim()) {
    text = sentence[1].trim();
  }
  // 非句末悬空标点直接清掉，避免「…、」「…，」结尾
  text = text.replace(/[、，,；;：:]+$/g, "").trim();
  return truncateDescription(text, SUBTITLE_MAX);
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
  if (boundary >= Math.floor(max * 0.55)) {
    cut = cut.slice(0, boundary);
  } else {
    // 没找到标点时至少别把英文单词/下划线词根从中间劈开
    cut = cut.replace(/[A-Za-z0-9_\-/\\]+$/, "");
  }
  cut = cut.replace(/[\s、，,;；:：_\-]+$/g, "").trim();
  return `${cut || flat.slice(0, max).trim()}…`;
}
