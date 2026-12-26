import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 设计系统下拉守卫（v0.10.0 第 5 批）。
 *
 * 原生 `<select>` 的弹出层样式完全由操作系统/浏览器决定，浅色/深色/强调色
 * 都无法跟随 Aura Token，因此组件与页面统一使用 `components/Select`。
 * 该测试直接扫描源码，后续新增下拉若回退到原生写法会在这里失败。
 */
const SRC_ROOT = join(process.cwd(), "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function nativeSelectOffenders(): string[] {
  return walk(SRC_ROOT)
    .filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"))
    .filter((f) => /<select(\s|>)/.test(stripComments(readFileSync(f, "utf8"))))
    .map((f) => relative(SRC_ROOT, f).replace(/\\/g, "/"))
    .sort();
}

describe("设计系统下拉守卫", () => {
  it("组件与页面不得直接使用原生 <select>", () => {
    expect(nativeSelectOffenders()).toEqual([]);
  });

  it("设置页 Shell / MCP 表单 / 模型供应商均接入统一 Select 组件", () => {
    for (const rel of [
      "components/TerminalShellSetting.tsx",
      "pages/McpPage.tsx",
      "components/ModelSection.tsx",
    ]) {
      const src = readFileSync(join(SRC_ROOT, rel), "utf8");
      expect(src, rel).toMatch(/import Select from ["'](?:\.\.?\/)+(?:components\/)?Select["']/);
      expect(src, rel).not.toMatch(/<select(\s|>)/);
    }
  });
});
