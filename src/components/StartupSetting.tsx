/**
 * 通用设置 · 启动界面（v0.10.0 第 4 批）。
 *
 * 控制下次启动 Aura 时恢复上次项目会话，还是直接进入空白新聊天。
 */
import { useState } from "react";
import {
  STARTUP_OPTIONS,
  loadStartupView,
  saveStartupView,
  type StartupView,
} from "../lib/startup";
import HelpTip from "./ui/HelpTip";

export default function StartupSetting() {
  const [value, setValue] = useState<StartupView>(() => loadStartupView());

  function choose(next: StartupView) {
    setValue(next);
    saveStartupView(next);
  }

  return (
    <div>
      <p className="flex items-center gap-1.5 text-base font-medium text-primary">
        启动界面
        <HelpTip label="下次打开 Aura 时恢复上次的项目与会话，或直接进入一个新聊天（历史会话仍保留在侧栏）。" />
      </p>
      <div
        role="group"
        aria-label="启动界面"
        className="mt-2 flex w-fit items-center gap-0.5 rounded-full bg-muted p-0.5"
      >
        {STARTUP_OPTIONS.map((option) => {
          const active = value === option.id;
          return (
            <button
              key={option.id}
              type="button"
              onClick={() => choose(option.id)}
              aria-pressed={active}
              className={`flex h-7 items-center gap-1.5 rounded-full px-3 text-sm font-medium transition-colors duration-150 ${
                active
                  ? "bg-primary-500 text-inverse shadow-xs"
                  : "text-secondary hover:text-primary"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
