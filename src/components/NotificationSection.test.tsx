import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import NotificationSection from "./NotificationSection";
import { loadNotificationSettings } from "../lib/notifications";

beforeEach(() => {
  localStorage.clear();
});

describe("通知设置分区", () => {
  it("展示三个开关并默认全部开启", () => {
    render(<NotificationSection />);
    expect(screen.getByRole("heading", { name: "通知" })).toBeInTheDocument();
    for (const name of ["任务完成通知", "任务失败通知", "仅窗口不在前台时通知"]) {
      expect(screen.getByRole("switch", { name })).toHaveAttribute(
        "aria-checked",
        "true",
      );
    }
  });

  it("切换开关立即持久化，重新挂载后保持", () => {
    const { unmount } = render(<NotificationSection />);
    fireEvent.click(screen.getByRole("switch", { name: "任务完成通知" }));
    fireEvent.click(screen.getByRole("switch", { name: "仅窗口不在前台时通知" }));
    expect(
      screen.getByRole("switch", { name: "任务完成通知" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(loadNotificationSettings()).toEqual({
      taskDone: false,
      taskFailed: true,
      backgroundOnly: false,
    });
    unmount();

    render(<NotificationSection />);
    expect(
      screen.getByRole("switch", { name: "任务完成通知" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByRole("switch", { name: "任务失败通知" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("switch", { name: "仅窗口不在前台时通知" }),
    ).toHaveAttribute("aria-checked", "false");
  });
});
