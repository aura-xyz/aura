# 第三方组件声明

Aura 本体以 [Apache License 2.0](./LICENSE) 开源发布。Aura 使用了下列第三方开源组件，各组件版权归其作者所有，并遵循其各自的许可证。

本文件列出主要直接依赖；完整的间接依赖列表可通过 `pnpm licenses list`（前端）与 `cargo metadata`（Rust）查看。

## 前端运行时依赖

| 组件 | 许可证 |
| --- | --- |
| React / React DOM | MIT |
| Lexical（`lexical` 及各 `@lexical/*` 包） | MIT |
| Tauri JavaScript API 与官方插件（dialog / fs / opener / os / process / updater） | MIT OR Apache-2.0 |
| xterm.js（`@xterm/xterm`、`@xterm/addon-fit`） | MIT |
| react-markdown / remark-gfm / remark-math / rehype-katex / rehype-highlight | MIT |
| KaTeX | MIT |
| highlight.js | BSD-3-Clause |
| lowlight | MIT |
| lucide-react | ISC |
| @jetbrains/logos | 见上游包内 LICENSE.txt（JetBrains 图标资源） |
| clsx | MIT |
| tailwind-merge | MIT |
| class-variance-authority | Apache-2.0 |
| fflate | MIT |

## 前端构建与测试依赖

| 组件 | 许可证 |
| --- | --- |
| Vite / @vitejs/plugin-react | MIT |
| Tailwind CSS / @tailwindcss/vite | MIT |
| TypeScript | Apache-2.0 |
| Vitest | MIT |
| jsdom | MIT |
| PostCSS / Autoprefixer | MIT |
| @testing-library/react、jest-dom、user-event | MIT |
| @tauri-apps/cli | Apache-2.0 OR MIT |

## Rust 后端依赖

| 组件 | 许可证 |
| --- | --- |
| Tauri 2 及官方插件（opener / dialog / fs / os / process / updater / notification / window-state） | Apache-2.0 OR MIT |
| serde / serde_json | MIT OR Apache-2.0 |
| tokio | MIT |
| reqwest | MIT OR Apache-2.0 |
| futures-util / bytes | MIT |
| rusqlite | MIT |
| encoding_rs | Apache-2.0 OR MIT |
| regex | MIT OR Apache-2.0 |
| zip | MIT |
| sha2 | MIT OR Apache-2.0 |
| time | MIT OR Apache-2.0 |
| async-trait | MIT OR Apache-2.0 |
| base64 | MIT OR Apache-2.0 |
| url | MIT OR Apache-2.0 |
| keyring | MIT OR Apache-2.0 |
| aes-gcm | MIT OR Apache-2.0 |
| getrandom | MIT OR Apache-2.0 |
| portable-pty | MIT |
| libc（Unix） | MIT OR Apache-2.0 |
| minisign-verify（测试） | MIT |

## 文档解析

| 组件 | 许可证 |
| --- | --- |
| quick-xml | MIT |
| calamine | MIT |
| pdf-extract | MIT |

## 图标与品牌资源

应用内部分第三方应用图标用于「在…中打开」菜单，版权归对应厂商所有；详细授权见各图标包内附带的许可证文件。
