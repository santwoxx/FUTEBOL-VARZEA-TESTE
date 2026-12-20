"""Cabeça anime, cabelo liso em mechas e módulos cibernéticos da cabeça.

Tudo é calculado num referencial LOCAL da cabeça, em unidades de H (altura da
cabeça, do queixo ao topo):

    x  para o lado (+x = lado x>0 do Blender)
    f  para a frente (o personagem olha -Y no Blender, então f = -y)
    z  para cima, 0 no queixo

e convertido para o mundo só no fim (HeadFrame.to_world). Assim os números do
desenho (onde fica o olho, quanto a mandíbula afina) valem para qualquer corpo.
"""
import math
import random

import bmesh
from mathutils import Vector
from mathutils.bvhtree import BVHTree

from anime_common import (MAT, bm_to_object, grad, raymarch_sphere, sd_capsule, sd_ellipsoid,
                          sd_round_cone, set_data, smax, smin, weight_rigid)
from athlete_gear import cut_by_field, edge_distance_bm, inflate, relax
from cf_common import log

FACE_W = 0.36          # meia largura (em H) do quadrado do rosto no mapa de textura


class HeadFrame:
    def __init__(self, chin_z, yc, H):
        self.chin, self.yc, self.H = chin_z, yc, H

    def to_world(self, p):
        return Vector((p[0] * self.H, self.yc - p[1] * self.H, self.chin + p[2] * self.H))

    def to_local(self, w):
        return Vector((w[0] / self.H, (self.yc - w[1]) / self.H, (w[2] - self.chin) / self.H))

    def bm_to_world(self, bm):
        """O referencial local é ESPELHADO em relação ao mundo (f = -y). Depois de
        levar os pontos, a ordem dos vértices de cada face tem de ser invertida,
        senão as normais apontam para dentro: a luz fica do avesso e o rosto (que
        depende da normal) some."""
        for v in bm.verts:
            v.co = self.to_world(v.co)
        bmesh.ops.reverse_faces(bm, faces=bm.faces[:])
        bm.normal_update()


# ───────────────────────── forma da cabeça ─────────────────────────
def head_params(kind):
    """Medidas em H. kind: 'm' (rosto mais largo, queixo firme) ou 'f'."""
    P = dict(
        cr=(-0.04, 0.585, 0.335, 0.405, 0.415),        # crânio: centro f,z e raios x,f,z
        jaw_a=(0.055, 0.40, 0.285), jaw_b=(0.150, 0.085, 0.085),   # cone da face: bochecha -> queixo
        jaw_sx=1.0, jaw_sf=1.16, jaw_k=0.075,
        nose=(0.020, 0.028, 0.050), nose_z=0.285,
        # pescoço de atleta (0,15 deixava fino): mais grosso e um pouco para trás,
        # para a linha da mandíbula continuar marcada
        neck=((0.0, -0.08, 0.20), (0.0, -0.13, -0.78), 0.215),
        eye_z=0.40,
    )
    if kind == "f":
        P.update(cr=(-0.04, 0.585, 0.330, 0.400, 0.415),
                 jaw_a=(0.050, 0.405, 0.282), jaw_b=(0.145, 0.078, 0.070),
                 nose=(0.016, 0.022, 0.040), neck=((0.0, -0.08, 0.20), (0.0, -0.12, -0.78), 0.168))
    return P


def make_head_sdf(P):
    cf, cz, rx, rf, rz = P["cr"]
    af, az, ar = P["jaw_a"]
    bf, bz, br = P["jaw_b"]
    sf, sx, k = P["jaw_sf"], P["jaw_sx"], P["jaw_k"]
    (n0, n1, nr) = P["neck"]
    nose_c = [0.0, 0.30, P["nose_z"]]          # f do nariz é ajustado depois (encosta na face)

    def base(p):
        d = sd_ellipsoid(p, (0.0, cf, cz), (rx, rf, rz))
        q = (p[0] * sx, p[1] * sf, p[2])
        j = sd_round_cone(q, (0.0, af * sf, az), (0.0, bf * sf, bz), ar, br) / sf
        d = smin(d, j, k)
        d = smin(d, sd_capsule(p, n0, n1, nr), 0.07)
        return d

    def full(p):
        d = base(p)
        return smin(d, sd_ellipsoid(p, nose_c, P["nose"]), 0.035)

    # encosta o nariz na frente do rosto naquela altura
    f = 0.0
    while base((0.0, f, P["nose_z"])) < 0 and f < 1.0:
        f += 0.002
    nose_c[1] = f - P["nose"][1] * 0.55
    P["face_front"] = f
    return base, full


def build_head(frame, P, name="AHead"):
    base, sdf = make_head_sdf(P)
    bm = raymarch_sphere(sdf, (0.0, 0.02, 0.45), segs=88, rings=60, rmax=1.6)
    uv = bm.loops.layers.uv.new("UVMap")
    for f in bm.faces:
        for l in f.loops:
            p = l.vert.co
            l[uv].uv = (0.5 + p.x / (2 * FACE_W), 0.5 + (p.z - P["eye_z"]) / (2 * FACE_W))
    # máscara do rosto (canal G): 1 na metade da frente, 0 atrás. A projeção do
    # rosto é plana, de frente: sem a máscara os olhos apareceriam também na nuca.
    bm.verts.index_update()
    mask = []
    for v in bm.verts:
        nf = grad(sdf, tuple(v.co)).y               # componente para a frente da normal
        t = max(0.0, min(1.0, (nf - 0.05) / 0.30))
        mask.append(t * t * (3 - 2 * t))
    head_local = bm.copy()
    frame.bm_to_world(bm)
    ob = bm_to_object(bm, name)
    set_data(ob, lambda i, co: (MAT["FACE"], mask[i], 0.0, 1.0))
    weight_rigid(ob, "Head")
    log("cabeça:", len(ob.data.vertices), "vértices")
    return ob, head_local, sdf


# ───────────────────────── cabelo ─────────────────────────
def hairline_z(theta_deg):
    """Altura (em H) da linha do cabelo em volta da cabeça; 0° = testa, 180° = nuca."""
    pts = [(0, 0.76), (55, 0.70), (80, 0.58), (100, 0.47), (130, 0.33), (160, 0.25), (180, 0.23)]
    a = abs(theta_deg)
    for (a0, z0), (a1, z1) in zip(pts, pts[1:]):
        if a <= a1:
            t = (a - a0) / (a1 - a0)
            return z0 + (z1 - z0) * t
    return pts[-1][1]


def theta_of(p, P):
    return math.degrees(math.atan2(p[0], p[1] - P["cr"][0]))


def build_hair_cap(frame, P, sdf, off=0.030):
    cap_sdf = lambda p: sdf(p) - off
    bm = raymarch_sphere(cap_sdf, (0.0, P["cr"][0], P["cr"][1]), segs=72, rings=48, rmax=1.6)
    cut_by_field(bm, lambda p: hairline_z(theta_of(p, P)) - p.z)
    top = max(v.co.z for v in bm.verts)
    # na ordem final dos vértices (depois do recorte o v.index fica velho)
    pr = [max(0.0, min(0.42, 0.42 * (top - v.co.z) / max(0.05, top - hairline_z(theta_of(v.co, P)))))
          for v in bm.verts]
    frame.bm_to_world(bm)
    ob = bm_to_object(bm, "AHairCap")
    set_data(ob, lambda i, co: (MAT["HAIR"], pr[i], 0.0, 1.0))
    weight_rigid(ob, "Head")
    return ob, cap_sdf


def sph_dir(theta, phi):
    """Direção a partir do centro do crânio: theta 0 = frente, 90 = +x; phi = elevação."""
    t, ph = math.radians(theta), math.radians(phi)
    return Vector((math.sin(t) * math.cos(ph), math.cos(t) * math.cos(ph), math.sin(ph)))


def root_on(cap_sdf, P, theta, phi):
    c = Vector((0.0, P["cr"][0], P["cr"][1]))
    d = sph_dir(theta, phi)
    t0, t1 = 0.0, 1.5
    for _ in range(40):
        tm = 0.5 * (t0 + t1)
        if cap_sdf(tuple(c + d * tm)) > 0:
            t1 = tm
        else:
            t0 = tm
    return c + d * (t0 - 0.012)


def grow_strand(spec, P, cap_sdf, sdf, collide_body, rng):
    """Mecha lisa. Nasce na calota e ESCORRE colada na cabeça enquanto a cabeça
    a segura (superfície virada para cima); dali para baixo cai reta, só com a
    gravidade, desviando da cabeça e do corpo. É o que dá o volume de capacete
    liso do cabelo de anime, sem mechas espetadas para fora.

    spec: theta/phi (raiz), flow (rumo inicial, projetado na superfície), len,
    w (meia largura), grav, margin (folga da cabeça), vol (folga extra até a
    ponta), stop_z, hug (False: não cola, p. ex. rabo de cavalo), target (ponto
    local para onde a mecha é puxada, p. ex. o prendedor), flick."""
    p = root_on(cap_sdf, P, spec["theta"], spec["phi"])
    down = Vector((0, 0, -1))
    nrm = grad(sdf, tuple(p))
    flow = Vector(spec["flow"]).normalized()
    hug = spec.get("hug", True)
    d = flow - nrm * flow.dot(nrm) if hug else flow
    d = d.normalized() if d.length > 1e-6 else flow
    L = spec["len"]
    n = spec.get("segs") or max(10, round(L / 0.07))
    ds = L / n
    pts = [p.copy()]
    g = spec.get("grav", 1.0)
    m0 = spec.get("margin", 0.055) + rng.uniform(-0.006, 0.006)
    vol = spec.get("vol", 0.045)
    stop = spec.get("stop_z")
    target = Vector(spec["target"]) if spec.get("target") else None
    sweep = Vector(spec.get("sweep", (0.0, 0.0, 0.0)))
    for i in range(n):
        s = (i + 1) / n
        marg = m0 + vol * s
        nrm = grad(sdf, tuple(p))
        apoio = hug and nrm.z > 0.08 and sdf(tuple(p)) - marg < 0.04
        if target is not None:
            alvo = target - p
            if alvo.length < 0.06:
                break
            d = (d + alvo.normalized() * 0.9).normalized()
        else:
            # sweep: a franja que cai de lado (só depois de sair do apoio da cabeça)
            gd = down - nrm * down.dot(nrm) if apoio else down + sweep
            d = (d + gd * g * ds * 2.6).normalized()
        if apoio:
            d = (d - nrm * d.dot(nrm)).normalized()
        q = p + d * ds
        dist = sdf(tuple(q)) - marg
        if dist < 0 or apoio:
            q = q - grad(sdf, tuple(q)) * dist
        q = collide_body(q, marg * 0.6)
        d = (q - p).normalized()
        p = q
        pts.append(p.copy())
        if stop is not None and p.z < stop:
            break
    # ponta: vira para fora (flick > 0) ou para dentro (< 0)
    fl = spec.get("flick", 0.0)
    if fl:
        k = len(pts)
        cc = Vector((0.0, P["cr"][0], P["cr"][1] - 0.25))
        for i in range(k):
            s = i / (k - 1)
            if s > 0.6:
                out = (pts[i] - cc)
                out.z = 0
                out = out.normalized() if out.length > 1e-6 else Vector((0, 1, 0))
                pts[i] = pts[i] + out * fl * ((s - 0.6) / 0.4) ** 2
    return pts


def strand_mesh(bm, pts, spec, P, data, rng):
    K = 6
    w0 = spec["w"]
    th = spec.get("thick", 0.34)
    cc = Vector((0.0, P["cr"][0], P["cr"][1] - 0.15))
    rings = []
    n = len(pts)
    twist = spec.get("twist", 0.0)
    for i in range(n - 1):
        s = i / (n - 1)
        a = pts[max(0, i - 1)]
        b = pts[min(n - 1, i + 1)]
        T = (b - a).normalized()
        N = (pts[i] - cc).normalized()
        B = T.cross(N)
        if B.length < 1e-6:
            B = Vector((1, 0, 0))
        B.normalize()
        N2 = B.cross(T).normalized()
        if spec.get("blunt"):           # corte reto (franja de chanel, hime): largura até o fim
            w = w0 * min(1.0, 0.85 + 1.2 * s) * (1.0 - s ** 7) ** 0.5
        else:                           # ponta fina de mecha de anime
            w = w0 * min(1.0, 0.82 + 1.4 * s) * (1.0 - s) ** spec.get("taper", 0.75)
        t = max(0.006, w * th)
        ang = twist * s
        Bt = B * math.cos(ang) + N2 * math.sin(ang)
        Nt = N2 * math.cos(ang) - B * math.sin(ang)
        ring = []
        for k in range(K):
            al = 2 * math.pi * k / K
            off = Bt * (w * math.cos(al)) + Nt * (t * math.sin(al) + t * 0.5)
            v = bm.verts.new(pts[i] + off)
            data.append((MAT["HAIR"], spec.get("param", s), 0.0, 1.0))
            ring.append(v)
        rings.append(ring)
    tip = bm.verts.new(pts[-1])
    data.append((MAT["HAIR"], spec.get("param", 1.0), 0.0, 1.0))
    # o anel gira de B para N2, que é horário visto de T: esta ordem deixa a
    # normal para FORA no referencial local (bm_to_world desfaz o espelho)
    for r0, r1 in zip(rings, rings[1:]):
        for k in range(K):
            bm.faces.new((r0[k], r1[k], r1[(k + 1) % K], r0[(k + 1) % K]))
    for k in range(K):
        bm.faces.new((rings[-1][(k + 1) % K], rings[-1][k], tip))


def build_hair(frame, P, sdf, cap_sdf, specs, body_bvh, seed=7):
    rng = random.Random(seed)

    def collide_body(q, marg):
        w = frame.to_world(q)
        hit = body_bvh.find_nearest(w)
        if hit[0] is None:
            return q
        loc, nrm = hit[0], hit[1]
        dd = (w - loc).dot(nrm)
        m = marg * frame.H
        if dd < m and (w - loc).length < 0.08:
            w = loc + nrm * m
            return frame.to_local(w)
        return q

    bm = bmesh.new()
    data = []
    for sp in specs:
        if sp.get("tie"):
            hair_tie(bm, sp, P, cap_sdf, data)
            continue
        pts = grow_strand(sp, P, cap_sdf, sdf, collide_body, rng)
        if len(pts) >= 3:
            strand_mesh(bm, pts, sp, P, data, rng)
    frame.bm_to_world(bm)
    ob = bm_to_object(bm, "AHair")
    set_data(ob, lambda i, co: data[i])
    weight_rigid(ob, "Head")
    log("cabelo:", len(specs), "mechas,", len(ob.data.vertices), "vértices")
    return ob


# ───────────────────────── penteados (todos lisos) ─────────────────────────
# Cada mecha nasce num ponto (theta, phi) da calota e recebe um rumo inicial
# (flow); grow_strand a faz escorrer colada no crânio e cair reta. Os estilos
# abaixo só decidem de onde as mechas saem (redemoinho, risca) e onde cortam.
def tangent_basis(theta, phi):
    """Direção da raiz e dois rumos tangentes: 'para a frente' e 'para o lado'."""
    r = sph_dir(theta, phi)
    fwd = Vector((0, 1, 0)) - r * r.y
    if fwd.length < 1e-4:
        fwd = Vector((0, 0, -1)) - r * (-r.z)
    fwd.normalize()
    return r, fwd, r.cross(fwd).normalized()


def whorl_roots(wt, wp, delta, n, rng, jit=4.0):
    """n raízes num círculo de raio angular delta em volta do redemoinho (wt, wp),
    cada uma com o rumo 'para longe do redemoinho'. alpha 0 = para a frente."""
    w, e1, e2 = tangent_basis(wt, wp)
    out = []
    for i in range(n):
        al = 2 * math.pi * (i + 0.5) / n + math.radians(rng.uniform(-jit, jit))
        dl = math.radians(delta)
        tang = e1 * math.cos(al) - e2 * math.sin(al)
        r = w * math.cos(dl) + tang * math.sin(dl)
        th = math.degrees(math.atan2(r.x, r.y))
        ph = math.degrees(math.asin(max(-1.0, min(1.0, r.z))))
        out.append((th, ph, tang, math.degrees(al)))
    return out


def _wrap(a):
    return (a + 180.0) % 360.0 - 180.0


def style_swept(rng, C=None):
    """KAITO: redemoinho atrás no alto; o topo escorre para a frente e vira uma
    franja comprida que cai varrida para +x (cobre parte de um olho); laterais
    até a mandíbula; nuca em pontas finas."""
    S = []
    for th, ph, tg, al in whorl_roots(180, 74, 9, 30, rng):
        a = _wrap(al)                                # rumo: 0 frente, +90 para +x, 180 atrás
        flow = (tg.x, tg.y, tg.z)
        if abs(a) < 55:                              # franja
            lado = max(0.0, min(1.0, 0.5 + a / 110))           # 0 em -x, 1 em +x
            S.append(dict(theta=th, phi=ph, flow=flow, len=1.6, w=0.125, sweep=(0.42, 0, 0),
                          stop_z=0.50 - 0.15 * lado + rng.uniform(-0.02, 0.02), vol=0.035))
        elif abs(a) < 118:                           # laterais, por cima do módulo da orelha
            S.append(dict(theta=th, phi=ph, flow=flow, len=1.7, w=0.135, stop_z=0.13 + 0.05 * rng.random()))
        else:                                        # nuca
            S.append(dict(theta=th, phi=ph, flow=flow, len=1.8, w=0.135, stop_z=0.0 + 0.07 * rng.random(),
                          flick=0.018))
    # segunda camada (mais perto da testa): enche a franja e o topo
    for th, ph, tg, al in whorl_roots(180, 74, 32, 22, rng):
        a = _wrap(al)
        if abs(a) < 62:
            S.append(dict(theta=th, phi=ph, flow=(tg.x, tg.y, tg.z), len=1.2, w=0.11, sweep=(0.42, 0, 0),
                          stop_z=0.54 + rng.uniform(-0.03, 0.03), margin=0.052))
    # mechas que emolduram o rosto, na frente da orelha
    for s in (-1, 1):
        S.append(dict(theta=s * 64, phi=48, flow=(s * 0.1, 0.3, -1), len=0.95, w=0.08, stop_z=0.12, margin=0.06))
    S += whorl_cover(180, 74, rng)
    return S


def whorl_cover(wt, wp, rng, n=9):
    """Mechas curtas bem no redemoinho: sem elas aparece um 'furo' no topo."""
    return [dict(theta=th, phi=ph, flow=(tg.x, tg.y, tg.z), len=0.42, w=0.10, margin=0.07, vol=0.0, param=0.0)
            for th, ph, tg, al in whorl_roots(wt, wp, 2.5, n, rng)]


def style_hime_pony(rng, C=None):
    """YUNA: tudo puxado para um rabo de cavalo alto com prendedor tecnológico;
    franja reta na sobrancelha e duas mechas longas emoldurando o rosto."""
    S = []
    tie = (180, 46)
    tie_p = sph_dir(*tie) * 0.47 + Vector((0.0, -0.04, 0.585))
    # cabelo puxado: da linha do cabelo até o prendedor
    for i in range(26):
        th = -180 + 360 * (i + 0.5) / 26
        if abs(_wrap(th - 180)) < 28:
            continue
        hz = hairline_z(th)
        ph = math.degrees(math.asin(max(-0.9, min(0.9, (hz + 0.02 - 0.585) / 0.415))))
        S.append(dict(theta=th, phi=ph, flow=(0, -1, 0.6), target=tuple(tie_p), len=1.6, w=0.13, margin=0.036, vol=0.0))
    for i in range(7):                               # nuca subindo para o prendedor
        th = 180 + (i - 3) * 16
        S.append(dict(theta=th, phi=-12, flow=(0, -0.3, 1), target=tuple(tie_p), len=1.2, w=0.12, margin=0.036, vol=0.0,
                      hug=False))
    # franja reta (hime): nasce no alto da testa, abre em leque e corta reto na sobrancelha
    for i in range(15):
        th = -58 + 116 * i / 14
        S.append(dict(theta=th, phi=62, flow=(math.sin(math.radians(th)), math.cos(math.radians(th)), 0.0), len=0.8,
                      w=0.08, stop_z=0.535, blunt=True, thick=0.3, margin=0.05))
    # mechas do rosto, longas até o peito
    for s in (-1, 1):
        for k, (th, z) in enumerate(((58, -0.62), (70, -0.50))):
            S.append(dict(theta=s * th, phi=50, flow=(s * 0.12, 0.35, -1), len=1.55, w=0.085 - 0.01 * k, stop_z=z,
                          margin=0.05 + 0.01 * k))
    # rabo de cavalo
    for i in range(14):
        a = 2 * math.pi * i / 14
        S.append(dict(theta=180 + 14 * math.cos(a), phi=tie[1] + 7 * math.sin(a), flow=(0.22 * math.cos(a), -1.0, 0.75),
                      len=1.75 + 0.2 * rng.random(), w=0.12, grav=1.35, margin=0.06, hug=False, segs=22,
                      flick=0.02 * math.cos(a)))
    S.append(dict(tie=True, theta=tie[0], phi=tie[1], axis=(0.0, -1.0, 0.6), r=0.072, depth=0.07))
    return S


def style_center_part(rng, C=None):
    """RYO: risca no meio; cortinas de franja que abrem para os lados até a maçã
    do rosto; laterais na mandíbula; nuca média."""
    S = []
    placa = (C or {}).get("face_plate")
    for s in (-1, 1):
        # ao longo da risca, da testa até o alto de trás, dos dois lados
        for i in range(13):
            t = i / 12
            th, ph = (s * 5, 34 + 56 * t / 0.7) if t <= 0.7 else (s * 175, 90 - 30 * (t - 0.7) / 0.3)
            if t < 0.28 and s == placa:      # do lado da máscara a cortina é curta e abre: a placa aparece
                flow, stop, ln, sw = (s * 1.0, 0.7, 0.0), 0.58 + 0.04 * t / 0.28, 1.0, (s * 0.7, 0, 0)
            elif t < 0.28:       # cortina da franja: abre para o lado e cai na maçã do rosto
                flow, stop, ln, sw = (s * 0.8, 1.0, 0.0), 0.31 + 0.06 * t / 0.28, 1.1, (s * 0.3, 0, 0)
            elif t <= 0.7:       # para o lado
                flow, stop, ln, sw = (s * 1.0, 0.2, 0.0), 0.12 + 0.04 * rng.random(), 1.5, (0, 0, 0)
            else:                # para trás
                flow, stop, ln, sw = (s * 0.5, -1.0, 0.0), 0.02 + 0.05 * rng.random(), 1.6, (0, 0, 0)
            S.append(dict(theta=th, phi=ph, flow=flow, len=ln, w=0.125, stop_z=stop, sweep=sw,
                          flick=0.015 if t > 0.7 else 0.0))
    # nuca, preenchendo atrás
    for i in range(9):
        th = 180 + (i - 4) * 15
        S.append(dict(theta=th, phi=58, flow=(math.sin(math.radians(th)) * 0.3, -1, 0), len=1.4, w=0.13,
                      stop_z=0.0 + 0.06 * rng.random(), margin=0.05, flick=0.02))
    for s in (-1, 1):
        S.append(dict(theta=s * 66, phi=46, flow=(s * 0.2, 0.3, -1), len=0.9, w=0.085, stop_z=0.16, margin=0.055))
    return S


def style_bob(rng, C=None):
    """MIKA: chanel reto na linha do queixo, pontas curvadas para dentro, franja
    reta curta acima da sobrancelha. Redemoinho no alto da cabeça."""
    S = []
    for th, ph, tg, al in whorl_roots(170, 82, 8, 32, rng, jit=2.0):
        a = abs(_wrap(al))
        flow = (tg.x, tg.y, tg.z)
        if a < 50:
            S.append(dict(theta=th, phi=ph, flow=flow, len=1.2, w=0.12, stop_z=0.585, blunt=True, thick=0.3))
        else:
            S.append(dict(theta=th, phi=ph, flow=flow, len=1.8, w=0.135, stop_z=0.09 + 0.012 * math.cos(math.radians(a)),
                          blunt=True, flick=-0.03, vol=0.05))
    for th, ph, tg, al in whorl_roots(170, 82, 34, 24, rng, jit=2.0):
        a = abs(_wrap(al))
        if a >= 62:
            S.append(dict(theta=th, phi=ph, flow=(tg.x, tg.y, tg.z), len=1.5, w=0.125, stop_z=0.10, blunt=True,
                          flick=-0.025, margin=0.048, vol=0.04))
    S += whorl_cover(170, 82, rng)
    return S


def hair_tie(bm, sp, P, cap_sdf, data):
    """Prendedor do rabo de cavalo: anel de metal com um filete de energia."""
    c = root_on(cap_sdf, P, sp["theta"], sp["phi"])
    ax = Vector(sp["axis"]).normalized()
    r, dep = sp["r"], sp["depth"]
    c = c + ax * (dep * 0.35)
    _cyl(bm, c, ax, r, dep, 24, data, (MAT["GUNMETAL"], 1.0, 0.0, 1.0))
    _ring(bm, c, ax, r * 0.98, r * 1.10, dep * 0.32, 24, data, (MAT["GLOW"], 1.0, 1.0, 0.0))


STYLES = {"swept": style_swept, "hime_pony": style_hime_pony, "center": style_center_part, "bob": style_bob}


# ───────────────────────── módulos da cabeça ─────────────────────────
def _cyl(bm, c, axis, r, depth, segs, data, val, cap=True):
    axis = Vector(axis).normalized()
    u = axis.orthogonal().normalized()
    w = axis.cross(u).normalized()
    top, bot = [], []
    for k in range(segs):
        a = 2 * math.pi * k / segs
        o = u * (r * math.cos(a)) + w * (r * math.sin(a))
        top.append(bm.verts.new(c + o + axis * depth * 0.5)); data.append(val)
        bot.append(bm.verts.new(c + o - axis * depth * 0.5)); data.append(val)
    for k in range(segs):
        bm.faces.new((bot[k], bot[(k + 1) % segs], top[(k + 1) % segs], top[k]))
    if cap:
        bm.faces.new(top)
        bm.faces.new(list(reversed(bot)))
    return top, bot


def _ring(bm, c, axis, r_in, r_out, depth, segs, data, val):
    axis = Vector(axis).normalized()
    u = axis.orthogonal().normalized()
    w = axis.cross(u).normalized()
    layers = []
    for (rr, dz) in ((r_in, -0.5), (r_out, -0.5), (r_out, 0.5), (r_in, 0.5)):
        lay = []
        for k in range(segs):
            a = 2 * math.pi * k / segs
            lay.append(bm.verts.new(c + (u * math.cos(a) + w * math.sin(a)) * rr + axis * depth * dz)); data.append(val)
        layers.append(lay)
    for j in range(4):
        a, b = layers[j], layers[(j + 1) % 4]
        for k in range(segs):
            bm.faces.new((a[k], a[(k + 1) % segs], b[(k + 1) % segs], b[k]))


def _fin(bm, base, tip_up, tip_back, thick, data, val):
    """Aleta (antena) achatada: triângulo com espessura."""
    side = Vector((1, 0, 0)) * thick
    a, b, c = base, base + tip_up, base + tip_back
    vs = [bm.verts.new(p + s) for s in (side, -side) for p in (a, b, c)]
    data.extend([val] * 6)
    f = [(0, 1, 2), (5, 4, 3), (0, 3, 4, 1), (1, 4, 5, 2), (2, 5, 3, 0)]
    for idx in f:
        bm.faces.new([vs[i] for i in idx])


def build_ear_modules(frame, P, sdf, style):
    """Módulos de comunicação no lugar das orelhas: a marca do personagem
    ciborgue (e a desculpa visual do chat de voz do jogo)."""
    bm = bmesh.new()
    data = []
    z, f = 0.385, -0.07
    for s in (-1, 1):
        x = 0.0
        while sdf((s * x, f, z)) < 0 and x < 1.0:
            x += 0.002
        r = style.get("r", 0.105)
        dep = style.get("depth", 0.075)
        c = Vector((s * (x + dep * 0.25), f, z))
        ax = Vector((s, 0, 0))
        _cyl(bm, c, ax, r, dep, 28, data, (MAT["GUNMETAL"], 1.0, 0.0, 1.0))
        _cyl(bm, c + ax * dep * 0.52, ax, r * 0.62, 0.02, 28, data, (MAT["METAL"], 1.0, 0.0, 0.6))
        _ring(bm, c + ax * dep * 0.5, ax, r * 0.66, r * 0.86, 0.022, 28, data, (MAT["GLOW"], 1.0, 1.0, 0.0))
        fin = style.get("fin")
        if fin:
            base = c + Vector((s * dep * 0.2, -r * 0.2, r * 0.45))
            _fin(bm, base, Vector((s * 0.02, -fin[0] * 0.55, fin[0])), Vector((s * 0.02, -fin[1], fin[1] * 0.2)), 0.012,
                 data, (MAT[style.get("fin_mat", "METAL")], 1.0, 0.0, 1.0))
    frame.bm_to_world(bm)
    ob = bm_to_object(bm, "AEars")
    set_data(ob, lambda i, co: data[i])
    weight_rigid(ob, "Head")
    return ob


def build_face_plate(frame, P, head_local, side=-1):
    """Meia máscara metálica (têmpora até a mandíbula de um lado), com abertura
    no olho: o olho robótico aparece pelo buraco."""
    ez = P["eye_z"]
    cx = side * 0.14

    def field(p):
        x = p.x * side
        eye = math.sqrt(((p.x - cx) / 0.115) ** 2 + ((p.z - ez) / 0.085) ** 2) - 1.0
        region = max(0.10 - x, p.z - 0.66, 0.12 - p.z, -0.05 - p.y)
        # recorte diagonal em direção ao queixo
        region = max(region, (0.20 - x) - (0.40 - p.z) * 0.55)
        return max(region, -eye * 0.12)

    bm = head_local.copy()
    # recorte em duas etapas: grosso, subdivide (triângulos 4x menores) e fino;
    # depois alisa a borda junto (Taubin, sem encolher): sai a borda serrilhada
    cut_by_field(bm, lambda p: field(p) - 0.05)
    bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=1, use_grid_fill=True)
    cut_by_field(bm, field)
    relax(bm, 10, factor=0.5, pin_boundary=False, taubin=True)
    inflate(bm, 0.018)
    bm.verts.index_update()          # edge_distance_bm usa v.index: depois do recorte os índices ficam velhos
    bm.verts.ensure_lookup_table()
    edge = edge_distance_bm(bm)
    # G = distância até a borda em 0..5 cm (o filete de energia sai no shader).
    # Dados guardados POR VÉRTICE (dicionário), não por posição na lista: depois de
    # um recorte o BMesh reaproveita as vagas dos vértices apagados e os vértices
    # novos aparecem no meio da sequência.
    val = {v: (MAT["METAL"], min(1.0, edge[v.index] * frame.H / 0.05), 1.0, 1.0) for v in bm.verts}
    solidify_shell(bm, 0.012, val, (MAT["GUNMETAL"], 1.0, 0.0, 1.0))
    frame.bm_to_world(bm)
    data = [val[v] for v in bm.verts]
    ob = bm_to_object(bm, "AFacePlate")
    set_data(ob, lambda i, co: data[i])
    weight_rigid(ob, "Head")
    return ob


def solidify_shell(bm, thick, val, val_in):
    """Espessura feita à mão: casca de dentro (para -normal, faces invertidas) e a
    borda. val: dicionário vértice -> dados (os de dentro recebem val_in)."""
    bm.normal_update()
    outer = list(bm.verts)
    faces = list(bm.faces)
    borda = [e for e in bm.edges if e.is_boundary]
    inner = {}
    for v in outer:
        nv = bm.verts.new(v.co - v.normal * thick)
        inner[v] = nv
        val[nv] = val_in
    for f in faces:
        bm.faces.new([inner[v] for v in reversed(f.verts)])
    for e in borda:
        a, b = e.verts
        f = e.link_faces[0]
        if not any(l.vert is a and l.link_loop_next.vert is b for l in f.loops):
            a, b = b, a                      # na face de fora o laço vai de a para b
        bm.faces.new((b, a, inner[a], inner[b]))
