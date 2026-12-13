# @aura/ui-core

跨应用共享的 UI 原子组件（占位）。

当前不参与任何应用的构建：`apps/desktop-code` 未把它列入依赖，因此不会进入
tsc / vite 的构建图。真正开始搬组件时，再加 `"@aura/ui-core": "workspace:*"`。
