/**
 * 复制文本到剪贴板。
 *
 * 抽成模块级而不是散在组件里：消息复制、代码块复制、右键「复制」
 * 三处都要用，且都需要同一套失败语义。
 */

/** 复制成功返回 true；浏览器拒绝或无剪贴板权限返回 false */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 非安全上下文（http、或 file:// 下某些 WebView）没有 clipboard API，
    // 回退到 execCommand。后者已废弃但在 Tauri 的 WebView2 里仍可用。
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    }
  }
}


function setNativeValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * 把剪贴板文本粘贴进可编辑目标（自定义右键菜单「粘贴」）。
 *
 * 优先走 `execCommand("insertText")`：它会像用户输入一样触发 input 事件，
 * React 受控组件和 Lexical 都能收到；WebView 拒绝读剪贴板时退回 `paste`。
 */
export async function pasteTextInto(target: HTMLElement): Promise<boolean> {
  let text: string | null = null;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    text = null;
  }
  target.focus();
  if (text == null) {
    try {
      return document.execCommand("paste");
    } catch {
      return false;
    }
  }
  try {
    if (document.execCommand("insertText", false, text)) return true;
  } catch {
    /* 回退到手动写值 */
  }
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    setNativeValue(
      target,
      target.value.slice(0, start) + text + target.value.slice(end),
    );
    const caret = start + text.length;
    try {
      target.setSelectionRange(caret, caret);
    } catch {
      /* number 等类型不支持选区 */
    }
    return true;
  }
  return false;
}
