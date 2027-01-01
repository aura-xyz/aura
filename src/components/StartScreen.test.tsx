import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillView } from "../lib/api";

/**
 * 开始界面（v0.7.0）。
 *
 * 顺序契约：**图标 + 标题 → 输入框 → 示例内容**，整体居中成一块。
 * 此前标题在消息区、输入框钉在窗口最底，两块离得很远。
 */
const { skillsMock } = vi.hoisted(() => ({
  skillsMock: vi.fn(async (): Promise<SkillView[]> => []),
}));
vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, listSkills: skillsMock };
});

import StartScreen from "./StartScreen";
import { resetProfileForTests } from "../lib/profile";

beforeEach(() => {
  skillsMock.mockReset();
  skillsMock.mockResolvedValue([]);
  localStorage.removeItem("aura.profile.v1");
  resetProfileForTests();
});

describe("StartScreen", () => {
  it("标题在输入框上方", async () => {
    render(
      <StartScreen onPick={() => {}}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    const title = screen.getByText("Aura");
    const box = screen.getByRole("textbox");
    // DOM 顺序：标题在输入框之前
    expect(
      title.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("有内置技能时显示示例卡片，点一下把引导语交给上层", async () => {
    skillsMock.mockResolvedValue([
      {
        name: "docx",
        description: "处理 Word 文档",
        version: "1",
        source: "builtin",
        allowed_tools: [],
        enabled: true,
        dir: "",
        path: "",
      },
    ]);
    const onPick = vi.fn();
    render(
      <StartScreen onPick={onPick}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    const card = await screen.findByText("docx");
    await userEvent.click(card);
    expect(onPick).toHaveBeenCalledWith("用 docx 技能帮我");
  });

  it("没有技能时不显示卡片区，也不报错", async () => {
    render(
      <StartScreen onPick={() => {}}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Aura")).toBeInTheDocument();
  });

  /// A7：把「打开应用 → 找到昨天那个会话」这条高频路径压成一次点击。
  it("给了最近会话时显示继续上次胶囊，点击回到该会话", async () => {
    const onOpen = vi.fn();
    render(
      <StartScreen
        onPick={() => {}}
        recentSession={{ title: "修 bug 的那次", onOpen }}
      >
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    const pill = screen.getByRole("button", { name: /继续上次/ });
    expect(pill).toHaveTextContent("修 bug 的那次");
    expect(pill.className).toContain("rounded-full");
    expect(pill.className).toContain("border-subtle");
    // 只有标题那一段截断，标签「继续上次」不缩
    const title = screen.getByText("修 bug 的那次");
    expect(title.className).toContain("truncate");
    expect(title.className).toContain("max-w-70");
    // hover 展示完整标题（截断后仍可读全）
    expect(pill).toHaveAttribute("title", "修 bug 的那次");
    expect(pill.className).toContain("h-8");
    await userEvent.click(pill);
    expect(onOpen).toHaveBeenCalled();
  });

  it("首页标题保持简洁：无标语/说明 tooltip，也无模型徽章", () => {
    render(
      <StartScreen onPick={() => {}}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    expect(screen.getByText("Aura")).toBeInTheDocument();
    expect(screen.queryByText("Minimal surface. Maximum logic.")).toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(screen.queryByRole("img", { name: "查看说明" })).toBeNull();
    expect(screen.getByText("Hi，Aura 用户")).toBeInTheDocument();
  });

  /// v0.9.0：示例卡最多 6 张，3 列等宽网格；线性图标替代单字母方块，
  /// 卡片走 border-subtle + radius-lg，不再有旧版顶部品牌色弧线。
  it("示例卡最多 6 张、3 列网格、线性图标且无顶部蓝弧线", async () => {
    const skills = Array.from({ length: 8 }, (_, i) => ({
      name: `skill-${i}`,
      description: "说明",
      version: "1",
      source: "builtin" as const,
      allowed_tools: [],
      enabled: true,
      dir: "",
      path: "",
    }));
    skillsMock.mockResolvedValue(skills);
    render(
      <StartScreen onPick={() => {}}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    const first = await screen.findByText("skill-0");
    const card = first.closest("button") as HTMLElement;
    expect(card.className).toContain("border-subtle");
    expect(card.className).not.toContain("border-t-brand");
    expect(card.className).toContain("rounded-lg");
    expect(card.querySelector("svg")).not.toBeNull();
    expect(card.textContent).not.toContain("S");
    expect(card.textContent).toContain("skill-0");
    const grid = card.parentElement as HTMLElement;
    expect(grid.className).toContain("grid-cols-3");
    expect(grid.className).toContain("gap-3");
    expect(screen.queryByText("skill-6")).toBeNull();
  });

  it("Work 模式使用简洁标题与六张办公技能卡，不加载内置技能", async () => {
    const onPick = vi.fn();
    render(
      <StartScreen appMode="work" onPick={onPick}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    expect(
      screen.queryByText("本地优先的桌面 AI 助理，帮你处理文档、表格与日常任务。"),
    ).toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
    for (const title of [
      "文档总结",
      "表格提取",
      "邮件润色",
      "会议纪要",
      "网页整理",
      "模板生成",
    ]) {
      expect(screen.getByText(title)).toBeInTheDocument();
    }
    expect(skillsMock).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText("文档总结").closest("button")!);
    expect(onPick).toHaveBeenCalledWith("请总结我附上的文档，提炼核心要点与待办事项");

    // 空状态整页不得出现 Code 语义词汇
    const bodyText = document.body.textContent ?? "";
    expect(bodyText).not.toMatch(/代码|终端|Git|编译|调试|仓库/);
  });

  it("Code 模式空状态保持原有标题与示例卡路径，无标题旁 tooltip", async () => {
    render(
      <StartScreen appMode="code" onPick={() => {}}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    expect(screen.getByText("Aura")).toBeInTheDocument();
    expect(screen.queryByText("Minimal surface. Maximum logic.")).toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(
      screen.queryByText("本地优先的桌面 AI 助理，帮你处理文档、表格与日常任务。"),
    ).toBeNull();
    expect(screen.queryByText("文档总结")).toBeNull();
    expect(skillsMock).toHaveBeenCalledTimes(1);
  });
  /// 空状态问候用本地昵称（不进任何请求）；默认「Aura 用户」，可随资料变化
  it("空状态问候显示本地昵称", async () => {
    const { unmount } = render(
      <StartScreen onPick={() => {}}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    expect(screen.getByText("Hi，Aura 用户")).toBeTruthy();
    unmount();

    localStorage.setItem(
      "aura.profile.v1",
      JSON.stringify({ nickname: "小明", avatar: null }),
    );
    resetProfileForTests();
    render(
      <StartScreen onPick={() => {}}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    expect(screen.getByText("Hi，小明")).toBeTruthy();
  });
});

describe("StartScreen Code 模式办公卡片过滤", () => {
  it("Code 模式空状态过滤内置办公技能卡片，不显示办公推荐", async () => {
    skillsMock.mockResolvedValue([
      {
        name: "doc-summary",
        description: "总结办公文档",
        version: "1",
        source: "builtin",
        allowed_tools: [],
        enabled: true,
        dir: "",
        path: "",
      },
      {
        name: "email-polish",
        description: "润色邮件",
        version: "1",
        source: "builtin",
        allowed_tools: [],
        enabled: true,
        dir: "",
        path: "",
      },
      {
        name: "docx",
        description: "生成 Word 文档",
        version: "1",
        source: "builtin",
        allowed_tools: [],
        enabled: true,
        dir: "",
        path: "",
      },
    ]);
    render(
      <StartScreen appMode="code" onPick={() => {}}>
        <textarea aria-label="输入" />
      </StartScreen>,
    );
    expect(await screen.findByText("docx")).toBeInTheDocument();
    expect(screen.queryByText("doc-summary")).toBeNull();
    expect(screen.queryByText("email-polish")).toBeNull();
  });
});
