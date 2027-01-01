import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listOpenApps: vi.fn(),
  openInApp: vi.fn(),
}));

vi.mock("../lib/api", () => ({
  listOpenApps: mocks.listOpenApps,
  openInApp: mocks.openInApp,
}));

import OpenInMenu from "./OpenInMenu";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.listOpenApps.mockImplementation(async (mode?: string) =>
    mode === "work"
      ? [
          { id: "explorer", name: "文件资源管理器" },
          { id: "system", name: "系统默认应用" },
          { id: "word", name: "Word" },
          { id: "wps", name: "WPS Office" },
        ]
      : [
          { id: "explorer", name: "文件资源管理器" },
          { id: "system", name: "系统默认应用" },
          { id: "vscode", name: "VS Code" },
          { id: "rider", name: "Rider" },
        ],
  );
  mocks.openInApp.mockResolvedValue(undefined);
});

async function mount(workspace = "E:/work/aura") {
  render(<OpenInMenu sessionId="s1" workspace={workspace} />);
  const main = screen.getByRole("button", { name: /用 .* 打开|在…中打开/ });
  await waitFor(() => expect(main).not.toBeDisabled());
  return main;
}

describe("在…中打开（拆分按钮）", () => {
  it("左半边直接用默认应用打开，不弹菜单", async () => {
    const main = await mount();
    fireEvent.click(main);
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() =>
      expect(mocks.openInApp).toHaveBeenCalledWith("explorer", "s1"),
    );
  });

  it("右半边才展开菜单，默认项带标记且按会话打开", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "选择打开方式" }));
    const items = screen.getAllByRole("menuitem");
    // 抓语义而不是拼接措辞：默认项必须在第一位且带「默认」标记
    expect(items[0].textContent).toContain("文件资源管理器");
    expect(items[0].textContent).toContain("默认");

    fireEvent.click(screen.getByRole("menuitem", { name: /VS Code/ }));
    await waitFor(() =>
      expect(mocks.openInApp).toHaveBeenCalledWith("vscode", "s1"),
    );
  });

  it("记住上次选择，之后左半边直接打开它", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "选择打开方式" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Rider/ }));
    await waitFor(() =>
      expect(mocks.openInApp).toHaveBeenCalledWith("rider", "s1"),
    );

    // 重新挂载，模拟下次启动；清掉调用记录避免上一次的 rider 误判通过
    cleanup();
    mocks.openInApp.mockClear();
    const main = await mount();
    expect(main).toHaveAccessibleName("用 Rider 打开");
    fireEvent.click(main);
    await waitFor(() =>
      expect(mocks.openInApp).toHaveBeenCalledWith("rider", "s1"),
    );
  });

  it("菜单走 portal 的 fixed 定位，不会挂在右上角被窗口裁掉", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "选择打开方式" }));
    const menu = screen.getByRole("menu");
    expect(menu.style.position).toBe("fixed");
    expect(menu.parentElement).toBe(document.body);
    expect(menu.className).toContain("overflow-y-auto");
    expect(menu.className).toContain("max-h-");
  });

  it("未选工作区时按钮禁用，且不会打开任何应用", async () => {
    render(<OpenInMenu sessionId="s1" workspace="" />);
    await waitFor(() => expect(mocks.listOpenApps).toHaveBeenCalled());
    const main = screen.getByRole("button", { name: /用 .* 打开|在…中打开/ });
    expect(main).toBeDisabled();
    fireEvent.click(main);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(mocks.openInApp).not.toHaveBeenCalled();
  });

  it("打开失败给出可见提示", async () => {
    mocks.openInApp.mockRejectedValueOnce("工作区目录不存在");
    const main = await mount();
    fireEvent.click(main);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("工作区目录不存在"),
    );
  });

  it("Code 模式传入 code 拉取列表，支持菜单内刷新探测且不关闭菜单", async () => {
    await mount();
    expect(mocks.listOpenApps).toHaveBeenCalledWith("code");
    fireEvent.click(screen.getByRole("button", { name: "选择打开方式" }));
    expect(screen.getByRole("menuitem", { name: /系统默认应用/ })).toBeTruthy();

    mocks.listOpenApps.mockImplementationOnce(async () => [
      { id: "explorer", name: "文件资源管理器" },
      { id: "cursor", name: "Cursor" },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "刷新应用列表" }));
    expect(await screen.findByRole("menuitem", { name: /Cursor/ })).toBeTruthy();
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(mocks.listOpenApps).toHaveBeenLastCalledWith("code");
  });

  it("Work 模式展示独立办公列表，不混入 Code 的 IDE，且默认与最近选择分开记忆", async () => {
    // 先在 Code 选 Rider 作为默认
    await mount("E:/work/aura");
    fireEvent.click(screen.getByRole("button", { name: "选择打开方式" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Rider/ }));
    await waitFor(() =>
      expect(mocks.openInApp).toHaveBeenCalledWith("rider", "s1"),
    );
    cleanup();

    // Work：列表独立、默认仍为文件资源管理器，不串用 Code 的 Rider
    render(<OpenInMenu sessionId="s1" workspace="E:/work/aura" appMode="work" />);
    const workMain = screen.getByRole("button", { name: /用 .* 打开|在…中打开/ });
    await waitFor(() => expect(workMain).not.toBeDisabled());
    expect(mocks.listOpenApps).toHaveBeenCalledWith("work");
    expect(workMain).toHaveAccessibleName("用 文件资源管理器 打开");
    fireEvent.click(screen.getByRole("button", { name: "选择打开方式" }));
    const workItems = screen.getAllByRole("menuitem");
    expect(workItems.some((el) => /VS Code|Rider/.test(el.textContent ?? ""))).toBe(false);
    expect(workItems.some((el) => /Word/.test(el.textContent ?? ""))).toBe(true);
    expect(workItems.some((el) => /WPS Office/.test(el.textContent ?? ""))).toBe(true);

    // 在 Work 记住 Word
    fireEvent.click(screen.getByRole("menuitem", { name: /Word/ }));
    await waitFor(() =>
      expect(mocks.openInApp).toHaveBeenCalledWith("word", "s1"),
    );
    cleanup();

    // 回到 Code：记住的仍是 Rider，而不是 Work 的 Word
    mocks.openInApp.mockClear();
    const codeMain = await mount();
    expect(codeMain).toHaveAccessibleName("用 Rider 打开");
    expect(localStorage.getItem("aura-open-in-app-choice:code")).toBe("rider");
    expect(localStorage.getItem("aura-open-in-app-choice:work")).toBe("word");
    fireEvent.click(codeMain);
    await waitFor(() =>
      expect(mocks.openInApp).toHaveBeenCalledWith("rider", "s1"),
    );
  });

  it("失效的已记忆选择回退列表首项；Code 兼容迁移旧版单一存储键", async () => {
    localStorage.setItem("aura-open-in-app-choice", "rider");
    const main = await mount();
    expect(main).toHaveAccessibleName("用 Rider 打开");
    cleanup();

    localStorage.setItem("aura-open-in-app-choice:code", "ghost-app");
    const fallback = await mount();
    expect(fallback).toHaveAccessibleName("用 文件资源管理器 打开");
    cleanup();

    // 旧键只在 Code 生效，不会串到 Work
    localStorage.clear();
    localStorage.setItem("aura-open-in-app-choice", "rider");
    render(<OpenInMenu sessionId="s1" workspace="E:/work/aura" appMode="work" />);
    const workMain = screen.getByRole("button", { name: /用 .* 打开|在…中打开/ });
    await waitFor(() => expect(workMain).not.toBeDisabled());
    expect(workMain).toHaveAccessibleName("用 文件资源管理器 打开");
  });

  it("Work 未探测到办公应用时给出提示并可刷新", async () => {
    mocks.listOpenApps.mockResolvedValueOnce([]);
    render(<OpenInMenu sessionId="s1" workspace="E:/work/aura" appMode="work" />);
    await waitFor(() => expect(mocks.listOpenApps).toHaveBeenCalledWith("work"));
    fireEvent.click(screen.getByRole("button", { name: "选择打开方式" }));
    expect(await screen.findByText("未探测到可用的办公应用")).toBeTruthy();
    mocks.listOpenApps.mockResolvedValueOnce([{ id: "explorer", name: "文件资源管理器" }]);
    fireEvent.click(screen.getByRole("button", { name: "刷新应用列表" }));
    expect(await screen.findByRole("menuitem", { name: /文件资源管理器/ })).toBeTruthy();
  });
});
