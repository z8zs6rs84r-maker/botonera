"""Genera los íconos PNG de la app (un botón rojo sobre fondo oscuro).

Uso: python3 tools/make_icons.py
No necesita librerías externas.
"""
import math
import os
import struct
import zlib

OUT = os.path.join(os.path.dirname(__file__), '..', 'icons')
BG = (14, 15, 19)
BASE = (94, 11, 9)
STOPS = [(0.0, (255, 116, 104)), (0.42, (229, 50, 45)), (1.0, (155, 20, 16))]


def gradient(t):
    for (t0, c0), (t1, c1) in zip(STOPS, STOPS[1:]):
        if t <= t1:
            k = (t - t0) / (t1 - t0)
            return tuple(a + (b - a) * k for a, b in zip(c0, c1))
    return STOPS[-1][1]


def color_at(u, v, radius):
    cx, cy = 0.5, 0.5 - radius * 0.06
    if math.hypot(u - cx, v - cy) <= radius:
        fx, fy = cx - radius * 0.32, cy - radius * 0.44
        return gradient(min(1.0, math.hypot(u - fx, v - fy) / (radius * 1.55)))
    if math.hypot(u - cx, v - (cy + radius * 0.12)) <= radius:
        return BASE
    return BG


def write_png(path, size, radius, samples=3):
    rows = bytearray()
    step = 1.0 / (size * samples)
    for y in range(size):
        rows.append(0)
        for x in range(size):
            acc = [0.0, 0.0, 0.0]
            for sy in range(samples):
                for sx in range(samples):
                    c = color_at((x * samples + sx + 0.5) * step, (y * samples + sy + 0.5) * step, radius)
                    acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]
            n = samples * samples
            rows.extend((round(acc[0] / n), round(acc[1] / n), round(acc[2] / n)))

    def chunk(kind, data):
        body = kind + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xFFFFFFFF)

    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0))
           + chunk(b'IDAT', zlib.compress(bytes(rows), 9))
           + chunk(b'IEND', b''))
    with open(path, 'wb') as f:
        f.write(png)


if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    write_png(os.path.join(OUT, 'icon-192.png'), 192, 0.34)
    write_png(os.path.join(OUT, 'icon-512.png'), 512, 0.34, samples=2)
    write_png(os.path.join(OUT, 'apple-touch-icon.png'), 180, 0.34)
    # "maskable": Android puede recortarlo en círculo, así que el botón va más chico.
    write_png(os.path.join(OUT, 'icon-maskable-512.png'), 512, 0.28, samples=2)
    print('Íconos generados en', os.path.abspath(OUT))
