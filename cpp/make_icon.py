#!/usr/bin/env python3
"""Generate reversebridge.ico (BMP-in-ICO, 16/32/48) — the bridge motif from the
extension logo: gradient arch + two pier legs + three nodes. No PIL needed:
supersampled RGBA buffer -> box-downsample -> hand-packed ICO."""
import struct

SS = 4                      # supersample factor
INDIGO = (109, 141, 255)    # #6D8DFF
CYAN   = (34, 211, 238)     # #22D3EE

def lerp(a, b, t): return a + (b - a) * t
def mix(c1, c2, t): return tuple(int(round(lerp(c1[i], c2[i], t))) for i in range(3))

def bezier(p0, p1, p2, p3, t):
    mt = 1 - t
    x = mt**3*p0[0] + 3*mt*mt*t*p1[0] + 3*mt*t*t*p2[0] + t**3*p3[0]
    y = mt**3*p0[1] + 3*mt*mt*t*p1[1] + 3*mt*t*t*p2[1] + t**3*p3[1]
    return x, y

def render(size):
    W = size * SS
    buf = [[(0, 0, 0, 0) for _ in range(W)] for _ in range(W)]  # straight RGBA

    def s(v): return v * W / 30.0          # viewBox(30) -> supersampled px

    def stamp(x, y, rad, rgb, a=255):
        cx, cy = s(x), s(y); R = rad * W / 30.0
        for yy in range(max(0, int(cy - R - 1)), min(W, int(cy + R + 2))):
            for xx in range(max(0, int(cx - R - 1)), min(W, int(cx + R + 2))):
                if (xx + 0.5 - cx)**2 + (yy + 0.5 - cy)**2 <= R * R:
                    buf[yy][xx] = (rgb[0], rgb[1], rgb[2], a)

    def line(x1, y1, x2, y2, rad, rgb, a=255):
        steps = max(2, int((abs(x2 - x1) + abs(y2 - y1)) * W / 30.0 * 2))
        for i in range(steps + 1):
            t = i / steps
            stamp(lerp(x1, x2, t), lerp(y1, y2, t), rad, rgb, a)

    # Arch (two cubic segments), gradient by x
    seg1 = [(4, 21), (4, 12), (11, 6), (15, 6)]
    seg2 = [(15, 6), (19, 6), (26, 12), (26, 21)]
    N = 64
    for seg in (seg1, seg2):
        for i in range(N + 1):
            x, y = bezier(*seg, i / N)
            stamp(x, y, 1.3, mix(INDIGO, CYAN, (x - 4) / 22.0))
    # Pier legs
    line(4, 21, 4, 25.5, 1.2, INDIGO)
    line(26, 21, 26, 25.5, 1.2, CYAN)
    # Center mast
    line(15, 6, 15, 13, 1.0, mix(INDIGO, CYAN, 0.5))
    # Nodes
    stamp(4, 21, 2.6, INDIGO)
    stamp(26, 21, 2.6, CYAN)
    stamp(15, 13.6, 2.0, mix(INDIGO, CYAN, 0.5))

    # Box-downsample (premultiplied average) -> final RGBA
    out = [[(0, 0, 0, 0)] * size for _ in range(size)]
    for y in range(size):
        for x in range(size):
            pr = pg = pb = pa = 0.0
            for dy in range(SS):
                for dx in range(SS):
                    r, g, b, a = buf[y*SS + dy][x*SS + dx]
                    pr += r * a; pg += g * a; pb += b * a; pa += a
            n = SS * SS
            out[y][x] = (int(pr/pa), int(pg/pa), int(pb/pa), int(pa/n)) if pa > 0 else (0, 0, 0, 0)
    return out

def ico_blob(px, size):
    xor = bytearray()
    for y in range(size - 1, -1, -1):                 # bottom-up BGRA
        for x in range(size):
            r, g, b, a = px[y][x]
            xor += bytes((b, g, r, a))
    row = ((size + 31) // 32) * 4                     # AND mask, 1bpp, padded
    andmask = bytes(row * size)                       # all-zero (alpha carries transparency)
    bih = struct.pack("<IiiHHIIiiII", 40, size, size * 2, 1, 32, 0,
                      len(xor) + len(andmask), 0, 0, 0, 0)
    return bih + bytes(xor) + andmask

def write_ico(path, sizes):
    imgs = [(sz, render(sz)) for sz in sizes]
    out = bytearray(struct.pack("<HHH", 0, 1, len(imgs)))
    offset = 6 + 16 * len(imgs)
    entries = bytearray(); blobs = bytearray()
    for sz, px in imgs:
        blob = ico_blob(px, sz)
        entries += struct.pack("<BBBBHHII", sz, sz, 0, 0, 1, 32, len(blob), offset)
        blobs += blob; offset += len(blob)
    out += entries + blobs
    with open(path, "wb") as f:
        f.write(out)
    print("wrote", path, len(out), "bytes,", len(imgs), "images:", sizes)

if __name__ == "__main__":
    import os
    here = os.path.dirname(os.path.abspath(__file__))
    write_ico(os.path.join(here, "reversebridge.ico"), [16, 32, 48])