import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// WorkspaceSelect 走 Tauri dialog；用 hoisted 保证工厂里能引用桩本体。
// open 返回一个固定目录，模拟「用户选了 E:/dev/picked」。
const { openMock, saveMock } = vi.hoisted(() => ({
  openMock: vi.fn(async (): Promise<string | string[] | null> => "E:/dev/picked"),
  saveMock: vi.fn(async () => null as string | null),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock, save: saveMock }));

const { loadPromptsMock, getPromptMock } = vi.hoisted(() => ({
  loadPromptsMock: vi.fn(async () => [] as unknown[]),
  getPromptMock: vi.fn(async () => [{ role: "user", text: "展开后的提示词" }]),
}));
vi.mock("../lib/mcp", async () => {
  const actual = await vi.importActual<typeof import("../lib/mcp")>("../lib/mcp");
  return {
    ...actual,
    loadAllPrompts: loadPromptsMock,
    getPrompt: getPromptMock,
  };
});

import InputArea from "./InputArea";
import type { ModelInfo } from "../lib/api";
import type { Mode } from "../lib/mode";
import { loadInputDraft } from "../lib/draft";

function mount(overrides: Partial<Record<string, unknown>> = {}) {
  const props = {
    onSend: vi.fn(),
    onStop: vi.fn(),
    busy: false,
    models: [] as ModelInfo[],
    selectedModel: "",
    onModelChange: vi.fn(),
    mode: "chat" as Mode,
    onModeChange: vi.fn(),
    workspace: "E:/dev/aura",
    onWorkspaceChange: vi.fn(async () => {}),
    workspaceLocked: false,
    sessionId: "s1",
    // 组件测试固定走 textarea 路径：contenteditable 不响应 fireEvent.change
    markdownLive: false,
    lastUserMessage: undefined as string | undefined,
    ...overrides,
  };
  return { props, ...render(<InputArea {...props} />) };
}

beforeEach(() => {
  openMock.mockClear();
  localStorage.clear();
  loadPromptsMock.mockReset().mockResolvedValue([]);
  getPromptMock.mockReset().mockResolvedValue([
    { role: "user", text: "展开后的提示词" },
  ]);
});

describe("InputArea", () => {
  /// 未锁定时选择器照常工作：点它 → 菜单选「选择文件夹…」→ 弹目录选择 → 回传选中路径
  it("未锁定时可点击选择工作区", async () => {
    const { props } = mount();
    await userEvent.click(screen.getByRole("button", { name: /工作区/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /选择文件夹/ }));
    await waitFor(() => expect(openMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(props.onWorkspaceChange).toHaveBeenCalledWith("E:/dev/picked"),
    );
  });

  /// v0.9.0：底座条只放上下文（工作区），模型胶囊在主卡操作栏右侧。
  /// 两者语义分离、不再拼在同一段；工作区仍在输入容器内可点选。
  it("工作区位于底座条、模型位于主卡右侧，两者分层独立", async () => {
    mount({
      models: [
        {
          key: "m1",
          id: "m1",
          label: "某模型",
          provider: "p",
          provider_name: "厂商",
          context_limit: 100,
          pinned: true,
        },
      ] as ModelInfo[],
      selectedModel: "m1",
    });
    const ws = screen.getByRole("button", { name: /工作区/ });
    const model = screen.getByRole("button", { name: "选择模型" });
    const wsBar = ws.parentElement;
    const modelGroup = model.parentElement?.parentElement;
    // 底座条是 bg-subtle；模型组在主卡工具栏右侧，不是同一个容器
    expect(wsBar?.className).toContain("bg-subtle");
    expect(wsBar).not.toBe(modelGroup);
    // 工作区已绑定时显示的是目录名（aura），不是「选择工作区」
    expect(wsBar?.textContent).toContain("aura");
  });

  /// v0.6.0：首条消息发出后工作区锁定，按钮整体隐藏（不是置灰）——
  /// 没有「改」这个操作了。隐藏比禁用少一分「其实可以但被拦住」的暗示。
  it("首条消息发出后隐藏工作区选择按钮", async () => {
    await mount({ workspaceLocked: true });
    expect(screen.queryByRole("button", { name: /工作区/ })).toBeNull();
  });

  /// 锁定只收掉选择器，不能顺带挡住发送——那会让对话进行到一半发不出消息
  it("锁定后仍可正常发送消息", async () => {
    const { props } = mount({ workspaceLocked: true });
    await userEvent.type(screen.getByRole("textbox"), "继续改");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(props.onSend).toHaveBeenCalledWith("继续改");
  });

  /// 没定工作区就发不出去：后端拿不到执行目录。这条钉住禁用态，
  /// 防止重构时把守卫弄丢（模型会在错误目录里读写文件）。
  it("未选择工作区时发送键禁用", async () => {
    const { props } = mount({ workspace: "" });
    const send = screen.getByRole("button", { name: "请先选择工作区" });
    expect(send).toBeDisabled();
    await userEvent.type(screen.getByRole("textbox"), "hello");
    await userEvent.click(send);
    expect(props.onSend).not.toHaveBeenCalled();
  });

  /// Enter 发送、Shift+Enter 换行：既有契约，重构版式时不能弄丢
  it("Enter 发送，Shift+Enter 换行", async () => {
    const { props } = mount();
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "第一行");
    await userEvent.type(box, "{Shift>}{Enter}{/Shift}第二行");
    expect(props.onSend).not.toHaveBeenCalled();
    await userEvent.type(box, "{Enter}");
    expect(props.onSend).toHaveBeenCalledWith("第一行\n第二行");
  });

  /// 发送按钮状态：空输入中性灰且禁用，有输入变实心主色
  it("发送按钮空输入为中性灰，有输入后变实心主色", async () => {
    mount();
    const btn = screen.getByRole("button", { name: "发送" });
    expect(btn).toBeDisabled();
    expect(btn.className).toContain("bg-muted");
    await userEvent.type(screen.getByRole("textbox"), "你好");
    expect(btn).toBeEnabled();
    expect(btn.className).toContain("bg-primary-500");
  });

  /// 生成中点停止：停止按钮替换发送按钮，且带停止语义
  it("生成中显示停止按钮", async () => {
    const { props } = mount({ busy: true });
    await userEvent.click(screen.getByRole("button", { name: "停止生成" }));
    expect(props.onStop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
  });

  /// v0.6.3：输入框内容按会话隔离保存。此前是组件内 useState，
  /// 切换对话即丢——用户在几个对话间来回切时写了一半的话一去不回。
  it("切换会话时各自保留草稿", async () => {
    const a = mount({ sessionId: "s1" });
    await userEvent.type(screen.getByRole("textbox"), "给 s1 的话");
    a.unmount();

    const b = mount({ sessionId: "s2" });
    expect(screen.getByRole("textbox")).toHaveValue("");
    await userEvent.type(screen.getByRole("textbox"), "给 s2 的话");
    b.unmount();

    // 回到 s1：草稿应原样还在
    mount({ sessionId: "s1" });
    expect(screen.getByRole("textbox")).toHaveValue("给 s1 的话");
  });

  /// 发送后清空当前会话草稿，否则下次切回来又是已发送的内容
  it("发送后清空草稿", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "要发出去的话");
    await userEvent.type(box, "{Enter}");
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(loadInputDraft("s1")).toBe("");
  });

  /// 上方向键召回：仅在输入框为空时生效。非空时方向键要留给光标移动，
  /// 抢过来用户就无法编辑中间内容了。
  it("空输入框按上方向键召回上一条消息", async () => {
    mount({ lastUserMessage: "上次问的问题" });
    await userEvent.type(screen.getByRole("textbox"), "{ArrowUp}");
    expect(screen.getByRole("textbox")).toHaveValue("上次问的问题");
  });

  it("输入框非空时上方向键不抢光标", async () => {
    mount({ lastUserMessage: "上次问的问题" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "abc");
    await userEvent.type(box, "{ArrowUp}");
    expect(screen.getByRole("textbox")).toHaveValue("abc");
  });

  /// C25：前端估算是按字符折算的，与计费口径无关，显示得像精确值反而误导。
  /// 真实用量由 TurnUsagePanel 用后端 usage 展示。
  it("输入内容不再显示估算 token 数", async () => {
    mount({ sessionId: "s1" });
    expect(screen.queryByText(/tokens/)).toBeNull();

    await userEvent.type(screen.getByRole("textbox"), "hello 你好世界");
    expect(screen.queryByText(/tokens/)).toBeNull();
    // 统计行结构固定：右侧提示始终在，不会因为输入被挤走
    expect(screen.getByText(/Enter 发送/)).toBeInTheDocument();
  });

  /// 空状态首页隐藏统计行与快捷键提示（进对话后再显示）
  it("showStatus=false 时隐藏统计行与快捷键提示", () => {
    mount({ sessionId: "s1", showStatus: false });
    expect(screen.queryByText(/Enter 发送/)).toBeNull();
    expect(screen.queryByText(/轮/)).toBeNull();
  });
});

/**
 * @ 文件引用 / / 技能调用（v0.7.0）。
 *
 * 关键契约：**浮层开着时回车是「选中」，不是「发送」**。
 * 弄错这一步的后果很直接：用户想选个文件，结果把半句话发出去了。
 */
describe("InputArea 的 @ / 触发", () => {
  const { filesMock, skillsMock } = vi.hoisted(() => ({
    filesMock: vi.fn(async () => [
      { path: "src/store.tsx", name: "store.tsx", dir: "src" },
    ]),
    skillsMock: vi.fn(async () => [
      {
        name: "docx",
        description: "处理 Word 文档",
        version: "1",
        source: "builtin" as const,
        allowed_tools: [],
        enabled: true,
        dir: "",
        path: "",
      },
    ]),
  }));
  vi.mock("../lib/api", async () => {
    const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
    return {
      ...actual,
      listWorkspaceFiles: filesMock,
      listSkills: skillsMock,
    };
  });

  beforeEach(() => {
    filesMock.mockClear();
    skillsMock.mockClear();
    saveMock.mockClear();
  });

  it("打 @ 后浮层出现在输入框上方并列出文件", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "@");

    expect(await screen.findByText("store.tsx")).toBeInTheDocument();
    // 浮层在输入卡片之前（DOM 顺序上「上方」）
    const menu = screen.getByRole("listbox", { name: "文件引用" });
    const card = box.closest("div.rounded-card");
    expect(
      menu.compareDocumentPosition(card!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("选中文件后把路径插入输入框", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "@");
    await userEvent.click(await screen.findByText("store.tsx"));
    expect(box).toHaveValue("@<src/store.tsx> ");
  });

  it("浮层开着时回车是选中而不是发送", async () => {
    const { props } = mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "@");
    await screen.findByText("store.tsx");
    await userEvent.type(box, "{Enter}");
    expect(props.onSend).not.toHaveBeenCalled();
    expect(box).toHaveValue("@<src/store.tsx> ");
  });

  /// v0.8.0：`/` 变成命令入口，不再直接列技能。这是与旧行为最关键的差别，
  /// 弄反了用户打 `/` 会看到一堆技能名，指令功能等于不存在。
  it("打 / 列出 5 根命令，而不是技能列表", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/");
    expect(await screen.findByText("/skill")).toBeInTheDocument();
    expect(screen.getByText("/goal")).toBeInTheDocument();
    expect(screen.getByText("/model")).toBeInTheDocument();
    expect(screen.getByText("/mode")).toBeInTheDocument();
    expect(screen.getByText("/export")).toBeInTheDocument();
    expect(screen.queryByText("docx")).toBeNull();
  });

  it("/skill 才进入技能菜单，鼠标点选后插入技能名", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/skill");
    expect(await screen.findByText("/docx")).toBeInTheDocument();
    await userEvent.click(screen.getByText("/docx"));
    expect(box).toHaveValue("/docx ");
  });

  it("加号按钮打开与 / 相同的命令面板，且可用鼠标点选", async () => {
    mount({ sessionId: "s1" });
    await userEvent.click(screen.getByRole("button", { name: "插入命令" }));
    expect(await screen.findByText("/goal")).toBeInTheDocument();
    await userEvent.click(screen.getByText("/goal"));
    expect(screen.getByLabelText("给模型设定一个长期目标")).toBeInTheDocument();
  });

  /// C24：输入框不再劫持 Tab（WCAG 2.1.2 无键盘陷阱），
  /// 焦点可以用 Tab 移出输入框，模式切换改由 App 的 Ctrl+Shift+M 负责。
  it("Tab 不再切模式，也不会把消息发出去", async () => {
    const { props } = mount({ sessionId: "s1", mode: "chat" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "hello{Tab}");
    expect(props.onModeChange).not.toHaveBeenCalled();
    expect(props.onSend).not.toHaveBeenCalled();
    expect(box).toHaveValue("hello");
  });

  it("底部提示精简为发送/换行，切模式组合键收进 title", () => {
    mount({ sessionId: "s1" });
    const hint = screen.getByText(/Enter 发送/);
    expect(hint.textContent).toContain("Shift+Enter 换行");
    expect(hint).toHaveAttribute("title", expect.stringContaining("Ctrl+Shift+M"));
    expect(screen.queryByText(/Tab 切模式/)).toBeNull();
  });

  /// 实测反馈「/model 没有正常触发模型选择列表」：收藏为空时二级面板
  /// 一条都没有，看起来就像命令没生效。回退到全部模型后必须能列出来。
  it("/model 在未收藏任何模型时仍列出可用模型", async () => {
    mount({
      sessionId: "s1",
      models: [
        {
          key: "p:a",
          id: "a",
          label: "模型甲",
          provider: "p",
          provider_name: "厂商",
          context_limit: 100,
          pinned: false,
        },
      ],
    });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/model");
    expect(await screen.findByText("模型甲")).toBeInTheDocument();
  });

  it("/model 面板列已收藏模型，点选后清掉触发词", async () => {
    const onModelChange = vi.fn();
    mount({
      sessionId: "s1",
      onModelChange,
      models: [
        {
          key: "p:a",
          id: "a",
          label: "模型甲",
          provider: "p",
          provider_name: "厂商",
          context_limit: 100,
          pinned: true,
        },
      ],
    });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/model");
    await userEvent.click(await screen.findByText("模型甲"));
    expect(onModelChange).toHaveBeenCalledWith("p:a");
    expect(box).toHaveValue("");
  });

  /// 浮层与输入卡片的宽度约束必须一致（都是 mx-auto + max-w-4xl）。
  /// 不一致时两者左右边界对不上，看着像两个不同的层。
  it("浮层宽度与输入框一致", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "@");
    const menu = await screen.findByRole("listbox", { name: "文件引用" });
    const card = box.closest("div.rounded-card")!;
    const widthOf = (el: Element) => (el.className.match(/max-w-\S+/) ?? [])[0] ?? "";
    expect(widthOf(menu)).not.toBe("");
    expect(widthOf(menu)).toBe(widthOf(card));
  });

  it("Esc 关闭浮层，不影响已输入的文字", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "@");
    await screen.findByText("store.tsx");
    await userEvent.type(box, "{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box).toHaveValue("@");
  });

  // v0.8.1 P10：焦点始终留在输入框，读屏要靠 aria-activedescendant
  // 才知道「当前高亮的是哪一项」。
  it("浮层打开时输入框声明 listbox 关系与当前活动项", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    expect(box).not.toHaveAttribute("aria-expanded");
    await userEvent.type(box, "@");
    await screen.findByText("store.tsx");

    expect(box).toHaveAttribute("aria-haspopup", "listbox");
    expect(box).toHaveAttribute("aria-expanded", "true");
    expect(box).toHaveAttribute("aria-controls", "aura-mention-listbox");
    expect(box).toHaveAttribute(
      "aria-activedescendant",
      "aura-mention-listbox-option-0",
    );
    expect(screen.getByRole("listbox", { name: "文件引用" })).toHaveAttribute(
      "aria-activedescendant",
      "aura-mention-listbox-option-0",
    );
  });

  it("PageDown / PageUp 翻页并同步活动项", async () => {
    filesMock.mockResolvedValueOnce(
      Array.from({ length: 12 }, (_, i) => ({
        path: `src/f${i}.ts`,
        name: `f${i}.ts`,
        dir: "src",
      })),
    );
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "@");
    await screen.findByText("f0.ts");

    expect(box).toHaveAttribute(
      "aria-activedescendant",
      "aura-mention-listbox-option-0",
    );
    fireEvent.keyDown(box, { key: "PageDown" });
    expect(box).toHaveAttribute(
      "aria-activedescendant",
      "aura-mention-listbox-option-8",
    );
    fireEvent.keyDown(box, { key: "PageUp" });
    expect(box).toHaveAttribute(
      "aria-activedescendant",
      "aura-mention-listbox-option-0",
    );
  });

  it("Tab 选中当前候选，但不吞掉焦点移动", async () => {
    const { props } = mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "@");
    await screen.findByText("store.tsx");

    // fireEvent 返回 false 表示有人 preventDefault；这里必须为 true
    const notCancelled = fireEvent.keyDown(box, { key: "Tab" });
    expect(notCancelled).toBe(true);
    expect(box).toHaveValue("@<src/store.tsx> ");
    expect(props.onSend).not.toHaveBeenCalled();
  });
});

describe("InputArea 命令面板交互（v0.9.0）", () => {
  it("加号打开后焦点在输入框，输入过滤命令，点击执行后收起并清空过滤词", async () => {
    const onModeChange = vi.fn();
    mount({ sessionId: "s1", onModeChange, mode: "chat" });
    await userEvent.click(screen.getByRole("button", { name: "插入命令" }));
    const box = screen.getByRole("textbox");
    expect(box).toHaveFocus();
    expect(await screen.findByText("/skill")).toBeInTheDocument();

    const listbox = screen.getByRole("listbox", { name: "命令" });
    expect(listbox.className).toContain("rounded-lg");
    expect(listbox.className).toContain("border-subtle");
    expect(listbox.className).toContain("shadow-md");
    expect(listbox.className).not.toContain("shadow-lg");

    await userEvent.type(box, "mode");
    expect(screen.queryByText("/skill")).toBeNull();
    expect(await screen.findByText("/mode")).toBeInTheDocument();
    await userEvent.click(screen.getByText("/mode"));

    expect(await screen.findByRole("option", { name: /Build/ })).toBeInTheDocument();
    // 过滤词不能留在输入框里
    expect(box).toHaveValue("");
    await userEvent.click(screen.getByRole("option", { name: /Build/ }));
    expect(onModeChange).toHaveBeenCalledWith("build");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box).toHaveValue("");
  });

  it("点击面板外部空白处立即收起", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/");
    expect(await screen.findByText("/skill")).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByText("/skill")).toBeNull();
  });

  it("Esc 关闭面板", async () => {
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/");
    expect(await screen.findByText("/skill")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByText("/skill")).toBeNull();
  });
});

describe("InputArea 的 MCP 提示词（M2-06）", () => {
  const noArgs = {
    server_id: 3,
    server_name: "fs",
    name: "review",
    description: "代码评审",
    arguments: [],
  };

  it("/ 面板列出提示词，选中后把展开内容插入输入框", async () => {
    loadPromptsMock.mockResolvedValueOnce([noArgs]);
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/");

    await userEvent.click(await screen.findByText("mcp:fs/review"));
    await waitFor(() => expect(box).toHaveValue("展开后的提示词"));
    expect(getPromptMock).toHaveBeenCalledWith(3, "review", {}, "s1");
  });

  it("带必填参数的提示词先弹参数表单，不直接展开", async () => {
    loadPromptsMock.mockResolvedValueOnce([
      {
        ...noArgs,
        arguments: [{ name: "path", description: "路径", required: true }],
      },
    ]);
    mount({ sessionId: "s1" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/");
    await userEvent.click(await screen.findByText("mcp:fs/review"));

    expect(screen.getByTestId("mcp-prompt-dialog")).toBeInTheDocument();
    expect(getPromptMock).not.toHaveBeenCalled();
  });
});

describe("InputArea（Aura Work 办公模式）", () => {
  it("隐藏 Chat/Plan/Build 分段，placeholder 改为办公语义，+ 改为添加文档", async () => {
    openMock.mockResolvedValueOnce(["E:/docs/plan.docx", "E:/docs/pic.png"]);
    const onAdd = vi.fn();
    mount({ appMode: "work", onAddDocuments: onAdd });

    expect(screen.queryByRole("tablist", { name: "会话模式" })).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByRole("textbox")).toHaveAttribute(
      "placeholder",
      "拖入文档或输入办公任务...",
    );
    expect(screen.queryByRole("button", { name: "插入命令" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "添加文档" }));
    expect(openMock).toHaveBeenCalledWith(
      expect.objectContaining({
        multiple: true,
        filters: [
          {
            name: "文档",
            extensions: expect.arrayContaining(["txt", "md", "docx", "xlsx", "pdf"]),
          },
        ],
      }),
    );
    expect(onAdd).toHaveBeenCalledWith(["E:/docs/plan.docx"]);
  });

  it("文档附件条展示解析中/失败/已解析状态并支持移除，解析中禁止发送", async () => {
    const onRemove = vi.fn();
    mount({
      appMode: "work",
      onRemoveDocument: onRemove,
      docAttachments: [
        { id: "d1", path: "E:/a/plan.docx", name: "plan.docx", status: "ready", kind: "docx", size: 2048, text: "正文" },
        { id: "d2", path: "E:/a/sheet.xlsx", name: "sheet.xlsx", status: "parsing" },
        { id: "d3", path: "E:/a/broken.pdf", name: "broken.pdf", status: "error", error: "PDF 解析失败" },
      ],
    });
    expect(screen.getByLabelText("文档附件")).toBeInTheDocument();
    expect(screen.getByText("plan.docx")).toBeInTheDocument();
    expect(screen.getByText("Word · 2.0 KB")).toBeInTheDocument();
    expect(screen.getByText("解析中…")).toBeInTheDocument();
    expect(screen.getByText("解析失败")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "移除文档 sheet.xlsx" }));
    expect(onRemove).toHaveBeenCalledWith("d2");
  });

  it("发送时把已解析文档上下文拼进消息并清空附件", async () => {
    const onSubmit = vi.fn();
    const onSend = vi.fn();
    const onClear = vi.fn();
    mount({
      appMode: "work",
      docAttachments: [
        { id: "d1", path: "E:/a/plan.docx", name: "plan.docx", status: "ready", kind: "docx", size: 2048, text: "文档正文内容" },
      ],
      onSubmit,
      onSend,
      onClearDocuments: onClear,
    });
    await userEvent.type(screen.getByRole("textbox"), "提炼要点");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const sent = onSubmit.mock.calls[0][0] as string;
    expect(sent).toContain("【文档附件 1/1：plan.docx（Word）】");
    expect(sent).toContain("文档正文内容");
    expect(sent).toContain("用户的问题：\n提炼要点");
    expect(onClear).toHaveBeenCalled();
  });

  it("Work 的 / 根命令保留 skill，过滤 mode 与 MCP 提示词", async () => {
    loadPromptsMock.mockResolvedValueOnce([
      {
        server_id: 3,
        server_name: "fs",
        name: "review",
        description: "代码评审",
        arguments: [],
      },
    ]);
    mount({ appMode: "work" });
    await userEvent.type(screen.getByRole("textbox"), "/");
    expect(await screen.findByText("/skill")).toBeInTheDocument();
    expect(screen.queryByText("/mode")).toBeNull();
    expect(screen.queryByText("mcp:fs/review")).toBeNull();
    expect(screen.getByText("/model")).toBeInTheDocument();
    expect(screen.getByText("/export")).toBeInTheDocument();
  });

  it("Work 的 /skill 进入技能菜单并插入技能名", async () => {
    mount({ appMode: "work" });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "/skill");
    expect(await screen.findByText("/docx")).toBeInTheDocument();
    await userEvent.click(screen.getByText("/docx"));
    expect(box).toHaveValue("/docx ");
  });

  it("Code 模式忽略传入的文档附件：不展示附件条、不注入正文、不因附件启用发送", async () => {
    const onSend = vi.fn();
    mount({
      appMode: "code",
      onSend,
      docAttachments: [
        {
          id: "d1",
          path: "E:/a/plan.docx",
          name: "plan.docx",
          status: "ready",
          kind: "docx",
          size: 1024,
          text: "不应注入的办公文档正文",
        },
      ],
    });
    expect(screen.queryByLabelText("文档附件")).toBeNull();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();

    await userEvent.type(screen.getByRole("textbox"), "普通提问");
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith("普通提问");
    const sent = onSend.mock.calls[0][0] as string;
    expect(sent).not.toContain("文档附件");
    expect(sent).not.toContain("不应注入的办公文档正文");
  });
});

describe("示例卡片提示词填入", () => {
  const prompt = "请总结我附上的文档，提炼核心要点与待办事项";

  it("重复点击同一示例不重复追加，不同示例用空行分隔且可撤销", async () => {
    const { props, rerender } = mount({
      appMode: "code",
      inputInsert: { text: prompt, id: 1, kind: "example" },
    } as Partial<Record<string, unknown>>);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe(prompt));
    expect(screen.getByTestId("example-prompt-hint")).toBeTruthy();

    // 再次点击同一张卡：忽略，不叠成一长串
    rerender(
      <InputArea
        {...props}
        inputInsert={{ text: prompt, id: 2, kind: "example" }}
      /> as never,
    );
    expect(input.value).toBe(prompt);

    // 点另一张卡：空行分隔追加
    rerender(
      <InputArea
        {...props}
        inputInsert={{ text: "帮我润色下面这封邮件", id: 3, kind: "example" }}
      /> as never,
    );
    expect(input.value).toBe(`${prompt}\n\n帮我润色下面这封邮件`);

    // 撤销恢复填入前内容（此时为第一次填入的提示词）
    await userEvent.click(screen.getByRole("button", { name: "撤销" }));
    expect(input.value).toBe(prompt);
    expect(screen.queryByTestId("example-prompt-hint")).toBeNull();
  });

  it("清空按钮一键清空输入框", async () => {
    mount({
      inputInsert: { text: prompt, id: 1, kind: "example" },
    } as Partial<Record<string, unknown>>);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe(prompt));
    await userEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(input.value).toBe("");
    expect(screen.queryByTestId("example-prompt-hint")).toBeNull();
  });

  it("已有草稿时合理分隔追加；切换 Code/Work 模式清除对方示例提示词", async () => {
    const { props, rerender } = mount({ appMode: "code" });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    await userEvent.type(input, "我自己的草稿");
    rerender(
      <InputArea
        {...props}
        appMode="code"
        inputInsert={{ text: prompt, id: 1, kind: "example" }}
      /> as never,
    );
    expect(input.value).toBe(`我自己的草稿\n\n${prompt}`);

    // 再点另一张示例卡，同样用空行分隔
    rerender(
      <InputArea
        {...props}
        appMode="code"
        inputInsert={{ text: "帮我润色下面这封邮件", id: 2, kind: "example" }}
      /> as never,
    );
    expect(input.value).toBe(
      `我自己的草稿\n\n${prompt}\n\n帮我润色下面这封邮件`,
    );

    // 切到 Work：两段 Code 示例提示词全部清理，用户草稿保留
    rerender(
      <InputArea
        {...props}
        appMode="work"
        inputInsert={{ text: "帮我润色下面这封邮件", id: 2, kind: "example" }}
      /> as never,
    );
    expect(input.value).toBe("我自己的草稿");
  });
});
