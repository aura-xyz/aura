/**
 * 设置 · 关于 · 第三方组件声明（v0.10.0）。
 *
 * 在应用内展示精简许可清单，避免把「第三方声明」跳成仓库主页；
 * 完整清单与许可证文本对应仓库根目录 `THIRD-PARTY-NOTICES.md`。
 */
import { openUrl } from "@tauri-apps/plugin-opener";
import { useOverlay } from "../hooks/useOverlay";
import Button from "./ui/Button";
import Modal from "./ui/Modal";

const NOTICES_URL =
  "https://github.com/aura-xyz/aura/blob/main/THIRD-PARTY-NOTICES.md";

interface Group {
  title: string;
  items: [name: string, license: string][];
}

const GROUPS: Group[] = [
  {
    title: "前端运行时",
    items: [
      ["React / React DOM", "MIT"],
      ["Lexical", "MIT"],
      ["Tauri JavaScript API 与官方插件", "MIT OR Apache-2.0"],
      ["xterm.js", "MIT"],
      ["react-markdown / remark / rehype 生态", "MIT"],
      ["KaTeX", "MIT"],
      ["highlight.js / lowlight", "BSD-3-Clause / MIT"],
      ["lucide-react", "ISC"],
      ["@jetbrains/logos", "见上游 LICENSE.txt"],
      ["clsx / tailwind-merge / fflate", "MIT"],
      ["class-variance-authority", "Apache-2.0"],
    ],
  },
  {
    title: "Rust 后端",
    items: [
      ["Tauri 2 及官方插件", "Apache-2.0 OR MIT"],
      ["serde / serde_json", "MIT OR Apache-2.0"],
      ["tokio", "MIT"],
      ["reqwest", "MIT OR Apache-2.0"],
      ["futures-util / bytes", "MIT"],
      ["rusqlite", "MIT"],
      ["encoding_rs / regex / url", "MIT OR Apache-2.0"],
      ["zip / portable-pty", "MIT"],
      ["keyring / aes-gcm / getrandom", "MIT OR Apache-2.0"],
    ],
  },
  {
    title: "文档解析",
    items: [
      ["quick-xml", "MIT"],
      ["calamine", "MIT"],
      ["pdf-extract", "MIT"],
    ],
  },
];

export default function ThirdPartyNoticesDialog({
  onClose,
}: {
  onClose: () => void;
}) {
  useOverlay("third-party-notices", true, onClose);

  return (
    <Modal
      title="第三方组件声明"
      onClose={onClose}
      overlayTestId="third-party-notices-overlay"
      footer={
        <>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void openUrl(NOTICES_URL)}
          >
            查看完整声明
          </Button>
          <Button variant="primary" size="sm" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <p className="text-sm leading-relaxed text-secondary">
        Aura 以 Apache-2.0 开源发布，同时使用了以下第三方开源组件。各组件遵循其自身许可证，完整清单见仓库内{" "}
        <code className="rounded-xs bg-subtle px-1 py-0.5 font-mono text-xs text-primary">
          THIRD-PARTY-NOTICES.md
        </code>
        。
      </p>
      <div className="mt-4 space-y-4">
        {GROUPS.map((group) => (
          <section key={group.title}>
            <h4 className="mb-1.5 text-xs font-semibold tracking-[0.04em] text-secondary">
              {group.title}
            </h4>
            <ul className="divide-y divide-subtle rounded-lg border border-subtle bg-surface">
              {group.items.map(([name, license]) => (
                <li
                  key={name}
                  className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm"
                >
                  <span className="min-w-0 flex-1 truncate text-primary">
                    {name}
                  </span>
                  <span className="shrink-0 font-mono text-xs text-tertiary">
                    {license}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Modal>
  );
}
