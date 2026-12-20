import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("./RightPanel", () => ({ default: () => null }));

import RightSidebar from "./RightSidebar";
import { openTab, emptyTabsState } from "../lib/sidebarTabs";

function makeTabs() {
  const s = openTab(
    openTab(emptyTabsState(), "start", "sidebar://start", "开始页"),
    "todo",
    "todo",
    "任务清单",
  );
  return { ...s, activeId: s.tabs[0].id };
}

function renderBar(overrides: Partial<React.ComponentProps<typeof RightSidebar>> = {}) {
  const tabs = makeTabs();
  const props: React.ComponentProps<typeof RightSidebar> = {
    shown: true,
    closing: false,
    overlay: false,
    fullscreen: false,
    widthPx: 340,
    minWidth: 280,
    maxWidth: 560,
    onWidthChange: vi.fn(),
    onToggleFullscreen: vi.fn(),
    onClose: vi.fn(),
    tabs: tabs.tabs,
    activeId: tabs.activeId,
    appMode: "code",
    canClose: () => true,
    onActivate: vi.fn(),
    onCloseTab: vi.fn(),
    onNewTab: vi.fn(),
    onRenameTab: vi.fn(),
    sessionId: "",
    view: "chat",
    onOpenTab: vi.fn(),
    ...overrides,
  };
  render(<RightSidebar {...props} />);
  return props;
}

describe("RightSidebar 外壳", () => {
  it("带 data-workbench 与保存的宽度，收起时仅隐藏不卸载", () => {
    const { container, rerender } = render(
      <RightSidebar
        {...((): React.ComponentProps<typeof RightSidebar> => {
          const tabs = makeTabs();
          return {
            shown: true,
            closing: false,
            overlay: false,
            fullscreen: false,
            widthPx: 340,
            minWidth: 280,
            maxWidth: 560,
            onWidthChange: vi.fn(),
            onToggleFullscreen: vi.fn(),
            onClose: vi.fn(),
            tabs: tabs.tabs,
            activeId: tabs.activeId,
            appMode: "code",
            canClose: () => true,
            onActivate: vi.fn(),
            onCloseTab: vi.fn(),
            onNewTab: vi.fn(),
            onRenameTab: vi.fn(),
            sessionId: "",
            view: "chat",
            onOpenTab: vi.fn(),
          };
        })()}
      />,
    );
    const aside = container.querySelector("aside")!;
    expect(aside).toHaveAttribute("data-workbench");
    expect(aside).toHaveStyle({ width: "340px" });
    expect(screen.getByRole("tablist", { name: "侧栏标签" })).toBeInTheDocument();
    rerender(
      <RightSidebar
        shown={false}
        closing={false}
        overlay={false}
        fullscreen={false}
        widthPx={340}
        minWidth={280}
        maxWidth={560}
        onWidthChange={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        tabs={makeTabs().tabs}
        activeId={makeTabs().activeId}
        appMode="code"
        canClose={() => true}
        onActivate={vi.fn()}
        onCloseTab={vi.fn()}
        onNewTab={vi.fn()}
        onRenameTab={vi.fn()}
        sessionId=""
        view="chat"
        onOpenTab={vi.fn()}
      />,
    );
    expect(container.querySelector("aside")).toHaveClass("hidden");
  });

  it("点击全屏与关闭按钮触发回调", () => {
    const props = renderBar();
    fireEvent.click(screen.getByRole("button", { name: "面板全屏" }));
    expect(props.onToggleFullscreen).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭面板" }));
    expect(props.onClose).toHaveBeenCalled();
  });
});
