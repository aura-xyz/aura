# desktop-work（占位）

未来的 Aura Work 桌面端。当前只有本文件：没有 package.json，也没有 src-tauri，
因此不会进入 pnpm workspace，也不会进入 CI 的构建矩阵。

落地时需要一并处理：

- 独立的 `identifier` 与 `productName`（与 Code 共用会互相覆盖安装）
- 独立的 updater 清单（Code 用仓库根的 `release/latest.json`）
- 根 `Cargo.toml` 的 `members` 补一行
