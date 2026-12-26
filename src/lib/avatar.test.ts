import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AVATAR_MAX_DATA_URL_CHARS,
  AVATAR_MAX_SOURCE_BYTES,
  AVATAR_SIZE,
  compressAvatar,
  cropSquare,
  validateAvatarFile,
} from "./avatar";

function fakeFile(over: Partial<{ type: string; size: number }> = {}): File {
  const f = new File(["x"], "avatar.png", { type: over.type ?? "image/png" });
  if (over.size !== undefined) {
    Object.defineProperty(f, "size", { value: over.size });
  }
  return f;
}

describe("头像上传校验", () => {
  it("只收常见图片格式，空文件与超过 5MB 的图片拒绝", () => {
    expect(validateAvatarFile({ type: "image/png", size: 1024 })).toBeNull();
    expect(validateAvatarFile({ type: "image/jpeg", size: 1024 })).toBeNull();
    expect(validateAvatarFile({ type: "image/webp", size: 1024 })).toBeNull();
    expect(validateAvatarFile({ type: "image/gif", size: 1024 })).toBeNull();
    expect(validateAvatarFile({ type: "image/svg+xml", size: 1024 })).toMatch(/仅支持/);
    expect(validateAvatarFile({ type: "text/plain", size: 1024 })).toMatch(/仅支持/);
    expect(validateAvatarFile({ type: "image/png", size: 0 })).toMatch(/为空/);
    expect(
      validateAvatarFile({ type: "image/png", size: AVATAR_MAX_SOURCE_BYTES + 1 }),
    ).toMatch(/5MB/);
  });
});

describe("居中裁剪", () => {
  it("横图/竖图/方图都取短边居中", () => {
    expect(cropSquare(400, 300)).toEqual({ sx: 50, sy: 0, size: 300 });
    expect(cropSquare(300, 400)).toEqual({ sx: 0, sy: 50, size: 300 });
    expect(cropSquare(256, 256)).toEqual({ sx: 0, sy: 0, size: 256 });
    expect(cropSquare(0, 0)).toEqual({ sx: 0, sy: 0, size: 1 });
  });
});

describe("头像压缩", () => {
  const drawImage = vi.fn();
  const fillRect = vi.fn();
  const toDataURL = vi.fn();

  beforeEach(() => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 400, height: 300, close: vi.fn() })),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      fillRect,
      set fillStyle(_v: string) {},
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(
      (...args: unknown[]) => toDataURL(...args),
    );
    toDataURL.mockReturnValue("data:image/webp;base64,UklGRg==");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    drawImage.mockReset();
    fillRect.mockReset();
    toDataURL.mockReset();
  });

  it("居中裁剪并缩到 128×128，输出 data URL", async () => {
    const out = await compressAvatar(fakeFile());
    expect(out).toBe("data:image/webp;base64,UklGRg==");
    expect(drawImage).toHaveBeenCalledWith(
      expect.objectContaining({ width: 400, height: 300 }),
      50,
      0,
      300,
      300,
      0,
      0,
      AVATAR_SIZE,
      AVATAR_SIZE,
    );
    // 先铺白底再画图（透明 PNG 在 JPEG 回退时不变黑）
    expect(fillRect).toHaveBeenCalledWith(0, 0, AVATAR_SIZE, AVATAR_SIZE);
    expect(drawImage.mock.invocationCallOrder[0]).toBeGreaterThan(
      fillRect.mock.invocationCallOrder[0],
    );
  });

  it("非法类型在读取图片前就拒绝，不创建画布", async () => {
    await expect(
      compressAvatar(fakeFile({ type: "image/svg+xml" })),
    ).rejects.toThrow(/仅支持/);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it("超大源图直接拒绝", async () => {
    await expect(
      compressAvatar(fakeFile({ size: AVATAR_MAX_SOURCE_BYTES + 1 })),
    ).rejects.toThrow(/5MB/);
  });

  it("图片解码失败给出可读错误", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => Promise.reject(new Error("bad"))));
    await expect(compressAvatar(fakeFile())).rejects.toThrow(/图片读取失败/);
  });

  it("WebP 不可用时回退 JPEG；仍超限则报错", async () => {
    toDataURL.mockReturnValueOnce("data:image/png;base64,AAA");
    toDataURL.mockReturnValueOnce("data:image/jpeg;base64,BBB");
    const ok = await compressAvatar(fakeFile());
    expect(ok).toBe("data:image/jpeg;base64,BBB");

    const huge = "data:image/jpeg;base64," + "A".repeat(AVATAR_MAX_DATA_URL_CHARS + 1);
    toDataURL.mockReset();
    toDataURL.mockReturnValue(huge);
    await expect(compressAvatar(fakeFile())).rejects.toThrow(/过大/);
  });
});
