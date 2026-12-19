/**
 * 模型展示标题（v0.9.0 设置页规范 §2.2）。
 *
 * 本地模型（llama.cpp / Ollama）的 `label` 与 `id` 常常都写成同一条路径，
 * 直接并排渲染会出现 `E:\Models\a.gguf E:\Models\a.gguf` 重复。这里统一收口：
 * 两者相同或一方是另一方的路径时只保留一条主路径，其余情况才附加等宽副标题。
 */
export interface ModelCaption {
  primary: string;
  secondary: string | null;
}

function isPathLike(s: string): boolean {
  return /[\\/]/.test(s) || /^[A-Za-z]:/.test(s);
}

export function modelCaption(label: string, id: string): ModelCaption {
  const l = (label ?? "").trim();
  const i = (id ?? "").trim();
  if (!l && !i) return { primary: "", secondary: null };
  if (!l) return { primary: i, secondary: null };
  if (!i || i === l) return { primary: l, secondary: null };
  if ((isPathLike(l) || isPathLike(i)) && (l.includes(i) || i.includes(l))) {
    return { primary: l.length >= i.length ? l : i, secondary: null };
  }
  return { primary: l, secondary: i };
}
