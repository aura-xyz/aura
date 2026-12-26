import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

import {
  DEFAULT_NOTIFICATION_SETTINGS,
  isWindowForeground,
  loadNotificationSettings,
  notifyTaskEvent,
  saveNotificationSettings,
  sendNativeNotification,
  shouldNotifyTask,
} from "./notifications";

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockClear();
  vi.restoreAllMocks();
});

describe("通知设置持久化", () => {
  it("默认全部开启；保存后可回读", () => {
    expect(loadNotificationSettings()).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    saveNotificationSettings({
      taskDone: false,
      taskFailed: true,
      backgroundOnly: false,
    });
    expect(loadNotificationSettings()).toEqual({
      taskDone: false,
      taskFailed: true,
      backgroundOnly: false,
    });
  });

  it("损坏的本地数据回落默认值，缺字段按默认补齐", () => {
    localStorage.setItem("aura.notifications.v1", "{bad json");
    expect(loadNotificationSettings()).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    localStorage.setItem(
      "aura.notifications.v1",
      JSON.stringify({ taskDone: false }),
    );
    expect(loadNotificationSettings()).toEqual({
      taskDone: false,
      taskFailed: true,
      backgroundOnly: true,
    });
  });
});

describe("通知触发策略", () => {
  const all = { taskDone: true, taskFailed: true, backgroundOnly: true };

  it("任务完成/失败各自受开关控制", () => {
    expect(
      shouldNotifyTask({ ...all, taskDone: false }, "done", false),
    ).toBe(false);
    expect(shouldNotifyTask({ ...all, taskDone: true }, "done", false)).toBe(true);
    expect(
      shouldNotifyTask({ ...all, taskFailed: false }, "failed", false),
    ).toBe(false);
    expect(
      shouldNotifyTask({ ...all, taskFailed: true }, "failed", false),
    ).toBe(true);
  });

  it("仅窗口不在前台时通知：前台抑制、后台放行；关闭后前台也通知", () => {
    expect(shouldNotifyTask(all, "done", true)).toBe(false);
    expect(shouldNotifyTask(all, "done", false)).toBe(true);
    expect(shouldNotifyTask({ ...all, backgroundOnly: false }, "done", true)).toBe(
      true,
    );
  });

  it("窗口前台状态同时看可见性与焦点", () => {
    const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    expect(isWindowForeground()).toBe(true);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    expect(isWindowForeground()).toBe(false);
    focusSpy.mockReturnValue(false);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    expect(isWindowForeground()).toBe(false);
  });
});

describe("任务通知发送", () => {
  it("满足条件时调用原生通知命令并传入标题与正文", async () => {
    const ok = await notifyTaskEvent({
      kind: "done",
      title: "Aura · 任务完成",
      body: "已完成",
      foreground: false,
      settings: DEFAULT_NOTIFICATION_SETTINGS,
    });
    expect(ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("notify_native", {
      title: "Aura · 任务完成",
      body: "已完成",
    });
  });

  it("前台且仅后台通知时不调用原生通知", async () => {
    const ok = await notifyTaskEvent({
      kind: "done",
      title: "Aura",
      body: "x",
      foreground: true,
      settings: DEFAULT_NOTIFICATION_SETTINGS,
    });
    expect(ok).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("开关关闭时不调用原生通知", async () => {
    const ok = await notifyTaskEvent({
      kind: "failed",
      title: "Aura",
      body: "x",
      foreground: false,
      settings: { taskDone: true, taskFailed: false, backgroundOnly: true },
    });
    expect(ok).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("原生通知失败时返回 false 而不抛出", async () => {
    invokeMock.mockRejectedValueOnce(new Error("DBus 不可用"));
    const ok = await notifyTaskEvent({
      kind: "done",
      title: "Aura",
      body: "x",
      foreground: false,
      settings: DEFAULT_NOTIFICATION_SETTINGS,
    });
    expect(ok).toBe(false);
  });

  it("sendNativeNotification 直接调用 Tauri 命令", async () => {
    await sendNativeNotification("Aura", "测试");
    expect(invokeMock).toHaveBeenCalledWith("notify_native", {
      title: "Aura",
      body: "测试",
    });
  });
});
