import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// 更新检查与系统能力全部 mock：这一组只验证「失败时用户看得见什么、能做什么」。
const { checkForUpdateMock, downloadMock, restartMock, openUrlMock, openPathMock, appDataDirMock } =
  vi.hoisted(() => ({
    checkForUpdateMock: vi.fn(),
    downloadMock: vi.fn(async () => {}),
    restartMock: vi.fn(async () => {}),
    openUrlMock: vi.fn(async () => {}),
    openPathMock: vi.fn(async () => {}),
    appDataDirMock: vi.fn(async () => "C:/Users/me/AppData/Roaming/com.aura.app"),
  }));

vi.mock("../lib/updater", () => ({
  checkForUpdate: checkForUpdateMock,
  // describeInstallError 走真实实现：它是纯函数，值得一起测
  describeInstallError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  downloadAndInstall: downloadMock,
  restartApp: restartMock,
}));
vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.6.1"),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: openUrlMock,
  openPath: openPathMock,
}));
vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: appDataDirMock,
}));

import AboutSection from "./AboutSection";
import { resetProfileForTests } from "../lib/profile";
import UpdateSection from "../components/UpdateSection";

beforeEach(() => {
  checkForUpdateMock.mockReset();
  downloadMock.mockClear();
  restartMock.mockClear();
  openUrlMock.mockClear();
  openPathMock.mockClear();
  appDataDirMock.mockClear();
});

/** 等版本号加载完（按钮在 version 为空时是禁用的）。 */
async function clickCheck() {
  const btn = screen.getByRole("button", { name: /检查更新|检查中/ });
  await waitFor(() => expect(btn).toBeEnabled());
  await userEvent.click(btn);
}

describe("AboutSection 更新", () => {
  /// 检查失败时必须同时给出「真实原因」和「浏览器出口」：
  /// GitHub 发布资产域名在国内常不可达，应用内检查会稳定失败，
  /// 只留一句「请检查网络」等于把用户困死。
  ///
  /// v0.7.2-rc.2 起：结论与原始原因由**后端**拼成一句话（含手动下载引导），
  /// 前端只负责原样显示 + 提供浏览器出口，不再自己补一句可能不准的
  /// 「请检查网络连接」。
  it("检查失败时原样显示后端的完整说明并提供浏览器下载出口", async () => {
    const reason =
      "检查更新失败：error sending request for url。可在下方「历史版本下载」手动获取安装包。";
    checkForUpdateMock.mockResolvedValue({ kind: "failed", reason });
    render(<UpdateSection />);
    await clickCheck();

    const shown = await screen.findByText(reason);
    expect(shown).toBeInTheDocument();
    // 原始技术原因必须还在里面（不能被前端简化掉）
    expect(shown.textContent).toContain("error sending request for url");
    expect(shown.textContent).toContain("历史版本下载");
    // 不该再出现那句与后端重复的猜测性文案
    expect(screen.queryByText("检查失败，请检查网络连接后重试。")).toBeNull();

    const fallback = screen.getByRole("button", { name: /在浏览器中打开下载页/ });
    await userEvent.click(fallback);
    expect(openUrlMock).toHaveBeenCalledWith(
      "https://github.com/aura-xyz/aura/releases/latest",
    );
  });

  it("已是最新时不打扰：没有失败提示也没有浏览器出口", async () => {
    checkForUpdateMock.mockResolvedValue({ kind: "up-to-date" });
    render(<UpdateSection />);
    await clickCheck();

    expect(await screen.findByText("已是最新版本")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /在浏览器中打开下载页/ })).toBeNull();
  });

  it("发现新版本时展示版本号与更新说明", async () => {
    checkForUpdateMock.mockResolvedValue({
      kind: "available",
      info: {
        version: "0.7.0",
        notes: "## 更新内容\n- 修复若干问题",
        sources: [{ label: "GitHub 直连", url: "https://github.com/x" }],
      },
    });
    render(<UpdateSection />);
    await clickCheck();

    expect(await screen.findByText(/发现新版本 0\.7\.0/)).toBeInTheDocument();
    expect(screen.getByText(/修复若干问题/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /下载并安装/ })).toBeInTheDocument();
  });

  /// 回归：安装阶段**不重新检查**。
  /// 曾经在 downloadAndInstall 内部再 check() 一次，第二次请求失败就会
  /// 报「安装失败：error sending request for ... latest.json」。
  /// v0.7.0 起句柄由后端保存，前端连句柄都不持有，更没有二次检查的机会。
  it("点下载并安装时不重新检查", async () => {
    checkForUpdateMock.mockResolvedValue({
      kind: "available",
      info: {
        version: "0.7.0",
        sources: [{ label: "GitHub 直连", url: "https://github.com/x" }],
      },
    });
    render(<UpdateSection />);
    await clickCheck();

    await userEvent.click(await screen.findByRole("button", { name: /下载并安装/ }));
    expect(downloadMock).toHaveBeenCalledTimes(1);
    // 检查只发生一次：安装阶段不再打清单端点
    expect(checkForUpdateMock).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/正在重启/)).toBeInTheDocument();
  });

  it("官网与问题反馈都走系统浏览器", async () => {
    render(<AboutSection />);

    await userEvent.click(screen.getAllByRole("button", { name: /官方网站/ })[0]!);
    expect(openUrlMock).toHaveBeenCalledWith("https://aura-xyz.github.io/");

    await userEvent.click(screen.getAllByRole("button", { name: /问题反馈/ })[0]!);
    expect(openUrlMock).toHaveBeenCalledWith("https://github.com/aura-xyz/aura/issues");
  });

  /// v0.9.0 反馈：官网/问题反馈/源码仓库已在顶部双列卡里，支持列表不再重复；
  /// 每条独立卡片、右侧是浅底小按钮，分组标题降为 13px 灰色不抢页面标题。
  it("项目与支持去重，仅保留历史版本/许可证/第三方声明/目录与诊断", () => {
    render(<AboutSection />);

    expect(screen.queryByText("源代码仓库")).toBeNull();
    const groupTitle = screen.getByText("项目与支持");
    expect(groupTitle.className).toContain("text-secondary");
    expect(groupTitle.className).toContain("text-sm");

    expect(screen.getByText("历史版本下载")).toBeInTheDocument();
    expect(screen.getByText("开源许可证")).toBeInTheDocument();
    expect(screen.getByText("第三方组件声明")).toBeInTheDocument();
    expect(screen.getByText("日志与数据目录")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开目录" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制诊断信息" })).toBeInTheDocument();
  });

  it("「打开目录」走应用数据目录（配合 ACL 的 $APPDATA 作用域）", async () => {
    render(<AboutSection />);
    await userEvent.click(screen.getByRole("button", { name: "打开目录" }));
    await waitFor(() =>
      expect(openPathMock).toHaveBeenCalledWith("C:/Users/me/AppData/Roaming/com.aura.app"),
    );
  });

  it("显示本地昵称与头像（仅本机展示）", () => {
    localStorage.setItem(
      "aura.profile.v1",
      JSON.stringify({ nickname: "小明", avatar: null }),
    );
    resetProfileForTests();
    try {
      render(<AboutSection />);
      expect(screen.getByText("小明")).toBeInTheDocument();
      expect(screen.getByText("· 仅保存在本机")).toBeInTheDocument();
      expect(screen.getByRole("img", { name: "小明 的头像" })).toBeInTheDocument();
    } finally {
      localStorage.removeItem("aura.profile.v1");
      resetProfileForTests();
    }
  });

  it("「第三方组件声明」打开应用内许可清单，不跳转仓库主页", async () => {
    render(<AboutSection />);
    const row = screen.getByText("第三方组件声明").closest("div.rounded-lg")!;
    await userEvent.click(within(row).getByRole("button", { name: "查看" }));

    expect(openUrlMock).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "第三方组件声明" });
    expect(within(dialog).getByText(/Tauri 2 及官方插件/)).toBeInTheDocument();
    expect(within(dialog).getByText(/THIRD-PARTY-NOTICES\.md/)).toBeInTheDocument();

    await userEvent.click(
      within(dialog).getByRole("button", { name: "查看完整声明" }),
    );
    expect(openUrlMock).toHaveBeenCalledWith(
      "https://github.com/aura-xyz/aura/blob/main/THIRD-PARTY-NOTICES.md",
    );
    const closeButtons = within(dialog).getAllByRole("button", { name: "关闭" });
    await userEvent.click(closeButtons[closeButtons.length - 1]!);
    expect(screen.queryByRole("dialog", { name: "第三方组件声明" })).toBeNull();
  });
});

describe("AboutSection 开发者模式", () => {
  it("默认关闭；版本号连续点击 7 次切换开启/关闭", async () => {
    localStorage.removeItem("aura.developer.mode");
    const { unmount } = render(<AboutSection />);
    const versionBtn = await screen.findByRole("button", {
      name: /版本 v0\.6\.1 · 稳定版/,
    });
    expect(versionBtn).toHaveAttribute("data-developer-mode", "off");
    expect(screen.queryByTestId("developer-mode-badge")).toBeNull();

    // 不到 7 次不开启
    for (let i = 0; i < 6; i += 1) fireEvent.click(versionBtn);
    expect(localStorage.getItem("aura.developer.mode")).toBeNull();

    fireEvent.click(versionBtn);
    expect(localStorage.getItem("aura.developer.mode")).toBe("1");
    expect(screen.getByTestId("developer-mode-badge")).toBeTruthy();
    expect(versionBtn).toHaveAttribute("data-developer-mode", "on");

    // 再连点 7 次关闭并清理本地配置
    for (let i = 0; i < 7; i += 1) fireEvent.click(versionBtn);
    expect(localStorage.getItem("aura.developer.mode")).toBeNull();
    expect(screen.queryByTestId("developer-mode-badge")).toBeNull();
    unmount();
  });

  it("旧配置中显式开启的状态保留", async () => {
    localStorage.setItem("aura.developer.mode", "true");
    const { unmount } = render(<AboutSection />);
    expect(await screen.findByTestId("developer-mode-badge")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /版本 v0\.6\.1 · 稳定版/ }),
    ).toHaveAttribute("data-developer-mode", "on");
    unmount();
    localStorage.removeItem("aura.developer.mode");
  });
});
