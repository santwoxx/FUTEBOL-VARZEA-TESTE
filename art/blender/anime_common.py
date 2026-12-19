"""Personagens anime-ciborgue: o que todos os módulos dividem.

O personagem sai do Blender como UMA malha com esqueleto. Em vez de vários
materiais, cada vértice carrega o atributo `_cfd` (vira `_cfd` no glTF):

    R  qual "material" é (MAT abaixo)
    G  parâmetro do material: no cabelo, a posição ao longo da mecha (0 raiz,
       1 ponta); no resto, 1
    B  brilho (0..1): onde a cor de energia acende
    A  espessura do contorno (0 = sem contorno, 1 = normal)

O shader do navegador (frontend/visual/anime.js) troca o ID por uma cor da
paleta. Assim a cor do time, o tom de pele e a cor do cabelo são uniforms:
um desenho só serve para qualquer time e qualquer personalização, e o boneco
inteiro sai em UMA chamada de desenho (mais uma para o contorno).
"""
import math

import bmesh
import bpy
from mathutils import Vector

ATTR = "_cfd"

MAT = {
    "SKIN": 0, "FACE": 1, "JERSEY": 2, "TRIM": 3, "SHORTS": 4, "SOCKS": 5,
    "BOOT": 6, "SOLE": 7, "METAL": 8, "GUNMETAL": 9, "CORE": 10, "GLOW": 11,
    "HAIR": 12, "VISOR": 13, "ACCENT": 14, "INNER": 15,
}


def ensure_attr(me):
    if ATTR not in me.attributes:
        me.attributes.new(ATTR, "FLOAT_COLOR", "POINT")
    return me.attributes[ATTR]


def set_data(ob, fn):
    """fn(indice, co) -> (mat, param, brilho, contorno) para cada vértice."""
    me = ob.data
    at = ensure_attr(me)
    vals = []
    for v in me.vertices:
        m, p, g, o = fn(v.index, v.co)
        vals += (float(m), float(p), float(g), float(o))
    at.data.foreach_set("color", vals)


def set_uniform(ob, mat, param=1.0, glow=0.0, outline=1.0):
    set_data(ob, lambda i, co: (MAT[mat] if isinstance(mat, str) else mat, param, glow, outline))


def get_data(ob):
    at = ensure_attr(ob.data)
    flat = [0.0] * (len(ob.data.vertices) * 4)
    at.data.foreach_get("color", flat)
    return [tuple(flat[i * 4:i * 4 + 4]) for i in range(len(ob.data.vertices))]


def weight_rigid(ob, bone):
    """A peça inteira presa a um osso só (peças mecânicas não esticam)."""
    for g in list(ob.vertex_groups):
        ob.vertex_groups.remove(g)
    ob.vertex_groups.new(name=bone).add(list(range(len(ob.data.vertices))), 1.0, "REPLACE")


def bm_to_object(bm, name):
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    return ob


def smin(a, b, k):
    """União suave (polinomial)."""
    h = max(k - abs(a - b), 0.0) / k
    return min(a, b) - h * h * k * 0.25


def smax(a, b, k):
    return -smin(-a, -b, k)


def sd_ellipsoid(p, c, r):
    px, py, pz = (p[0] - c[0]) / r[0], (p[1] - c[1]) / r[1], (p[2] - c[2]) / r[2]
    k0 = math.sqrt(px * px + py * py + pz * pz)
    k1 = math.sqrt((px / r[0]) ** 2 + (py / r[1]) ** 2 + (pz / r[2]) ** 2)
    if k1 < 1e-9:
        return -min(r)
    return k0 * (k0 - 1.0) / k1


def sd_capsule(p, a, b, r):
    pa = [p[i] - a[i] for i in range(3)]
    ba = [b[i] - a[i] for i in range(3)]
    h = max(0.0, min(1.0, sum(pa[i] * ba[i] for i in range(3)) / sum(x * x for x in ba)))
    return math.sqrt(sum((pa[i] - ba[i] * h) ** 2 for i in range(3))) - r


def sd_round_cone(p, a, b, r1, r2):
    """Cone de pontas arredondadas (Inigo Quilez)."""
    ba = [b[i] - a[i] for i in range(3)]
    l2 = sum(x * x for x in ba)
    rr = r1 - r2
    a2 = l2 - rr * rr
    il2 = 1.0 / l2
    pa = [p[i] - a[i] for i in range(3)]
    y = sum(pa[i] * ba[i] for i in range(3))
    z = y - l2
    q = [pa[i] * l2 - ba[i] * y for i in range(3)]
    x2 = sum(x * x for x in q)
    y2 = y * y * l2
    z2 = z * z * l2
    k = math.copysign(1.0, rr) * rr * rr * x2
    if math.copysign(1.0, z) * a2 * z2 > k:
        return math.sqrt(x2 + z2) * il2 - r2
    if math.copysign(1.0, y) * a2 * y2 < k:
        return math.sqrt(x2 + y2) * il2 - r1
    return (math.sqrt(max(0.0, x2 * a2 * il2)) + y * rr) * il2 - r1


def grad(sdf, p, e=1e-3):
    g = Vector((sdf((p[0] + e, p[1], p[2])) - sdf((p[0] - e, p[1], p[2])),
                sdf((p[0], p[1] + e, p[2])) - sdf((p[0], p[1] - e, p[2])),
                sdf((p[0], p[1], p[2] + e)) - sdf((p[0], p[1], p[2] - e))))
    return g.normalized() if g.length > 1e-12 else Vector((0, 0, 1))


def raymarch_sphere(sdf, center, segs=80, rings=56, rmax=2.0):
    """Malha fechada da superfície sdf = 0 vista do `center` (forma estrelada).

    Uma esfera UV unitária; cada vértice anda do centro para fora até cruzar a
    superfície (primeiro passo com sdf > 0, depois bissecção). Os polos ficam em
    cima (coberto pelo cabelo) e embaixo (dentro do pescoço)."""
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings, radius=1.0)
    c = Vector(center)
    passo = rmax / 160.0
    for v in bm.verts:
        d = v.co.normalized()
        t0, t1 = 0.0, None
        t = passo
        while t <= rmax:
            if sdf(tuple(c + d * t)) > 0:
                t1 = t
                break
            t0 = t
            t += passo
        if t1 is None:
            t1 = rmax
        for _ in range(18):
            tm = 0.5 * (t0 + t1)
            if sdf(tuple(c + d * tm)) > 0:
                t1 = tm
            else:
                t0 = tm
        v.co = c + d * (0.5 * (t0 + t1))
    return bm
