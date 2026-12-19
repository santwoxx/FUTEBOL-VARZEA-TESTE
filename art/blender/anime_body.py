"""Corpo do personagem anime-ciborgue: o corpo MPFB no rig do jogo, uniforme
(camisa, calção, meião, chuteira) e as partes robóticas.

As roupas e as placas são cópias recortadas da pele (técnica do athlete_gear):
herdam os pesos dos ossos e deformam junto, sem atravessar. Peças mecânicas
"de verdade" (anéis de junta, colar) ficam presas a um osso só, rígidas.
"""
import math

import bmesh
import bpy
from mathutils import Vector
from mathutils.kdtree import KDTree

import athlete_body as ab
from anime_common import MAT, bm_to_object, set_data, weight_rigid
from athlete_gear import (body_bvh, bone_head, build_boot, copy_region, cut_by_field, inflate, relax, smax,
                          to_object, weights_of)
from cf_common import log, set_active

BODY_KINDS = {
    "m": dict(ab.MACRO, muscle=0.85, weight=0.50, height=0.62),
    "f": dict(ab.MACRO, gender=0.0, muscle=0.55, weight=0.42, height=0.50, cupsize=0.40, firmness=0.6),
}


def make_body(kind):
    ab.MACRO = BODY_KINDS[kind]
    return ab.build_body()


def remove_head(body):
    """Some com a cabeça realista; o pescoço fica (a cabeça anime encaixa nele)."""
    wh = weights_of(body, ["Head"])
    bm = bmesh.new()
    bm.from_mesh(body.data)
    bm.verts.ensure_lookup_table()
    faces = [f for f in bm.faces if all(wh[v.index] > 0.55 for v in f.verts)]
    bmesh.ops.delete(bm, geom=faces, context="FACES_ONLY")
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context="VERTS")
    bm.to_mesh(body.data)
    bm.free()


def drop_feet(body):
    wf = weights_of(body, ["LeftFoot", "RightFoot"])
    bm = bmesh.new()
    bm.from_mesh(body.data)
    bm.verts.ensure_lookup_table()
    faces = [f for f in bm.faces if all(wf[v.index] > 0.97 and v.co.z < 0.10 for v in f.verts)]
    bmesh.ops.delete(bm, geom=faces, context="FACES_ONLY")
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context="VERTS")
    bm.to_mesh(body.data)
    bm.free()


class Rig:
    """Juntas do corpo no espaço do mundo (Blender)."""
    def __init__(self, rig):
        g = lambda n: bone_head(rig, n)
        self.hips, self.spine, self.chest, self.neck, self.head = g("Hips"), g("Spine"), g("Chest"), g("Neck"), g("Head")
        self.side = {}
        for s, pre in ((-1, "Left"), (1, "Right")):
            self.side[s] = dict(pre=pre, sh=g(pre + "UpperArm"), el=g(pre + "LowerArm"), wr=g(pre + "Hand"),
                                hip=g(pre + "UpperLeg"), kn=g(pre + "LowerLeg"), an=g(pre + "Foot"),
                                clav=g(pre + "Shoulder"))


def shell(body, name, mask, field, offset, thick, relax_iters=4, use_normal=False):
    bm = copy_region(body, mask)
    cut_by_field(bm, field, use_normal=use_normal)
    if not bm.faces:
        log("AVISO: casca vazia", name)
        bm.free()
        return None, None
    relax(bm, relax_iters)
    inflate(bm, offset)
    ob, edge = to_object(bm, name, body)
    if thick:
        set_active(ob)
        mod = ob.modifiers.new("Solid", "SOLIDIFY")
        mod.thickness = thick
        mod.offset = 1.0
        mod.use_rim = True
        mod.use_even_offset = False
        mod.use_quality_normals = True
        # a borda e a face de dentro herdam o "edge" do vértice de origem
        n0 = len(ob.data.vertices)
        bpy.ops.object.modifier_apply(modifier=mod.name)
        n1 = len(ob.data.vertices)
        edge = edge + [edge[i % n0] for i in range(n0, n1)] if n1 == 2 * n0 else edge + [0.0] * (n1 - n0)
    return ob, edge


def arm_t(p, S):
    """Distância ao longo do braço a partir do ombro (projeção no eixo ombro->cotovelo)."""
    ax = (S["el"] - S["sh"]).normalized()
    return (p - S["sh"]).dot(ax)


# ───────────────────────── uniforme ─────────────────────────
def build_jersey(body, R, sleeve=0.15, collar="crew"):
    W = lambda *n: weights_of(body, list(n))
    wt = W("Chest", "Spine", "LeftShoulder", "RightShoulder", "Hips", "LeftUpperArm", "RightUpperArm")
    co = [v.co for v in body.data.vertices]
    nz, ny = R.neck.z, R.neck.y
    hip_cut = R.hips.z + 0.075
    # Quem é braço decide o PESO do osso (vértice do corpo mais próximo), não a
    # posição: no corpo feminino a cintura fica dentro do "x do ombro" e a regra
    # da manga abria um buraco na lateral da camisa.
    kd = KDTree(len(co))
    for i, c in enumerate(co):
        kd.insert(c, i)
    kd.balance()
    w_arm = {s: W(R.side[s]["pre"] + "UpperArm", R.side[s]["pre"] + "LowerArm", R.side[s]["pre"] + "Hand") for s in (-1, 1)}

    def field(p):
        back = max(0.0, min(1.0, (p.y - ny + 0.02) / 0.09))
        col = p.z - (nz - 0.055 + 0.03 * back)
        if collar == "v":
            col = max(col, p.z - (nz - 0.12 + 0.6 * abs(p.x) + 0.08 * back) if p.y < ny else col)
        f = max(col, hip_cut - p.z)
        s = 1 if p.x > 0 else -1
        if w_arm[s][kd.find(p)[1]] > 0.5:
            f = max(f, arm_t(p, R.side[s]) - sleeve)
        return f
    ob, edge = shell(body, "Jersey", lambda i: wt[i] > 0.3 and co[i].z > R.hips.z - 0.05, field, 0.011, 0.005, relax_iters=5)
    # Painel raglan (cor secundária): do colarinho em diagonal até a axila, mais a
    # manga. Vai como CAMPO contínuo (o shader corta em 0,5), não como material
    # por vértice: assim a divisa sai reta, sem o serrilhado dos triângulos.
    set_data(ob, lambda i, c: (MAT["JERSEY"], *cloth_fields(edge[i], raglan(c, R)), 1))
    return ob


def cloth_fields(edge, panel):
    """G = distância até a barra (0..1 = 0..5 cm); B = campo do painel (0,5 na divisa,
    1 cm de rampa para cada lado). O shader (anime.js) desenha barra, filete de
    energia e painel a partir desses dois números."""
    return min(1.0, edge / 0.05), max(0.0, min(1.0, 0.5 + panel / 0.02))


def raglan(c, R):
    """> 0 dentro do painel: acima da diagonal colarinho -> axila, ou já na manga
    (além da junta do ombro em x). Só geometria: o peso dos ossos perto da axila
    é irregular e deixava a divisa 'rasgada'."""
    linha = c.z - (R.neck.z - 0.06 - 0.78 * abs(c.x))
    s = 1 if c.x > 0 else -1
    manga = abs(c.x) - (abs(R.side[s]["sh"].x) + 0.012)
    return max(linha, manga)


def build_shorts(body, R):
    W = lambda *n: weights_of(body, list(n))
    wt = W("Hips", "LeftUpperLeg", "RightUpperLeg", "Spine")
    co = [v.co for v in body.data.vertices]
    top = R.hips.z + 0.085
    bot = R.side[1]["kn"].z + 0.20

    def field(p):
        return max(p.z - top, bot - p.z)
    ob, edge = shell(body, "Shorts", lambda i: wt[i] > 0.3 and co[i].z < top + 0.05 and co[i].z > bot - 0.05, field,
                     0.016, 0.006, relax_iters=5)
    # boca da perna um pouco aberta
    me = ob.data
    for v in me.vertices:
        e = edge[v.index]
        if v.co.z < R.hips.z - 0.05 and e < 0.06:
            s = 1 if v.co.x > 0 else -1
            c = R.side[s]["hip"]
            d = Vector((v.co.x - c.x, v.co.y - c.y, 0))
            if d.length > 1e-6:
                v.co += d.normalized() * (0.06 - e) * 0.22

    def data(i, c):
        s = 1 if c.x > 0 else -1
        hp = R.side[s]["hip"]
        # faixa lateral: do lado de fora da coxa, centrada na linha do quadril
        faixa = min(0.024 - abs(c.y - hp.y), s * (c.x - hp.x) * 2.0 - 0.03)
        return (MAT["SHORTS"], *cloth_fields(edge[i], faixa), 1)
    set_data(ob, data)
    return ob


def build_boots(body, R):
    co = [v.co.copy() for v in body.data.vertices]
    W = lambda *n: weights_of(body, list(n))
    out = []
    for s in (-1, 1):
        S = R.side[s]
        lado = lambda i, s=s: s * co[i].x > 0.02
        b = build_boot(body, co, W, S["an"], S["pre"], lado)
        floor = min(v.co.z for v in b.data.vertices)

        # G = altura acima do chão (0..1 = 0..5 cm): o shader pinta a sola e o filete
        set_data(b, lambda i, c, floor=floor: (MAT["BOOT"], max(0.0, min(1.0, (c.z - floor) / 0.05)), 0, 1))
        out.append(b)
    return out


# ───────────────────────── peças robóticas ─────────────────────────
def plate(body, name, mask, field, offset, thick, mat="METAL", glow_band=(0.006, 0.010), relax_iters=5, use_normal=False):
    ob, edge = shell(body, name, mask, field, offset, thick, relax_iters, use_normal)
    if ob is None:
        return None
    # G = distância até a borda (0..1 = 0..5 cm): o shader acende um filete a
    # 5-9 mm da borda, na cor do personagem (B = 1)
    set_data(ob, lambda i, c: (MAT[mat], min(1.0, edge[i] / 0.05), 1, 1))
    return ob


def ring_part(name, center, axis, r_in, r_out, depth, mat, bone, glow=0.0, segs=24):
    bm = bmesh.new()
    axis = Vector(axis).normalized()
    u = axis.orthogonal().normalized()
    w = axis.cross(u).normalized()
    layers = []
    for rr, dz in ((r_in, -0.5), (r_out, -0.5), (r_out, 0.5), (r_in, 0.5)):
        layers.append([bm.verts.new(center + (u * math.cos(2 * math.pi * k / segs) + w * math.sin(2 * math.pi * k / segs)) * rr
                                    + axis * depth * dz) for k in range(segs)])
    for j in range(4):
        a, b = layers[j], layers[(j + 1) % 4]
        for k in range(segs):
            bm.faces.new((a[k], a[(k + 1) % segs], b[(k + 1) % segs], b[k]))
    ob = bm_to_object(bm, name)
    set_data(ob, lambda i, c: (MAT[mat], 1, glow, 0.0 if glow else 1.0))
    weight_rigid(ob, bone)
    return ob


def limb_radius(body, mask, center, axis):
    co = [v.co for v in body.data.vertices]
    ax = Vector(axis).normalized()
    rs = []
    for i, p in enumerate(co):
        if mask(i):
            d = p - center
            if abs(d.dot(ax)) < 0.02:
                rs.append((d - ax * d.dot(ax)).length)
    return max(rs) if rs else 0.05


def mech_arm(body, R, s, sleeve, recolor):
    """Braço mecânico: placas no braço e antebraço, anéis no cotovelo e no
    punho, mão sintética. A pele embaixo vira o 'miolo' escuro da máquina."""
    S = R.side[s]
    pre = S["pre"]
    W = lambda *n: weights_of(body, list(n))
    wu, wl, wh = W(pre + "UpperArm"), W(pre + "LowerArm"), W(pre + "Hand")
    co = [v.co for v in body.data.vertices]
    parts = []
    el, wr, sh = S["el"], S["wr"], S["sh"]
    ax_u = (el - sh).normalized()
    ax_l = (wr - el).normalized()
    up_len = (el - sh).length
    parts.append(plate(body, pre + "ArmUp", lambda i: wu[i] > 0.4,
                       lambda p: max(sleeve + 0.012 - arm_t(p, S), arm_t(p, S) - (up_len - 0.035)),
                       0.010, 0.008, mat="GUNMETAL"))
    tl = lambda p: (p - el).dot(ax_l)
    lo_len = (wr - el).length
    parts.append(plate(body, pre + "ArmLo", lambda i: wl[i] > 0.4,
                       lambda p: max(0.030 - tl(p), tl(p) - (lo_len - 0.030)), 0.011, 0.008, mat="METAL"))
    r_el = limb_radius(body, lambda i: wu[i] + wl[i] > 0.5, el, ax_u)
    parts.append(ring_part(pre + "ElbowRing", el, ax_u, r_el * 0.8, r_el + 0.012, 0.032, "GUNMETAL", pre + "LowerArm"))
    parts.append(ring_part(pre + "ElbowGlow", el, ax_u, r_el + 0.004, r_el + 0.015, 0.008, "GLOW", pre + "LowerArm", glow=1.0))
    r_wr = limb_radius(body, lambda i: wl[i] + wh[i] > 0.5, wr, ax_l)
    parts.append(ring_part(pre + "WristGlow", wr - ax_l * 0.018, ax_l, r_wr * 0.9, r_wr + 0.010, 0.010, "GLOW", pre + "LowerArm", glow=1.0))
    # O braço inteiro (até debaixo da manga) vira o miolo escuro da máquina; a mão
    # de metal é o CAMPO G (peso do osso da mão) cortado em 0,5 no shader: divisa
    # lisa no punho, sem os dentes da troca de material vértice a vértice.
    for i, p in enumerate(co):
        if wu[i] + wl[i] + wh[i] > 0.5:
            recolor[i] = (MAT["CORE"], max(0.0, min(1.0, 0.5 + (wh[i] - 0.5) * 2.0)), 0, 1)
    return [p for p in parts if p]


def mech_legs(body, R, recolor):
    """Pernas mecânicas do joelho para baixo (a canela inteira vira placa)."""
    W = lambda *n: weights_of(body, list(n))
    parts = []
    co = [v.co for v in body.data.vertices]
    for s in (-1, 1):
        S = R.side[s]
        pre = S["pre"]
        wl = W(pre + "LowerLeg")
        kn, an = S["kn"], S["an"]
        parts.append(plate(body, pre + "Calf", lambda i, wl=wl: wl[i] > 0.4,
                           lambda p, kn=kn, an=an: max(p.z - (kn.z - 0.050), (an.z + 0.115) - p.z),
                           0.013, 0.009, mat="METAL", glow_band=(0.008, 0.013)))
        wk = W(pre + "UpperLeg", pre + "LowerLeg")
        cj = kn + Vector((0, -0.05, 0.005))
        parts.append(plate(body, pre + "KneeCap", lambda i, wk=wk, s=s: s * co[i].x > 0.02 and wk[i] > 0.4,
                           lambda p, cj=cj, kn=kn: smax(math.sqrt((p.x - cj.x) ** 2 + ((p.z - cj.z) / 1.25) ** 2) - 0.062,
                                                        p.y - (kn.y - 0.015), k=0.008),
                           0.020, 0.010, mat="GUNMETAL", glow_band=(0.004, 0.008), relax_iters=8))
        for i, p in enumerate(co):
            if wl[i] > 0.3 and p.z > an.z + 0.03:
                recolor[i] = (MAT["CORE"], 0, 0, 1)
    return [p for p in parts if p]


def shin_guards(body, R):
    W = lambda *n: weights_of(body, list(n))
    parts = []
    for s in (-1, 1):
        S = R.side[s]
        wl = W(S["pre"] + "LowerLeg")
        kn, an = S["kn"], S["an"]
        # placa estreita só na frente da canela (o meião do time aparece dos lados)
        parts.append(plate(body, S["pre"] + "Shin", lambda i, wl=wl: wl[i] > 0.4,
                           lambda p, kn=kn, an=an: smax(p.z - (kn.z - 0.10), (an.z + 0.16) - p.z,
                                                        p.y - (kn.y - 0.022), k=0.012),
                           0.012, 0.008, mat="GUNMETAL", relax_iters=6))
    return [p for p in parts if p]


def shoulder_pad(body, R, s):
    S = R.side[s]
    pre = S["pre"]
    W = lambda *n: weights_of(body, list(n))
    w_b = W(pre + "UpperArm", pre + "Shoulder", "Chest")
    co = [v.co for v in body.data.vertices]
    ombro = S["sh"]
    c = ombro + Vector((s * 0.035, 0.0, 0.035))
    fora = Vector((s * 0.80, 0.0, 0.60))

    def f(p, n):
        d = p - c
        el = math.sqrt(d.x ** 2 + (d.y / 0.92) ** 2 + (d.z / 1.08) ** 2) - 0.118
        return smax(el, 0.118 - s * p.x, (ombro.z - 0.10) - p.z, (0.15 - n.dot(fora)) * 0.06, k=0.01)
    return plate(body, pre + "ShoulderPad", lambda i: s * co[i].x > 0.02 and w_b[i] > 0.3 and co[i].z > ombro.z - 0.22,
                 f, 0.026, 0.010, mat="GUNMETAL", glow_band=(0.006, 0.010), relax_iters=8, use_normal=True)


def collar(body, R):
    """Anel cibernético na base do pescoço (preso ao pescoço)."""
    c = R.neck + Vector((0, 0.004, -0.018))
    r = limb_radius(body, lambda i: True, R.neck + Vector((0, 0, 0.01)), (0, 0, 1))
    r = min(r, 0.075)
    a = ring_part("Collar", c, (0, 0.18, 1), r * 0.92, r + 0.014, 0.026, "GUNMETAL", "Neck")
    b = ring_part("CollarGlow", c + Vector((0, 0, 0.004)), (0, 0.18, 1), r + 0.006, r + 0.017, 0.008, "GLOW", "Neck", glow=1.0)
    return [a, b]


def spine_light(body, R):
    """Faixa de luz vertical nas costas, encostada na camisa."""
    bvh = body_bvh(body)
    z = R.chest.z + 0.08
    hit = bvh.ray_cast(Vector((0, R.chest.y + 0.30, z)), Vector((0, -1, 0)), 1.0)
    y = (hit[0].y if hit[0] is not None else R.chest.y + 0.11) + 0.018
    bm = bmesh.new()
    c = Vector((0, y, z))
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co = c + Vector((v.co.x * 0.012, v.co.y * 0.010, v.co.z * 0.20))
    ob = bm_to_object(bm, "SpineLight")
    set_data(ob, lambda i, co: (MAT["GLOW"], 1, 1, 0.0))
    weight_rigid(ob, "Chest")
    return ob


def build_outfit(body, rig, preset):
    """Monta tudo do pescoço para baixo. Devolve (Rig, peças)."""
    R = Rig(rig)
    recolor = {}
    parts = [build_jersey(body, R, sleeve=preset.get("sleeve", 0.15), collar=preset.get("collar", "crew")),
             build_shorts(body, R)]
    parts += build_boots(body, R)
    mech = preset.get("mech", {})
    for s in mech.get("arms", []):
        parts += mech_arm(body, R, s, preset.get("sleeve", 0.15), recolor)
    if mech.get("legs"):
        parts += mech_legs(body, R, recolor)
    else:
        parts += shin_guards(body, R)
    for s in mech.get("pads", []):
        parts.append(shoulder_pad(body, R, s))
    parts += collar(body, R)
    parts.append(spine_light(body, R))
    parts = [p for p in parts if p]

    co = [v.co for v in body.data.vertices]
    wl = weights_of(body, ["LeftLowerLeg", "RightLowerLeg"])
    sock_top = R.side[1]["kn"].z - 0.05
    synth = preset.get("synthetic_skin", False)

    def data(i, c):
        if i in recolor:
            return recolor[i]
        # G = campo do meião (> 0,5 = meião; 0,5..0,75 = punho na cor secundária)
        meia = max(0.0, min(1.0, 0.5 + (sock_top - c.z) / 0.08)) if wl[i] > 0.3 else 0.0
        return (MAT["SKIN"], meia, 0, 1)
    set_data(body, data)
    return R, parts
