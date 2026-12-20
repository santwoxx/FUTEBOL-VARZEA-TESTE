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
from mathutils.bvhtree import BVHTree

from anime_common import MAT, bm_to_object, raymarch_sphere, sd_round_cone, set_data, smin, weight_rigid
from athlete_gear import (body_bvh, bone_head, build_boot, copy_region, cut_by_field, inflate, relax, smax,
                          solidify, to_object, weights_of)
from cf_common import log, set_active

# Atletas: ombro largo, braço e perna de quem treina (com 0,85/0,50 o corpo
# masculino saía de adolescente magro, sem o "V" do tronco).
BODY_KINDS = {
    "m": dict(ab.MACRO, muscle=1.0, weight=0.58, height=0.62),
    "f": dict(ab.MACRO, gender=0.0, muscle=0.78, weight=0.47, height=0.50, cupsize=0.40, firmness=0.6),
}
# A camisa é a pele copiada e inflada: o relevo do mamilo do corpo-base passava
# para o tecido (camisa de jogo não marca isso). Achatado na fonte.
BODY_TARGETS = {"nipple-point-decr": 1.0, "nipple-size-decr": 1.0}


def make_body(kind):
    ab.MACRO = BODY_KINDS[kind]
    ab.TARGETS = BODY_TARGETS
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
    """Tira o pé e o tornozelo que ficam dentro da chuteira (a desenhada é mais
    baixa no peito do pé que o pé do corpo, e a pele furava o couro)."""
    wf = weights_of(body, ["LeftFoot", "RightFoot", "LeftLowerLeg", "RightLowerLeg"])
    bm = bmesh.new()
    bm.from_mesh(body.data)
    bm.verts.ensure_lookup_table()
    faces = [f for f in bm.faces if all(wf[v.index] > 0.5 and v.co.z < 0.125 for v in f.verts)]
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
def neck_slice(bvh, R, dz, n=32):
    """Pescoço na altura da junta + dz, medido de fora para dentro (corpo e cabeça
    anime juntos: o pescoço da cabeça é mais grosso que o do corpo). Devolve o
    centro (no plano) e o maior raio."""
    z = R.neck.z + dz
    c0 = Vector((R.neck.x, R.neck.y + 0.01, z))
    pts = []
    for k in range(n):
        a = 2 * math.pi * k / n
        d = Vector((math.cos(a), math.sin(a), 0.0))
        hit = bvh.ray_cast(c0 + d * 0.20, -d, 0.20)
        if hit[0] is not None:
            pts.append(hit[0])
    if len(pts) < n // 2:
        return c0, 0.06
    c = Vector((sum(p.x for p in pts) / len(pts), sum(p.y for p in pts) / len(pts), z))
    return c, max((Vector((p.x, p.y, z)) - c).length for p in pts)


def build_jersey(body, R, sleeve=0.15, collar="crew", neck_bvh=None):
    W = lambda *n: weights_of(body, list(n))
    wt = W("Chest", "Spine", "LeftShoulder", "RightShoulder", "Hips", "LeftUpperArm", "RightUpperArm")
    co = [v.co for v in body.data.vertices]
    nz, ny = R.neck.z, R.neck.y
    hip_cut = R.hips.z + 0.075
    # Gola careca que abraça a base do pescoço. O corte antigo era um plano
    # (z > pescoço - 5,5 cm): passava reto pelos ombros, deixava o trapézio de
    # fora e a camisa parecia um "ombro a ombro".
    # medido logo abaixo da junta: o queixo fica só ~2 cm acima dela, e mais
    # alto a fatia pegava a mandíbula (gola larga demais)
    nc, nr = neck_slice(neck_bvh or body_bvh(body), R, -0.008)
    rc = nr + 0.012
    # Quem é braço decide o PESO do osso (vértice do corpo mais próximo), não a
    # posição: no corpo feminino a cintura fica dentro do "x do ombro" e a regra
    # da manga abria um buraco na lateral da camisa.
    kd = KDTree(len(co))
    for i, c in enumerate(co):
        kd.insert(c, i)
    kd.balance()
    w_arm = {s: W(R.side[s]["pre"] + "UpperArm", R.side[s]["pre"] + "LowerArm", R.side[s]["pre"] + "Hand") for s in (-1, 1)}

    def field(p):
        frente = p.y < nc.y
        d = math.hypot(p.x - nc.x, p.y - nc.y)
        # Gola careca = um anel inclinado em volta da base do pescoço: 5 cm abaixo
        # da junta na frente (logo acima da fúrcula), na altura da 7ª vértebra
        # atrás. Um cilindro reto em volta do pescoço descia pelo peito e a gola
        # saía quadrada.
        cos_f = -(p.y - nc.y) / d if d > 1e-6 else 1.0
        z_gola = nz - 0.0225 - 0.0275 * cos_f
        col = min(rc + 0.045 - d, p.z - z_gola)
        col = max(col, p.z - (nz + 0.03))
        if collar == "v" and frente:
            col = max(col, min(p.z - (nz - 0.14 + 0.85 * abs(p.x - nc.x)), rc + 0.05 - d))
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


def medir_pes(body):
    """Medidas de cada pé do corpo MPFB, ANTES de drop_feet tirar a sola: ponta e
    calcanhar (no chão), largura na base dos dedos e no calcanhar, e o chão."""
    co = [v.co.copy() for v in body.data.vertices]
    out = {}
    for s, pre in ((-1, "Left"), (1, "Right")):
        wf = weights_of(body, [pre + "Foot"])
        P = [co[i] for i in range(len(co)) if wf[i] > 0.5 and s * co[i].x > 0.02]
        y0, y1 = min(p.y for p in P), max(p.y for p in P)          # -Y é a frente
        L = y1 - y0

        def faixa(a, b):
            q = [p for p in P if y0 + a * L <= p.y <= y0 + b * L and p.z < 0.07]
            return q or P
        xm = lambda Q: sum(p.x for p in Q) / len(Q)
        larg = lambda Q: max(p.x for p in Q) - min(p.x for p in Q)
        out[s] = dict(toe=Vector((xm(faixa(0.0, 0.08)), y0, 0.0)), heel=Vector((xm(faixa(0.9, 1.0)), y1, 0.0)),
                      w_ball=larg(faixa(0.22, 0.34)), w_heel=larg(faixa(0.75, 0.88)), floor=min(p.z for p in P))
        log("pé", pre, f"comprimento {L:.3f}", f"dedos {out[s]['w_ball']:.3f}", f"calcanhar {out[s]['w_heel']:.3f}")
    return out


def _suave(pts, t):
    """Interpola (t, valor) com degrau suave entre os pontos."""
    if t <= pts[0][0]:
        return pts[0][1]
    for (t0, a), (t1, b) in zip(pts, pts[1:]):
        if t <= t1:
            k = (t - t0) / (t1 - t0)
            return a + (b - a) * k * k * (3 - 2 * k)
    return pts[-1][1]


def build_boot_sdf(body, S, pe):
    """Chuteira desenhada (forma implícita), no lugar do pé fundido em voxel, que
    saía uma 'pata' com os dedos marcados. Sola com a ponta levantada, calcanhar,
    peito do pé, biqueira e um cano de meia justo no tornozelo. Tamanho tirado do
    pé do próprio corpo (medir_pes)."""
    pre, an = S["pre"], S["an"]
    heel, toe = pe["heel"], pe["toe"]
    ax = Vector((toe.x - heel.x, toe.y - heel.y, 0.0))
    L0 = ax.length
    ax.normalize()
    lat = Vector((-ax.y, ax.x, 0.0))
    z0 = pe["floor"]
    L = L0 + 0.008 + 0.018                                   # couro atrás do calcanhar e na frente dos dedos
    o = heel - ax * 0.008
    rh = pe["w_heel"] * 0.5 + 0.007
    rb = pe["w_ball"] * 0.5 + 0.006
    rt = rb * 0.58
    ub, ut = 0.70 * L, L - rt
    wl = weights_of(body, [pre + "LowerLeg"])
    leg_r = limb_radius(body, lambda i: wl[i] > 0.3 and S["an"].x * body.data.vertices[i].co.x > 0,
                        Vector((an.x, an.y, z0 + 0.15)), (0, 0, 1)) + 0.004
    xa, ya = an.x, an.y + 0.004
    perfil = [(0.0, 0.078), (0.22, 0.096), (0.40, 0.090), (0.58, 0.064), (0.76, 0.047), (0.92, 0.036), (1.0, 0.024)]

    def sdf(p):
        x, y, z = p
        d = Vector((x - o.x, y - o.y, 0.0))
        u, v = d.dot(ax), d.dot(lat)
        t = u / L
        zl = z - z0 - 0.012 * max(0.0, (t - 0.78) / 0.22) ** 2     # ponta levantada
        q = (u, v, 0.0)
        contorno = min(sd_round_cone(q, (rh, 0, 0), (ub, 0, 0), rh, rb), sd_round_cone(q, (ub, 0, 0), (ut, 0, 0), rb, rt))
        sola = smax(contorno, abs(zl - 0.009) - 0.009, k=0.002)
        cabedal = smax(contorno + 0.003, zl - _suave(perfil, t), 0.004 - zl, k=0.010)
        cano = smax(math.hypot(x - xa, y - ya) - leg_r, z - (z0 + 0.21), z0 + 0.03 - z, k=0.008)
        return smin(smin(sola, cabedal, 0.006), cano, 0.035)

    centro = o + ax * (0.34 * L)
    bm = raymarch_sphere(sdf, (centro.x, centro.y, z0 + 0.07), segs=96, rings=64, rmax=0.36)
    tmp = bm_to_object(bm, pre + "BootVol")
    set_active(tmp)
    m = tmp.modifiers.new("Vox", "REMESH")
    m.mode = "VOXEL"
    m.voxel_size = 0.0075                                  # 4,5 mm dobrava a malha do personagem
    m.adaptivity = 0.0
    bpy.ops.object.modifier_apply(modifier=m.name)
    bm = bmesh.new()
    bm.from_mesh(tmp.data)
    bpy.data.objects.remove(tmp)
    relax(bm, 6, 0.5, pin_boundary=False, taubin=True)
    # boca do cano: mais alta atrás (como a da chuteira antiga)
    cut_by_field(bm, lambda p: p.z - (z0 + 0.165 + (p.y - an.y) * 0.35))
    for v in bm.verts:                                       # sola plana, encostada no chão
        if v.co.z < z0 + 0.004:
            v.co.z = z0 + (v.co.z - z0) * 0.25
    boot, _ = to_object(bm, pre + "Boot")
    solidify(boot, 0.004)
    # Pesos: a chuteira é do pé; só o cano, subindo, passa para a canela (o pé
    # do corpo já saiu, e o vizinho mais próximo dos dedos era o tornozelo)
    gf, gl = boot.vertex_groups.new(name=pre + "Foot"), boot.vertex_groups.new(name=pre + "LowerLeg")
    for v in boot.data.vertices:
        u = (Vector((v.co.x - o.x, v.co.y - o.y, 0.0))).dot(ax) / L
        k = max(0.0, min(1.0, (v.co.z - (z0 + 0.10)) / 0.08)) * max(0.0, min(1.0, (0.55 - u) / 0.15))
        k = k * k * (3 - 2 * k)
        if k < 0.999:
            gf.add([v.index], 1.0 - k, "REPLACE")
        if k > 0.001:
            gl.add([v.index], k, "REPLACE")
    return boot


def build_boots(body, R, pes=None):
    co = [v.co.copy() for v in body.data.vertices]
    W = lambda *n: weights_of(body, list(n))
    out = []
    for s in (-1, 1):
        S = R.side[s]
        lado = lambda i, s=s: s * co[i].x > 0.02
        if pes:
            b = build_boot_sdf(body, S, pes[s])
        else:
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


def collar(body, R, neck_bvh=None):
    """Anel cibernético no pescoço, logo acima da gola da camisa (preso ao
    pescoço). O raio vem do pescoço de verdade (corpo + cabeça), não do corpo só."""
    nc, r = neck_slice(neck_bvh or body_bvh(body), R, 0.012)
    c = Vector((nc.x, nc.y, nc.z))
    a = ring_part("Collar", c, (0, 0.18, 1), r * 0.96, r + 0.010, 0.020, "GUNMETAL", "Neck")
    b = ring_part("CollarGlow", c + Vector((0, 0, 0.003)), (0, 0.18, 1), r + 0.004, r + 0.013, 0.007, "GLOW", "Neck", glow=1.0)
    return [a, b]


def neck_bvh_of(body, head):
    """BVH do corpo e da cabeça anime juntos (para medir o pescoço)."""
    vs, fs = [], []
    for ob in (body, head):
        if ob is None:
            continue
        mw = ob.matrix_world
        k = len(vs)
        vs += [mw @ v.co for v in ob.data.vertices]
        fs += [tuple(k + i for i in p.vertices) for p in ob.data.polygons]
    return BVHTree.FromPolygons(vs, fs)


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


def build_outfit(body, rig, preset, pes=None, head=None):
    """Monta tudo do pescoço para baixo. Devolve (Rig, peças). pes: medir_pes(),
    feito antes de drop_feet (chuteira desenhada); head: a cabeça anime (gola)."""
    R = Rig(rig)
    recolor = {}
    nb = neck_bvh_of(body, head)
    parts = [build_jersey(body, R, sleeve=preset.get("sleeve", 0.15), collar=preset.get("collar", "crew"), neck_bvh=nb),
             build_shorts(body, R)]
    parts += build_boots(body, R, pes)
    mech = preset.get("mech", {})
    for s in mech.get("arms", []):
        parts += mech_arm(body, R, s, preset.get("sleeve", 0.15), recolor)
    if mech.get("legs"):
        parts += mech_legs(body, R, recolor)
    else:
        parts += shin_guards(body, R)
    for s in mech.get("pads", []):
        parts.append(shoulder_pad(body, R, s))
    parts += collar(body, R, nb)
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
