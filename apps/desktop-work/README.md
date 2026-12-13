# desktop-work · Aura Work

面向办公场景的 Aura 桌面端。界面层复用 `@aura/ui-core`（与 Code 版同一套
设计令牌、气泡、输入框、侧栏与标题栏），**不包含** Git、终端、代码 Diff、
工作区与路径白名单等编程侧的组件与交互。

当前状态：壳子 + 假数据对话（侧栏 / 消息 / 输入）。真正的文档解析、一键
办公插件等业务尚未接入。

## 命令

```bash
pnpm --filter desktop-work tauri dev     # 开发（Vite 1421）
pnpm --filter desktop-work tauri build   # 打包
```

## 与 Code 的区别（必须保持）

| 项 | Aura Code | Aura Work |
|---|---|---|
| productName | `aura` | `Aura Work` |
| identifier | `com.jacksai.aura` | `com.aura.work` |
| 更新清单 | 仓库根 `release/latest.json` | 待定（接入 updater 时另建清单与端点） |

新增 Work 侧的 Rust 能力时记得在根 `Cargo.toml` 的 `members` 里登记它
（已登记，勿删）。
