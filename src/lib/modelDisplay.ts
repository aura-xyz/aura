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


export interface ModelRowInfo {
  /** 模型名（去掉路径与量化后缀） */
  name: string;
  /** 量化等级（Q4_K_M / F16…），没有则为空串 */
  quant: string;
  /** 次级单行路径 / ID；与名称重复时为 null */
  secondary: string | null;
}

/**
 * 已收藏模型行的展示信息：模型名单列 + 量化胶囊 + 次级路径（只出现一次）。
 * 本地 llama.cpp 模型经常把完整路径同时写进 label 与 id，这里不会再重复。
 */
export function modelRowInfo(label: string, id: string): ModelRowInfo {
  const l = (label ?? "").trim();
  const i = (id ?? "").trim();
  const raw = l || i || "未命名模型";
  const pathLike = /[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw);
  const base = (raw.split(/[\\/]/).pop() ?? raw).replace(/\.gguf$/i, "");
  const m =
    /^(.*?)[-_\s]+((?:Q\d+(?:_[A-Za-z0-9]+)*|IQ\d[A-Za-z0-9_]*|F16|FP16|BF16|INT4|INT8|W4A16))$/i.exec(
      base,
    );
  const name = m ? m[1]! : base;
  const quant = m ? m[2]!.toUpperCase() : "";
  let secondary: string | null = null;
  if (pathLike) secondary = raw;
  else if (i && i !== raw) secondary = i;
  if (secondary === name) secondary = null;
  return { name, quant, secondary };
}
