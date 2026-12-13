import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import { resolveDesktop } from "@aura/ui-core";

// 首帧前把平台写到 <html data-platform>：TitleBar 的窗口按钮风格按平台分支。
document.documentElement.dataset.platform = resolveDesktop();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
