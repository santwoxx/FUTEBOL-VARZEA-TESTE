"""Pintura do rosto anime (numpy, sem Blender): olhos, sobrancelhas, boca e marcas
cibernéticas.

A textura sai em PNG 2:1. Metade esquerda: cor dos traços com alfa de
cobertura (o shader mistura por cima do tom de pele, que continua sendo uma cor
da paleta: dá para trocar o tom de pele sem repintar). Metade direita: máscara
do que brilha (olho robótico, íris de androide, linhas na bochecha).

Coordenadas: as mesmas da projeção do rosto em anime_head.py. Cada pixel vira
(X, Z) em unidades de H, Z medido a partir da linha dos olhos. A linha 0 da
imagem é o topo (testa), que é o que o glTF espera.
"""
import struct
import zlib

import numpy as np

from anime_head import FACE_W


def write_png(path, rgba):
    h, w, _ = rgba.shape
    raw = b"".join(b"\x00" + rgba[r].tobytes() for r in range(h))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))
    with open(path, "wb") as fh:
        fh.write(png)


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)


class Canvas:
    def __init__(self, n=512, eye_z=0.40):
        self.n = n
        c = (np.arange(n) + 0.5) / n
        u, v = np.meshgrid(c, 1.0 - c)                 # linha 0 = topo
        self.X = (u - 0.5) * 2 * FACE_W
        self.Z = (v - 0.5) * 2 * FACE_W                # relativo à linha dos olhos
        self.px = 2 * FACE_W / n
        self.rgb = np.zeros((n, n, 3))
        self.a = np.zeros((n, n))
        self.glow = np.zeros((n, n))

    def cov(self, d):
        """distância assinada (H, positiva dentro) -> cobertura com antisserrilhado."""
        return np.clip(d / self.px + 0.5, 0.0, 1.0)

    def over(self, col, a, glow=0.0):
        col = np.asarray(col, dtype=float)
        if col.ndim == 1:
            col = np.broadcast_to(col, self.rgb.shape)
        na = a + self.a * (1 - a)
        w = np.where(na > 1e-6, a / np.maximum(na, 1e-6), 0.0)[..., None]
        self.rgb = col * w + self.rgb * (1 - w)
        self.a = na
        if np.isscalar(glow):
            if glow:
                self.glow = np.maximum(self.glow, a * glow)
        else:
            self.glow = np.maximum(self.glow, glow)

    def stroke(self, pts, width, col, alpha=1.0, glow=0.0, taper=None):
        """Traço por uma polilinha (lista de (X, Z)); width pode variar por ponto."""
        pts = np.asarray(pts, dtype=float)
        ws = np.broadcast_to(np.asarray(width, dtype=float), (len(pts),))
        d = np.full(self.X.shape, 1e9)
        for i in range(len(pts) - 1):
            a, b = pts[i], pts[i + 1]
            ba = b - a
            L2 = max(1e-12, ba @ ba)
            h = np.clip(((self.X - a[0]) * ba[0] + (self.Z - a[1]) * ba[1]) / L2, 0, 1)
            dx = self.X - (a[0] + ba[0] * h)
            dz = self.Z - (a[1] + ba[1] * h)
            w = ws[i] + (ws[i + 1] - ws[i]) * h
            d = np.minimum(d, np.sqrt(dx * dx + dz * dz) - w * 0.5)
        c = self.cov(-d) * alpha
        self.over(col, c, glow * c if glow else 0.0)

    def ellipse(self, cx, cz, rx, rz, col, alpha=1.0, soft=0.0, glow=0.0, clip=None):
        q = np.sqrt(((self.X - cx) / rx) ** 2 + ((self.Z - cz) / rz) ** 2)
        d = (1.0 - q) * min(rx, rz)
        c = smoothstep(0, soft, d) if soft > 0 else self.cov(d)
        if clip is not None:
            c = c * clip
        c = c * alpha
        self.over(col, c, glow * c if glow else 0.0)

    def dilate_color(self, iters=10):
        """Espalha a cor dos traços para os pixels transparentes: sem isso o
        filtro bilinear puxa preto para a borda e cada traço ganha um halo."""
        rgb, a = self.rgb.copy(), self.a.copy()
        w = (a > 0.02).astype(float)
        acc = rgb * w[..., None]
        for _ in range(iters):
            pa = np.pad(acc, ((1, 1), (1, 1), (0, 0)), mode="edge")
            pw = np.pad(w, 1, mode="edge")
            s = sum(pa[1 + dy:1 + dy + self.n, 1 + dx:1 + dx + self.n] for dy in (-1, 0, 1) for dx in (-1, 0, 1))
            sw = sum(pw[1 + dy:1 + dy + self.n, 1 + dx:1 + dx + self.n] for dy in (-1, 0, 1) for dx in (-1, 0, 1))
            novo = sw > 0
            acc = np.where((w == 0)[..., None] & novo[..., None], s / np.maximum(sw, 1e-6)[..., None], acc)
            w = np.where((w == 0) & novo, 1.0, w)
        self.rgb = np.where((a > 0.02)[..., None], rgb, acc)

    def save(self, path):
        self.dilate_color()
        n = self.n
        out = np.zeros((n, 2 * n, 4), dtype=np.uint8)
        srgb = np.clip(self.rgb, 0, 1)
        out[:, :n, :3] = (srgb * 255 + 0.5).astype(np.uint8)
        out[:, :n, 3] = (np.clip(self.a, 0, 1) * 255 + 0.5).astype(np.uint8)
        g = (np.clip(self.glow, 0, 1) * 255 + 0.5).astype(np.uint8)
        out[:, n:, 0] = g
        out[:, n:, 1] = g
        out[:, n:, 2] = g
        out[:, n:, 3] = 255
        write_png(path, out)


# ───────────────────────── traços ─────────────────────────
def eye(cv, side, E):
    """side: -1 / +1 (lado do rosto). E: parâmetros do olho do personagem."""
    ex, ew = E["x"], E["w"]
    up, lo, tilt = E["up"], E["lo"], E["tilt"]
    a = (np.abs(cv.X) - ex) / ew * 1.0
    a = np.where(np.sign(cv.X) == side, a, 9.0)      # só a metade do rosto deste olho
    b = cv.Z / ew
    ap = np.clip(a + 0.12, -1, 1)
    b_up = up * np.clip(1 - ap ** 2, 0, 1) ** 0.72 + tilt * a
    b_lo = -lo * np.clip(1 - a ** 2, 0, 1) ** 0.95 + tilt * a * 0.4
    inside = np.minimum(np.minimum(b_up - b, b - b_lo), 1 - np.abs(a)) * ew
    m = cv.cov(inside)
    # esclera com sombra da pálpebra
    sh = smoothstep(0.0, 0.42, (b_up - b))
    scl = np.array([0.80, 0.80, 0.90])[None, None, :] * (1 - sh[..., None]) + np.array([0.98, 0.98, 1.0])[None, None, :] * sh[..., None]
    cv.over(scl, m)
    # íris
    ia, ib, ra, rb = E.get("iris", (-0.05, -0.06, 0.50, 0.72))
    q = np.sqrt(((a - ia) / ra) ** 2 + ((b - ib) / rb) ** 2)
    mi = cv.cov((1 - q) * ra * ew) * m
    robo = E.get("robot") == side
    if robo:
        ring = smoothstep(0.08, 0.0, np.abs(q - 0.62)) + smoothstep(0.10, 0.0, np.abs(q - 0.28)) * 0.8
        base = np.array([0.03, 0.03, 0.05])
        col = base[None, None, :] + np.array(E["robot_col"])[None, None, :] * ring[..., None]
        cv.over(np.clip(col, 0, 1), mi, glow=mi * np.clip(ring * 1.2 + 0.15, 0, 1))
    else:
        t = np.clip((b - (ib - rb)) / (2 * rb), 0, 1)
        light, dark = np.array(E["iris_light"]), np.array(E["iris_dark"])
        k = smoothstep(0.15, 0.92, t)[..., None]
        col = light[None, None, :] * (1 - k) + dark[None, None, :] * k
        col = col * (1 - 0.45 * smoothstep(0.80, 1.0, q)[..., None])                  # aro escuro
        lua = smoothstep(0.42, 0.75, q) * smoothstep(0.1, -0.5, b - ib)                 # crescente claro embaixo
        col = col + (np.array(E["iris_light"]) * 0.55)[None, None, :] * lua[..., None]
        cv.over(np.clip(col, 0, 1), mi, glow=mi * E.get("iris_glow", 0.0))
        qp = np.sqrt(((a - ia) / 0.21) ** 2 + ((b - ib - 0.06) / 0.33) ** 2)
        mp = cv.cov((1 - qp) * 0.21 * ew) * m
        cv.over(np.array(E["iris_dark"]) * 0.35, mp)
    # brilhos
    for (ha, hb, hr, hz, al) in ((ia - 0.22, ib + 0.27, 0.17, 0.21, 1.0), (ia + 0.21, ib - 0.33, 0.075, 0.075, 0.9)):
        qh = np.sqrt(((a - ha) / hr) ** 2 + ((b - hb) / hz) ** 2)
        cv.over(np.array([1.0, 1.0, 1.0]), cv.cov((1 - qh) * hr * ew) * m * al)
    # cílio de cima (grosso, com asa na ponta de fora)
    lash = np.array(E["lash"])
    tk = (E["lash_in"] + (E["lash_out"] - E["lash_in"]) * smoothstep(-0.4, 0.95, a))
    wing_a = np.clip(a - 1.0, 0, None)
    b_ext = np.where(a > 1.0, (up * 0.0 + tilt) * 1.0 + E["wing"] * wing_a, b_up)
    tk_ext = np.where(a > 1.0, tk * np.clip(1 - wing_a / E["wing_len"], 0, 1), tk)
    band = np.minimum(b - b_ext + 0.02, b_ext + tk_ext - b) * ew
    lim = np.minimum((a + 1.04) * ew, (1.0 + E["wing_len"] - a) * ew)
    cv.over(lash, cv.cov(np.minimum(band, lim)))
    # cílio de baixo e vinco da pálpebra
    band2 = np.minimum(b_lo - b + 0.005, b - (b_lo - 0.045)) * ew
    lim2 = np.minimum((a - 0.30) * ew, (0.99 - a) * ew)
    cv.over(lash, cv.cov(np.minimum(band2, lim2)) * 0.75)
    cr = b_up + 0.30
    band3 = np.minimum(b - cr, cr + 0.035 - b) * ew
    lim3 = np.minimum((a + 0.35) * ew, (0.80 - a) * ew)
    cv.over(lash, cv.cov(np.minimum(band3, lim3)) * 0.45)


def brow(cv, side, B, col):
    xs = np.linspace(-1, 1, 12)
    pts = [(side * (B["x"] + x * B["w"]), B["z"] + B["arch"] * (1 - x * x) - B["slope"] * x) for x in xs]
    ws = [B["t"] * (1.0 - 0.55 * max(0, x)) for x in xs]
    cv.stroke(pts, ws, col)


def mouth(cv, M):
    xs = np.linspace(-1, 1, 11)
    pts = [(x * M["w"], M["z"] + M["smile"] * x * x) for x in xs]
    ws = [M["t"] * (0.35 + 0.65 * (1 - x * x)) for x in xs]
    cv.stroke(pts, ws, M["col"], alpha=0.9)
    cv.stroke([(-0.016, M["z"] - 0.028), (0.016, M["z"] - 0.028)], 0.006, M["col"], alpha=0.18)


def paint_face(path, F):
    cv = Canvas(n=F.get("res", 512))
    if F.get("blush"):
        for s in (-1, 1):
            cv.ellipse(s * 0.165, -0.125, 0.062, 0.026, np.array([1.0, 0.42, 0.48]), alpha=F["blush"], soft=0.02)
    # nariz: só a sombra de um lado
    cv.stroke([(0.004, -0.098), (0.010, -0.118)], 0.007, np.array([0.55, 0.30, 0.27]), alpha=0.35)
    for s in (-1, 1):
        eye(cv, s, F["eye"])
        brow(cv, s, F["brow"], np.array(F["brow_col"]))
    mouth(cv, F["mouth"])
    for mk in F.get("marks", []):
        kind = mk["kind"]
        if kind == "cheek_lines":
            s = mk["side"]
            for k, dz in enumerate((-0.085, -0.112)):
                cv.stroke([(s * 0.125, dz), (s * 0.205, dz - 0.018)], 0.008, np.array(mk["col"]), glow=1.0)
        elif kind == "seams":
            # emenda de painel da androide: da têmpora descendo pela lateral da bochecha
            # (longe do olho, para não parecer lágrima), com um ponto de luz no alto
            for s in (-1, 1):
                cv.stroke([(s * 0.238, 0.035), (s * 0.232, -0.09), (s * 0.20, -0.205)], 0.0045,
                          np.array([0.42, 0.45, 0.52]), alpha=0.65)
                cv.ellipse(s * 0.240, 0.050, 0.007, 0.007, np.array(mk["col"]), glow=1.0)
        elif kind == "forehead_dot":
            cv.ellipse(0.0, 0.205, 0.012, 0.012, np.array(mk["col"]), glow=1.0)
    cv.save(path)
