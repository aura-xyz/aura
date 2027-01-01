/**
 * 插件样式注入（v0.10.0 appearance-plus）。
 *
 * 宿主把已启用插件 `styles` 声明的 CSS 注入为 `<style data-plugin-style="<id>">`；
 * 插件被禁用 / 卸载 / 重载后运行时列表变化，这里同步移除对应 `<style>` 与
 * 其他所有失效插件的样式，保证不残留覆盖。CSS 已在后端做过安全检查，这里
 * 再做一层兜底，拒绝外链与脚本类写法。
 */
import type { PluginRuntime } from "./plugins";

const STYLE_ATTR = "data-plugin-style";

const UNSAFE_CSS: RegExp[] = [
  /@import/i,
  /url\s*\(/i,
  /expression\s*\(/i,
  /javascript:/i,
  /behavior\s*:/i,
  /-moz-binding/i,
  /@font-face/i,
];

export function isSafePluginCss(css: string): boolean {
  return !UNSAFE_CSS.some((re) => re.test(css));
}

function styleId(el: Element): string {
  return el.getAttribute(STYLE_ATTR) ?? "";
}

/**
 * 按当前已启用插件同步页面里的插件样式表。
 * 返回本次实际注入成功的插件 id 列表（便于测试与调试）。
 */
export function syncPluginStyles(
  runtimes: readonly PluginRuntime[],
  doc: Document = document,
): string[] {
  const desired = new Map<string, string>();
  for (const r of runtimes) {
    const css = (r.styleSheets ?? [])
      .map((s) => s.css)
      .filter((c) => typeof c === "string" && c.trim() && isSafePluginCss(c))
      .join("\n");
    if (css) desired.set(r.id, css);
  }

  const existing = Array.from(doc.querySelectorAll(`style[${STYLE_ATTR}]`));
  const seen = new Set<string>();
  for (const el of existing) {
    const id = styleId(el);
    const css = desired.get(id);
    if (!css || seen.has(id)) {
      el.remove();
      continue;
    }
    seen.add(id);
    if (el.textContent !== css) el.textContent = css;
  }

  const head = doc.head ?? doc.documentElement;
  if (!head) return [];
  for (const [id, css] of desired) {
    if (seen.has(id)) continue;
    const style = doc.createElement("style");
    style.setAttribute(STYLE_ATTR, id);
    style.textContent = css;
    head.appendChild(style);
    seen.add(id);
  }
  return Array.from(desired.keys());
}

/** 移除全部插件样式（应用卸载 / 测试清理用）。 */
export function clearPluginStyles(doc: Document = document): void {
  doc.querySelectorAll(`style[${STYLE_ATTR}]`).forEach((el) => el.remove());
}
