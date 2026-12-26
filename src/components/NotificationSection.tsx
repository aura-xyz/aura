/**
 * 通知设置分区（v0.10.0 第 4 批）。
 *
 * 控制任务完成/失败时是否发送系统原生通知，以及是否只在窗口不处于前台
 * 时通知；设置写入 localStorage，发送前由 lib/notifications 统一判定。
 */
import { useState } from "react";
import SettingsCard from "./ui/SettingsCard";
import Switch from "./Switch";
import {
  loadNotificationSettings,
  saveNotificationSettings,
  type NotificationSettings,
} from "../lib/notifications";

type Field = keyof NotificationSettings;

export default function NotificationSection() {
  const [settings, setSettings] = useState<NotificationSettings>(() =>
    loadNotificationSettings(),
  );

  function toggle(field: Field) {
    setSettings((prev) => {
      const next = { ...prev, [field]: !prev[field] };
      saveNotificationSettings(next);
      return next;
    });
  }

  return (
    <SettingsCard>
      <h2 className="text-base font-semibold text-primary">通知</h2>
      <p className="mt-1 text-sm leading-relaxed text-secondary">
        使用系统原生通知（Windows / Linux）在 Aura 不在前台时提醒任务结果。
      </p>

      <div className="mt-4 divide-y divide-subtle">
        <div className="flex items-center justify-between gap-3 pb-4">
          <div className="min-w-0">
            <span className="text-base font-medium text-primary">
              任务完成通知
            </span>
            <p className="mt-0.5 text-sm leading-relaxed text-secondary">
              模型完成一轮回复时发送系统通知。
            </p>
          </div>
          <Switch
            checked={settings.taskDone}
            label="任务完成通知"
            onChange={() => toggle("taskDone")}
          />
        </div>

        <div className="flex items-center justify-between gap-3 py-4">
          <div className="min-w-0">
            <span className="text-base font-medium text-primary">
              任务失败通知
            </span>
            <p className="mt-0.5 text-sm leading-relaxed text-secondary">
              请求失败或任务中断时发送系统通知。
            </p>
          </div>
          <Switch
            checked={settings.taskFailed}
            label="任务失败通知"
            onChange={() => toggle("taskFailed")}
          />
        </div>

        <div className="flex items-center justify-between gap-3 pt-4">
          <div className="min-w-0">
            <span className="text-base font-medium text-primary">
              仅窗口不在前台时通知
            </span>
            <p className="mt-0.5 text-sm leading-relaxed text-secondary">
              只在 Aura 最小化或被其他窗口遮挡时提醒，避免打断当前操作；关闭后前台也会收到通知。
            </p>
          </div>
          <Switch
            checked={settings.backgroundOnly}
            label="仅窗口不在前台时通知"
            onChange={() => toggle("backgroundOnly")}
          />
        </div>
      </div>
    </SettingsCard>
  );
}
