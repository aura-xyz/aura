/**
 * 桌面化基础护栏（v0.9.0 去网页化）。
 *
 * WebView 自带网页行为：右键出「表情/检查元素」、Ctrl+滚轮缩放整页、
 * 输入框自动拼写检查与自动填充。这里在文档初始化时一次性关掉，
 * 组件不再各自记这些属性。
 */
export function applyInputPolicy(el: Element | null): void {
  if (!(el instanceof HTMLElement)) return;
  const field = el.closest(
    "input, textarea, [contenteditable='true'], [contenteditable='']",
  );
  if (!field) return;
  field.setAttribute("spellcheck", "false");
  field.setAttribute("autocorrect", "off");
  field.setAttribute("autocomplete", "off");
  field.setAttribute("autocapitalize", "off");
}

function isEditable(el: EventTarget | null): boolean {
  return (
    el instanceof HTMLElement &&
    el.closest(
      "input:not([type='checkbox']):not([type='radio']):not([type='range']):not([type='button']):not([type='submit']), textarea, [contenteditable='true'], [contenteditable='']",
    ) !== null
  );
}

export function installDesktopGuards(
  doc: Document = document,
  win: Window = window,
): () => void {
  // 1) 全局拦掉 WebView/浏览器原生右键菜单；自定义菜单由 App 的 onContextMenu 接管
  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
  };
  // 2) 禁止 Ctrl+滚轮缩放页面
  const onWheel = (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey) e.preventDefault();
  };
  // 3) 输入框统一关闭拼写检查/自动纠正/自动填充
  const onFocusIn = (e: FocusEvent) => {
    if (isEditable(e.target)) applyInputPolicy(e.target as Element);
  };

  win.addEventListener("contextmenu", onContextMenu, true);
  win.addEventListener("wheel", onWheel, { passive: false });
  win.addEventListener("focusin", onFocusIn, true);
  doc.querySelectorAll("input, textarea, [contenteditable]").forEach((el) =>
    applyInputPolicy(el),
  );

  return () => {
    win.removeEventListener("contextmenu", onContextMenu, true);
    win.removeEventListener("wheel", onWheel);
    win.removeEventListener("focusin", onFocusIn, true);
  };
}
