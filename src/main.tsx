import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import { resolveDesktop } from "./lib/platform";
import { installDesktopGuards } from "./lib/desktopGuards";

// 首帧前把平台写到 <html data-platform>：根样式要按平台分支——
// Linux 的无边框窗口靠透明 + CSS 圆角，Windows 由 DWM 自带圆角。
document.documentElement.dataset.platform = resolveDesktop();

// 桌面化护栏：禁原生右键菜单、禁 Ctrl+滚轮缩放、关输入框拼写检查/自动填充。
installDesktopGuards();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
