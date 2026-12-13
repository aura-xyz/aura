#!/usr/bin/env python3
"""把 assets/logos 的版本字标裁成「内容包围盒」再放进各应用的 public/。

为什么必须裁：源图是 300x150，但内容只有 ~184x78（左 58 / 右 58 / 上 21 /
下 51 全是透明留白）。直接按高度设样式，字形只有元素高度的 52%，界面上会
小到描边糊成灰块。裁完字形高度 = 元素高度，尺寸才好按「略高于 Aura 字标」
来定。

用法（仓库根）：
    python scripts/make-wordmark.py

源文件不动：assets/logos/logo-code.png、logo-work.png 仍是设计稿。
产物：apps/desktop-code/public/logo-code.png
      apps/desktop-work/public/logo-work.png
"""

import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
JOBS = [
    (ROOT / "assets/logos/logo-code.png", ROOT / "apps/desktop-code/public/logo-code.png"),
    (ROOT / "assets/logos/logo-work.png", ROOT / "apps/desktop-work/public/logo-work.png"),
]


def decode(path):
    data = path.read_bytes()
    i, idat = 8, b""
    while i < len(data):
        length = struct.unpack(">I", data[i : i + 4])[0]
        kind = data[i + 4 : i + 8]
        chunk = data[i + 8 : i + 8 + length]
        i += 12 + length
        if kind == b"IHDR":
            w, h, _bd, ct = struct.unpack(">IIBB", chunk[:10])
            if ct != 6:
                raise SystemExit(f"{path}: 只支持 RGBA（colortype 6）")
        elif kind == b"IDAT":
            idat += chunk
        elif kind == b"IEND":
            break

    raw = zlib.decompress(idat)
    stride, bpp = w * 4, 4
    out, prev, pos = bytearray(), bytearray(stride), 0
    for _ in range(h):
        f = raw[pos]
        pos += 1
        line = bytearray(raw[pos : pos + stride])
        pos += stride
        if f == 1:
            for x in range(bpp, stride):
                line[x] = (line[x] + line[x - bpp]) & 255
        elif f == 2:
            for x in range(stride):
                line[x] = (line[x] + prev[x]) & 255
        elif f == 3:
            for x in range(stride):
                a = line[x - bpp] if x >= bpp else 0
                line[x] = (line[x] + ((a + prev[x]) >> 1)) & 255
        elif f == 4:
            for x in range(stride):
                a = line[x - bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x - bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[x] = (line[x] + pr) & 255
        out += line
        prev = line
    return w, h, bytes(out)


def bbox(w, h, px, threshold=8):
    left, right, top, bottom = w, -1, h, -1
    for y in range(h):
        row = y * w * 4
        for x in range(w):
            if px[row + x * 4 + 3] > threshold:
                left, right = min(left, x), max(right, x)
                top, bottom = min(top, y), max(bottom, y)
    if right < 0:
        raise SystemExit("整张图全透明，无可裁内容")
    return left, top, right + 1, bottom + 1


def encode(path, w, h, px):
    stride = w * 4
    raw = b"".join(b"\x00" + px[y * stride : (y + 1) * stride] for y in range(h))

    def chunk(kind, payload):
        body = kind + payload
        return struct.pack(">I", len(payload)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    path.write_bytes(png)


def crop(w, h, px, box):
    left, top, right, bottom = box
    cw, ch = right - left, bottom - top
    rows = []
    for y in range(top, bottom):
        start = (y * w + left) * 4
        rows.append(px[start : start + cw * 4])
    return cw, ch, b"".join(rows)


def main():
    for src, dst in JOBS:
        w, h, px = decode(src)
        box = bbox(w, h, px)
        cw, ch, cropped = crop(w, h, px, box)
        dst.parent.mkdir(parents=True, exist_ok=True)
        encode(dst, cw, ch, cropped)
        print(f"{src.name}: {w}x{h} → {dst.relative_to(ROOT)} {cw}x{ch}（裁掉 left={box[0]} top={box[1]}）")


if __name__ == "__main__":
    main()
