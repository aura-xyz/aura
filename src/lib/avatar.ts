/**
 * 头像本地处理（v0.10.0 第 7 批）。
 *
 * 上传的图片不上传任何服务器：校验类型/大小 → 居中裁成正方形 → 缩到
 * 128×128 并压成 WebP/JPEG data URL 存 localStorage。限制源文件 5MB，
 * 压缩结果超过 200KB data URL 视为失败，避免撑爆本地存储。
 */

export const AVATAR_SIZE = 128;
/** 源图片大小上限（5MB）。 */
export const AVATAR_MAX_SOURCE_BYTES = 5 * 1024 * 1024;
/** 压缩后 data URL 字符上限（约 150KB 原始数据）。 */
export const AVATAR_MAX_DATA_URL_CHARS = 200 * 1024;
export const AVATAR_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const ALLOWED_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/** 校验失败返回可读原因，通过返回 null。 */
export function validateAvatarFile(file: {
  type: string;
  size: number;
}): string | null {
  if (!ALLOWED_TYPES.includes(file.type)) {
    return "仅支持 PNG / JPG / WebP / GIF 图片";
  }
  if (file.size <= 0) return "图片文件为空";
  if (file.size > AVATAR_MAX_SOURCE_BYTES) return "图片不能超过 5MB";
  return null;
}

/** 居中裁剪正方形所需的源区域（比对/裁剪共用同一口径）。 */
export function cropSquare(
  width: number,
  height: number,
): { sx: number; sy: number; size: number } {
  const size = Math.max(1, Math.min(width, height));
  return {
    sx: Math.max(0, Math.floor((width - size) / 2)),
    sy: Math.max(0, Math.floor((height - size) / 2)),
    size,
  };
}

interface BitmapLike {
  width: number;
  height: number;
  close?: () => void;
}

async function loadBitmap(file: File): Promise<BitmapLike> {
  if (typeof createImageBitmap === "function") {
    const bmp = await createImageBitmap(file);
    return bmp;
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("decode failed"));
      img.src = url;
    });
    return { width: img.naturalWidth || img.width, height: img.naturalHeight || img.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 把上传图片压缩成 128×128 头像 data URL；失败抛出中文原因。 */
export async function compressAvatar(file: File): Promise<string> {
  const invalid = validateAvatarFile(file);
  if (invalid) throw new Error(invalid);

  let bitmap: BitmapLike;
  try {
    bitmap = await loadBitmap(file);
  } catch {
    throw new Error("图片读取失败，请换一张图片");
  }

  try {
    if (!bitmap.width || !bitmap.height) throw new Error("图片尺寸无效");
    const { sx, sy, size } = cropSquare(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_SIZE;
    canvas.height = AVATAR_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前环境不支持图片压缩");
    // 先铺白底：JPEG 无透明通道，透明 PNG 不会变成黑底
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, AVATAR_SIZE, AVATAR_SIZE);
    ctx.drawImage(
      bitmap as unknown as CanvasImageSource,
      sx,
      sy,
      size,
      size,
      0,
      0,
      AVATAR_SIZE,
      AVATAR_SIZE,
    );

    let out = canvas.toDataURL("image/webp", 0.85);
    if (!out.startsWith("data:image/webp")) {
      out = canvas.toDataURL("image/jpeg", 0.85);
    }
    if (out.length > AVATAR_MAX_DATA_URL_CHARS) {
      out = canvas.toDataURL("image/jpeg", 0.6);
    }
    if (!/^data:image\/(webp|jpeg);base64,/.test(out)) {
      throw new Error("图片压缩失败，请换一张图片");
    }
    if (out.length > AVATAR_MAX_DATA_URL_CHARS) {
      throw new Error("头像压缩后仍然过大，请换一张图片");
    }
    return out;
  } finally {
    bitmap.close?.();
  }
}
