"""Mapa 1 — ARENA MORRO NEON (releitura futurista da quadra da favela).

    blender -b -P art/blender/build_arena.py

Tudo nas medidas do jogo (server/shared/constants.js): campo 46 x 76, gol
16 x 4 x 3,2, teto da gaiola a 14. No Blender o comprimento do campo corre no
eixo Y; o exportador glTF converte para o Z do three.js (Y do Blender -> -Z).

O GLB leva a geometria e os materiais "de verdade" (PBR com as texturas CC0
do Poly Haven). As superfícies vivas — gramado, campo de força, rede, painéis
de LED, feixes de luz, janelas da cidade — saem com materiais chamados FX_*,
que o navegador troca pelos shaders dele.

Saídas (o jogo e a prévia leem daqui):
  frontend/assets/visual/arena/arena.glb
  frontend/assets/visual/arena/crowd.bin     posições da torcida (Float32: x,y,z,nx,nz)
  frontend/assets/visual/arena/turf_*.webp   gramado gerado aqui (sem foto de terceiros)
  art/build/arena.blend
"""
import math
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import bmesh
import bpy
import numpy as np
from mathutils import Vector

from cf_common import ART, BUILD, PREVIEW_ASSETS, log, reset_scene

OUT = os.path.join(PREVIEW_ASSETS, "arena")
PH = os.path.join(ART, "vendor", "polyhaven")
os.makedirs(OUT, exist_ok=True)
rng = random.Random(7)

# medidas do jogo
W, H = 46.0, 76.0
HW, HH = W / 2, H / 2
GOAL_W, GOAL_H, GOAL_D = 16.0, 4.0, 3.2
GHW = GOAL_W / 2
CEIL = 14.0
COURT_HW, COURT_HH = 32.0, 47.0        # área desenhada pelo jogo (TW x TH)


# ───────────────────────── materiais ─────────────────────────
_mats = {}


def mat_fx(name, color=(0.5, 0.5, 0.5), emit=0.0):
    """Material placeholder: o navegador troca pelo shader com o mesmo nome."""
    if name in _mats:
        return _mats[name]
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*color, 1)
    if emit:
        b.inputs["Emission Color"].default_value = (*color, 1)
        b.inputs["Emission Strength"].default_value = emit
    _mats[name] = m
    return m


def mat_pbr(name, tex_id, tint=(1, 1, 1), rough_mul=1.0, metal=None):
    """PBR com os mapas do Poly Haven (diff / nor_gl / arm = AO, rough, metal)."""
    if name in _mats:
        return _mats[name]
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    m.use_backface_culling = True          # sai no glTF como face única
    nt = m.node_tree
    b = nt.nodes["Principled BSDF"]
    L = nt.links.new

    def img(kind, non_color):
        n = nt.nodes.new("ShaderNodeTexImage")
        n.image = bpy.data.images.load(os.path.join(PH, f"{tex_id}_{kind}_1k.jpg"), check_existing=True)
        if non_color:
            n.image.colorspace_settings.name = "Non-Color"
        return n
    d = img("diff", False)
    if tint != (1, 1, 1):
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.blend_type = "MULTIPLY"
        mix.inputs["Factor"].default_value = 1.0
        L(d.outputs["Color"], mix.inputs["A"])
        mix.inputs["B"].default_value = (*tint, 1)
        L(mix.outputs["Result"], b.inputs["Base Color"])
    else:
        L(d.outputs["Color"], b.inputs["Base Color"])
    arm = img("arm", True)
    sep = nt.nodes.new("ShaderNodeSeparateColor")
    L(arm.outputs["Color"], sep.inputs["Color"])
    L(sep.outputs["Green"], b.inputs["Roughness"])
    if metal is None:
        L(sep.outputs["Blue"], b.inputs["Metallic"])
    else:
        b.inputs["Metallic"].default_value = metal
    n = img("nor_gl", True)
    nm = nt.nodes.new("ShaderNodeNormalMap")
    L(n.outputs["Color"], nm.inputs["Color"])
    L(nm.outputs["Normal"], b.inputs["Normal"])
    _mats[name] = m
    return m


def mat_plain(name, color, rough=0.5, metal=0.0):
    if name in _mats:
        return _mats[name]
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    m.use_backface_culling = True
    _mats[name] = m
    return m


# ───────────────────────── malha ─────────────────────────
class Builder:
    """Acumula geometria por objeto; cada face recebe um material pelo nome."""

    def __init__(self, name):
        self.name = name
        self.bm = bmesh.new()
        self.uv = self.bm.loops.layers.uv.new("UVMap")
        self.mats = []

    def mat_index(self, mat):
        if mat not in self.mats:
            self.mats.append(mat)
        return self.mats.index(mat)

    def quad(self, vs, uvs, mat):
        bv = [self.bm.verts.new(v) for v in vs]
        f = self.bm.faces.new(bv)
        f.material_index = self.mat_index(mat)
        for loop, uv in zip(f.loops, uvs):
            loop[self.uv].uv = uv
        return f

    def grid(self, rows, mat, uvs=None, close_u=False, flip=False):
        """rows: lista de linhas de pontos (mesmo tamanho) -> faixa de quads.
        Normal = (coluna seguinte - coluna) x (linha seguinte - linha); flip inverte."""
        bvs = [[self.bm.verts.new(p) for p in row] for row in rows]
        mi = self.mat_index(mat)
        nr, nc = len(rows), len(rows[0])
        for i in range(nr - 1):
            for j in range(nc - 1 if not close_u else nc):
                j2 = (j + 1) % nc
                idx = ((i, j), (i, j2), (i + 1, j2), (i + 1, j))
                if flip:
                    idx = idx[::-1]
                f = self.bm.faces.new([bvs[a][b] for a, b in idx])
                f.material_index = mi
                if uvs:
                    for loop, (a, b) in zip(f.loops, idx):
                        u, v = uvs[a][b]
                        if close_u and j2 == 0 and b == 0:
                            u = uvs[a][nc - 1][0] + (uvs[a][nc - 1][0] - uvs[a][nc - 2][0])
                        loop[self.uv].uv = (u, v)
        return bvs

    def box(self, c, s, mat, uv_scale=4.0, rot_z=0.0):
        cx, cy, cz = c
        sx, sy, sz = (s[0] / 2, s[1] / 2, s[2] / 2)
        cr, sr = math.cos(rot_z), math.sin(rot_z)
        def P(x, y, z):
            return Vector((cx + x * cr - y * sr, cy + x * sr + y * cr, cz + z))
        faces = [
            ((-sx, -sy, -sz), (sx, -sy, -sz), (sx, -sy, sz), (-sx, -sy, sz), 2 * sx, 2 * sz),
            ((sx, sy, -sz), (-sx, sy, -sz), (-sx, sy, sz), (sx, sy, sz), 2 * sx, 2 * sz),
            ((sx, -sy, -sz), (sx, sy, -sz), (sx, sy, sz), (sx, -sy, sz), 2 * sy, 2 * sz),
            ((-sx, sy, -sz), (-sx, -sy, -sz), (-sx, -sy, sz), (-sx, sy, sz), 2 * sy, 2 * sz),
            ((-sx, -sy, sz), (sx, -sy, sz), (sx, sy, sz), (-sx, sy, sz), 2 * sx, 2 * sy),
            ((-sx, sy, -sz), (sx, sy, -sz), (sx, -sy, -sz), (-sx, -sy, -sz), 2 * sx, 2 * sy),
        ]
        for a, b, c2, d, w, h in faces:
            self.quad([P(*a), P(*b), P(*c2), P(*d)],
                      [(0, 0), (w / uv_scale, 0), (w / uv_scale, h / uv_scale), (0, h / uv_scale)], mat)

    def finish(self, smooth=False):
        bmesh.ops.remove_doubles(self.bm, verts=self.bm.verts[:], dist=1e-5)
        me = bpy.data.meshes.new(self.name)
        self.bm.normal_update()
        self.bm.to_mesh(me)
        self.bm.free()
        for m in self.mats:
            me.materials.append(m)
        ob = bpy.data.objects.new(self.name, me)
        bpy.context.scene.collection.objects.link(ob)
        if smooth:
            for p in me.polygons:
                p.use_smooth = True
        return ob


# ───────────────────────── caminho do anel do estádio ─────────────────────────
def rrect(hw, hh, r, step=3.0, corner_seg=12):
    """Retângulo de cantos arredondados (anti-horário). Devolve [(ponto, normal_para_fora, s)]."""
    pts = []
    centros = [(hw - r, -hh + r, -90), (hw - r, hh - r, 0), (-hw + r, hh - r, 90), (-hw + r, -hh + r, 180)]
    for k, (cx, cy, a0) in enumerate(centros):
        for i in range(corner_seg + 1):
            a = math.radians(a0 + 90 * i / corner_seg)
            n = Vector((math.cos(a), math.sin(a), 0))
            pts.append((Vector((cx, cy, 0)) + n * r, n))
        # lado reto até o próximo canto
        nx, ny, _ = centros[(k + 1) % 4]
        a_end = math.radians(a0 + 90)
        n = Vector((math.cos(a_end), math.sin(a_end), 0))
        p0 = Vector((cx, cy, 0)) + n * r
        p1 = Vector((nx, ny, 0)) + n * r
        L = (p1 - p0).length
        m = max(1, int(L / step))
        for i in range(1, m):
            pts.append((p0.lerp(p1, i / m), n))
    out, s = [], 0.0
    for i, (p, n) in enumerate(pts):
        if i:
            s += (p - pts[i - 1][0]).length
        out.append((p, n, s))
    return out


def sweep(builder, path, profile, mat, u_tile=4.0, v_tile=4.0):
    """Varre um perfil (d para fora, z) ao longo do caminho fechado (anti-horário).
    A face olha para a esquerda de quem anda no perfil: (dd, dz) -> normal (-dz, dd);
    piso que vai para fora olha para cima, parede que sobe olha para o campo."""
    rows = []
    uvs = []
    vacc = [0.0]
    for i in range(1, len(profile)):
        vacc.append(vacc[-1] + math.hypot(profile[i][0] - profile[i - 1][0], profile[i][1] - profile[i - 1][1]))
    for k, (d, z) in enumerate(profile):
        rows.append([p + n * d + Vector((0, 0, z)) for p, n, s in path])
        uvs.append([(s / u_tile, vacc[k] / v_tile) for p, n, s in path])
    builder.grid(rows, mat, uvs, close_u=True, flip=True)


# ───────────────────────── peças ─────────────────────────
def build_ground():
    b = Builder("Pitch")
    # campo + área de escape, com UV 0..1 cobrindo a quadra inteira (o shader desenha as linhas)
    nx, ny = 16, 24
    rows, uvs = [], []
    for j in range(ny + 1):
        y = -COURT_HH + 2 * COURT_HH * j / ny
        rows.append([Vector((-COURT_HW + 2 * COURT_HW * i / nx, y, 0)) for i in range(nx + 1)])
        uvs.append([(i / nx, j / ny) for i in range(nx + 1)])
    b.grid(rows, mat_fx("FX_Pitch", (0.05, 0.3, 0.08)), uvs)
    b.finish()

    d = Builder("Deck")
    deck = mat_pbr("Deck", "hexagonal_concrete_paving", tint=(0.16, 0.17, 0.2))
    ext_hw, ext_hh = 44.0, 59.0
    # anel entre a quadra e a arquibancada (4 placas)
    for (x0, x1, y0, y1) in ((-ext_hw, ext_hw, COURT_HH, ext_hh), (-ext_hw, ext_hw, -ext_hh, -COURT_HH),
                             (COURT_HW, ext_hw, -COURT_HH, COURT_HH), (-ext_hw, -COURT_HW, -COURT_HH, COURT_HH)):
        d.quad([Vector((x0, y0, -0.005)), Vector((x1, y0, -0.005)), Vector((x1, y1, -0.005)), Vector((x0, y1, -0.005))],
               [(x0 / 6, y0 / 6), (x1 / 6, y0 / 6), (x1 / 6, y1 / 6), (x0 / 6, y1 / 6)], deck)
    d.finish()


def build_led_barrier():
    """Placas de LED baixas em volta da quadra. UV: u = metros ao longo do perímetro."""
    b = Builder("LEDBarrier")
    led = mat_fx("FX_LEDBoard", (0.1, 0.4, 1.0), emit=2.0)
    body = mat_plain("BarrierBody", (0.02, 0.022, 0.026), rough=0.35, metal=0.6)
    hw, hh, h = COURT_HW + 0.6, COURT_HH + 0.6, 1.0
    cantos = [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)]
    s = 0.0
    for i in range(4):
        a, c = Vector((*cantos[i], 0)), Vector((*cantos[(i + 1) % 4], 0))
        L = (c - a).length
        n = (c - a).normalized()
        inward = Vector((-n.y, n.x, 0))           # anti-horário: o interior fica à esquerda
        # tela (inclinada 12° para trás)
        top_off = -inward * 0.2
        Z = Vector((0, 0, h))
        # (c, a, ...) -> a normal aponta para dentro do campo
        b.quad([c, a, a + Z + top_off, c + Z + top_off], [(s + L, 0), (s, 0), (s, 1), (s + L, 1)], led)
        # traseira (para fora) e tampa (para cima)
        a2, c2 = a - inward * 0.35, c - inward * 0.35
        b.quad([a2, c2, c2 + Z, a2 + Z], [(0, 0), (L / 4, 0), (L / 4, 0.25), (0, 0.25)], body)
        b.quad([a2 + Z, c2 + Z, c + Z + top_off, a + Z + top_off], [(0, 0), (L / 4, 0), (L / 4, 0.1), (0, 0.1)], body)
        s += L
    b.finish()


def build_cage():
    """Gaiola de campo de força: laterais, fundos (com a boca do gol) e teto."""
    b = Builder("ForceField")
    fx = mat_fx("FX_Field", (0.2, 0.6, 1.0))
    T = 4.0                                   # metros por unidade de UV (o hexágono do shader segue isso)
    def wall(p0, p1, z0, z1, s0):
        L = (p1 - p0).length
        b.quad([p0 + Vector((0, 0, z0)), p1 + Vector((0, 0, z0)), p1 + Vector((0, 0, z1)), p0 + Vector((0, 0, z1))],
               [(s0 / T, z0 / T), ((s0 + L) / T, z0 / T), ((s0 + L) / T, z1 / T), (s0 / T, z1 / T)], fx)
    for sx in (-1, 1):
        wall(Vector((sx * HW, -HH, 0)), Vector((sx * HW, HH, 0)), 0, CEIL, 0)
    for sy in (-1, 1):
        for sx in (-1, 1):
            wall(Vector((sx * GHW, sy * HH, 0)), Vector((sx * HW, sy * HH, 0)), 0, CEIL, 0)
        wall(Vector((-GHW, sy * HH, 0)), Vector((GHW, sy * HH, 0)), GOAL_H, CEIL, 0)
    b.quad([Vector((-HW, -HH, CEIL)), Vector((HW, -HH, CEIL)), Vector((HW, HH, CEIL)), Vector((-HW, HH, CEIL))],
           [(-HW / T, -HH / T), (HW / T, -HH / T), (HW / T, HH / T), (-HW / T, HH / T)], fx)
    b.finish()

    # Postes emissores e a moldura do teto.
    p = Builder("Pylons")
    metal = mat_pbr("PylonMetal", "metal_plate_02", tint=(0.22, 0.23, 0.26))
    luz = mat_fx("FX_EmitTeam", (0.2, 0.7, 1.0), emit=6.0)
    postes = [(sx * HW, sy * HH) for sx in (-1, 1) for sy in (-1, 1)]
    postes += [(sx * HW, y) for sx in (-1, 1) for y in (-19.0, 0.0, 19.0)]
    postes += [(sx * (GHW + 7.5), sy * HH) for sx in (-1, 1) for sy in (-1, 1)]
    for (x, y) in postes:
        h = CEIL + 0.6
        out = Vector((math.copysign(1, x) if abs(x) >= HW - 0.1 else 0, math.copysign(1, y) if abs(y) >= HH - 0.1 else 0, 0))
        c = Vector((x, y, 0)) + out.normalized() * 0.45 if out.length else Vector((x, y, 0))
        p.box((c.x, c.y, h / 2), (0.5, 0.5, h), metal, rot_z=math.radians(45))
        p.box((c.x, c.y, h + 0.25), (0.75, 0.75, 0.5), metal, rot_z=math.radians(45))
        # tiras de luz nas quinas
        for k in range(4):
            a = math.radians(45 + 90 * k)
            q = c + Vector((math.cos(a), math.sin(a), 0)) * 0.36
            p.box((q.x, q.y, h / 2 + 0.4), (0.05, 0.05, h - 1.6), luz, rot_z=a)
        p.box((c.x, c.y, h + 0.56), (0.5, 0.5, 0.06), luz, rot_z=math.radians(45))
    # vigas do teto
    for sx in (-1, 1):
        p.box((sx * (HW + 0.45), 0, CEIL + 0.35), (0.3, H + 0.9, 0.4), metal)
        p.box((sx * (HW + 0.45) - sx * 0.16, 0, CEIL + 0.18), (0.04, H, 0.05), luz)
    for sy in (-1, 1):
        p.box((0, sy * (HH + 0.45), CEIL + 0.35), (W + 0.9, 0.3, 0.4), metal)
        p.box((0, sy * (HH + 0.45) - sy * 0.16, CEIL + 0.18), (W, 0.04, 0.05), luz)
    p.finish()


def build_goals():
    g = Builder("Goals")
    frame = mat_plain("GoalFrame", (0.85, 0.87, 0.9), rough=0.18, metal=0.75)
    core = mat_fx("FX_EmitWhite", (0.8, 0.95, 1.0), emit=8.0)
    net = mat_fx("FX_Net", (0.6, 0.9, 1.0))
    r = 0.13
    for sy in (-1, 1):
        y0, y1 = sy * HH, sy * (HH + GOAL_D)
        # postes e travessão (caixas chanfradas por rotação) + núcleo de luz na face interna
        for sx in (-1, 1):
            g.box((sx * GHW, y0, GOAL_H / 2), (2 * r, 2 * r, GOAL_H + 2 * r), frame, uv_scale=1.0, rot_z=math.radians(45))
            g.box((sx * (GHW - r * 0.95), y0, GOAL_H / 2), (0.035, 0.09, GOAL_H - 0.1), core)
            g.box((sx * GHW, (y0 + y1) / 2, 0.06), (0.12, GOAL_D, 0.12), frame, uv_scale=1.0)
            g.box((sx * GHW, y1, GOAL_H * 0.45), (0.12, 0.12, GOAL_H * 0.9), frame, uv_scale=1.0)
            g.box((sx * GHW, (y0 + y1) / 2 + sy * 0.1, GOAL_H * 0.92), (0.1, GOAL_D - 0.2, 0.1), frame, uv_scale=1.0)
        g.box((0, y0, GOAL_H), (GOAL_W + 2 * r, 2 * r, 2 * r), frame, uv_scale=1.0)
        g.box((0, y0, GOAL_H - r * 0.95), (GOAL_W - 0.1, 0.09, 0.035), core)
        g.box((0, y1, 0.06), (GOAL_W, 0.12, 0.12), frame, uv_scale=1.0)
        g.box((0, y1, GOAL_H * 0.9), (GOAL_W, 0.1, 0.1), frame, uv_scale=1.0)
        # rede (fundo, laterais, teto) — UV em metros/1 para a trama do shader
        def nq(a, b, c, d):
            g.quad([Vector(a), Vector(b), Vector(c), Vector(d)], [(0, 0), (1, 0), (1, 1), (0, 1)], net)
        nq((-GHW, y1, 0), (GHW, y1, 0), (GHW, y1, GOAL_H * 0.9), (-GHW, y1, GOAL_H * 0.9))
        nq((-GHW, y0, GOAL_H), (GHW, y0, GOAL_H), (GHW, y1, GOAL_H * 0.9), (-GHW, y1, GOAL_H * 0.9))
        for sx in (-1, 1):
            nq((sx * GHW, y0, 0), (sx * GHW, y1, 0), (sx * GHW, y1, GOAL_H * 0.9), (sx * GHW, y0, GOAL_H))
    ob = g.finish()
    # UV da rede em metros: a trama tem tamanho fixo em qualquer face
    me = ob.data
    uv = me.uv_layers["UVMap"].data
    netidx = [i for i, m in enumerate(me.materials) if m.name == "FX_Net"][0]
    for poly in me.polygons:
        if poly.material_index != netidx:
            continue
        n = poly.normal
        for li in poly.loop_indices:
            co = me.vertices[me.loops[li].vertex_index].co
            if abs(n.y) > 0.5 and abs(n.z) < 0.5:
                uv[li].uv = (co.x, co.z)
            elif abs(n.x) > 0.5:
                uv[li].uv = (co.y, co.z)
            else:
                uv[li].uv = (co.x, co.y)


def build_stands():
    """Dois anéis de arquibancada + camarotes + cobertura parcial com holofotes."""
    s = Builder("Stands")
    conc = mat_pbr("Concrete", "concrete_panels", tint=(0.32, 0.33, 0.37))
    seats = mat_fx("FX_Seats", (0.05, 0.05, 0.06))
    ribbon = mat_fx("FX_LEDRibbon", (0.2, 0.5, 1.0), emit=3.0)
    glass = mat_fx("FX_Glass", (0.9, 0.6, 0.3), emit=1.5)
    roof = mat_pbr("RoofMetal", "metal_plate_02", tint=(0.12, 0.12, 0.14))
    halo = mat_fx("FX_EmitTeam", (0.2, 0.7, 1.0), emit=6.0)
    path = rrect(40.0, 55.0, 16.0, step=3.0, corner_seg=10)

    crowd = []
    def tier(d0, z0, rows, depth, rise, fascia_h):
        # frente (painel de LED)
        sweep(s, path, [(d0, z0), (d0, z0 + fascia_h)], ribbon, u_tile=1.0, v_tile=fascia_h)
        perfil = [(d0, z0 + fascia_h)]
        d, z = d0, z0 + fascia_h
        for i in range(rows):
            perfil.append((d + depth, z))           # piso do degrau (assento)
            d += depth
            perfil.append((d, z + rise))            # espelho
            z += rise
        # degraus: pisos com o material das cadeiras, espelhos de concreto
        for i in range(0, len(perfil) - 1):
            a, b = perfil[i], perfil[i + 1]
            m = seats if abs(a[1] - b[1]) < 1e-6 else conc
            sweep(s, path, [a, b], m, u_tile=0.6 if m is seats else 4.0, v_tile=depth if m is seats else 4.0)
        # pontos da torcida (centro de cada degrau)
        for i in range(rows):
            dd = d0 + depth * (i + 0.55)
            zz = z0 + fascia_h + rise * i
            for k in range(len(path)):
                p0, n0, s0 = path[k]
                p1, n1, s1 = path[(k + 1) % len(path)]
                seg = (s1 - s0) if k + 1 < len(path) else (p1 - p0).length
                nseat = max(1, int(seg / 0.75))
                for j in range(nseat):
                    if rng.random() < 0.18:
                        continue
                    t = (j + 0.5) / nseat
                    p = p0.lerp(p1, t)
                    n = n0.lerp(n1, t).normalized()
                    q = p + n * dd
                    crowd.append((q.x, q.y, zz, -n.x, -n.y))
        return d, z

    d1, z1 = tier(0.0, 0.0, rows=18, depth=0.95, rise=0.46, fascia_h=1.6)
    # camarote: parede envidraçada recuada
    sweep(s, path, [(d1, z1), (d1 + 2.5, z1)], conc)
    sweep(s, path, [(d1 + 2.5, z1), (d1 + 2.5, z1 + 3.4)], glass, u_tile=2.0, v_tile=3.4)
    d2, z2 = tier(d1 + 2.5, z1 + 3.4, rows=20, depth=0.95, rise=0.55, fascia_h=1.4)
    # parede do fundo e cobertura em balanço
    sweep(s, path, [(d2, z2), (d2, z2 + 4.0)], conc)
    topo = z2 + 4.0
    # (sentidos escolhidos para: telhado olhando o céu, lábio de luz olhando o campo, forro olhando o chão)
    sweep(s, path, [(d2 - 16.0, topo + 3.0), (d2, topo)], roof, u_tile=6.0, v_tile=6.0)
    sweep(s, path, [(d2 - 16.0, topo + 2.2), (d2 - 16.0, topo + 3.0)], halo, u_tile=1.0, v_tile=1.0)
    sweep(s, path, [(d2, topo - 0.6), (d2 - 16.0, topo + 2.2)], roof, u_tile=6.0, v_tile=6.0)
    # fachada externa
    sweep(s, path, [(d2, topo - 0.6), (d2, 0.0)], conc)
    ob = s.finish()

    # holofotes na borda da cobertura + feixes de luz
    f = Builder("Floodlights")
    lamp = mat_fx("FX_Lamp", (1.0, 0.97, 0.9), emit=30.0)
    caixa = mat_plain("LampHousing", (0.05, 0.05, 0.06), rough=0.4, metal=0.8)
    beams = Builder("Beams")
    beam = mat_fx("FX_Beam", (0.8, 0.9, 1.0))
    borda = rrect(40.0 + d2 - 16.0, 55.0 + d2 - 16.0, 16.0 + d2 - 16.0, step=9.0, corner_seg=3)
    for k_lamp, (p, n, _) in enumerate(borda):
        c = p + Vector((0, 0, topo + 1.6)) - n * 0.6
        f.box((c.x, c.y, c.z), (2.2, 0.6, 0.9), caixa, rot_z=math.atan2(n.y, n.x) + math.pi / 2)
        lc = c - n * 0.32
        f.box((lc.x, lc.y, lc.z - 0.05), (1.9, 0.05, 0.62), lamp, rot_z=math.atan2(n.y, n.x) + math.pi / 2)
        # feixe: cone aberto do holofote até o campo (um a cada três, senão a névoa lava a imagem)
        if k_lamp % 3:
            continue
        alvo = Vector((p.x * 0.25, p.y * 0.25, 0.0))
        eixo = (alvo - lc).normalized()
        comp = (alvo - lc).length * 0.92
        lado = eixo.cross(Vector((0, 0, 1))).normalized()
        cima = lado.cross(eixo).normalized()
        seg = 10
        r0, r1 = 0.7, 7.5
        rows = [[lc + (lado * math.cos(2 * math.pi * k / seg) + cima * math.sin(2 * math.pi * k / seg)) * r0 for k in range(seg)],
                [lc + eixo * comp + (lado * math.cos(2 * math.pi * k / seg) + cima * math.sin(2 * math.pi * k / seg)) * r1 for k in range(seg)]]
        uvs = [[(k / seg, 0.0) for k in range(seg)], [(k / seg, 1.0) for k in range(seg)]]
        beams.grid(rows, beam, uvs, close_u=True)
    f.finish()
    beams.finish(smooth=True)

    # torcida -> binário (coordenadas glTF: x, y=z_blender, z=-y_blender)
    arr = np.array([(x, z + 0.0, -y, nx, -ny) for (x, y, z, nx, ny) in crowd], np.float32)
    arr.tofile(os.path.join(OUT, "crowd.bin"))
    log("torcida:", len(crowd), "lugares ocupados")
    return topo


def build_scoreboard():
    b = Builder("Scoreboard")
    tela = mat_fx("FX_Holo", (0.2, 0.8, 1.0), emit=3.0)
    metal = mat_plain("ScoreMetal", (0.04, 0.04, 0.05), rough=0.3, metal=0.9)
    z = 34.0
    w, h, d = 13.0, 6.5, 8.0
    for k, (cx, cy, rot, L) in enumerate(((0, -d / 2, 0, w), (0, d / 2, math.pi, w), (w / 2, 0, math.pi / 2, d), (-w / 2, 0, -math.pi / 2, d))):
        cr, sr = math.cos(rot), math.sin(rot)
        a = Vector((cx - L / 2 * cr, cy - L / 2 * sr, z - h / 2))
        c = Vector((cx + L / 2 * cr, cy + L / 2 * sr, z - h / 2))
        b.quad([a, c, c + Vector((0, 0, h)), a + Vector((0, 0, h))], [(k, 0), (k + 1, 0), (k + 1, 1), (k, 1)], tela)
    b.box((0, 0, z + h / 2 + 0.3), (w + 0.6, d + 0.6, 0.6), metal)
    b.box((0, 0, z - h / 2 - 0.3), (w + 0.6, d + 0.6, 0.6), metal)
    for sx in (-1, 1):
        for sy in (-1, 1):
            b.box((sx * w * 0.4, sy * d * 0.4, z + h / 2 + 12), (0.06, 0.06, 24), metal)
    b.finish()


def fbm(x, y, oct=5, seed=0):
    v, a, f = 0.0, 0.5, 1.0
    for o in range(oct):
        v += a * (math.sin(x * f * 1.7 + seed + o * 1.3) * math.cos(y * f * 1.3 - seed * 0.7 + o) +
                  0.5 * math.sin((x + y) * f * 0.9 + o * 2.1 + seed))
        a *= 0.5
        f *= 2.03
    return v


def build_backdrop():
    """Chão da cidade, morros em volta (com picos de pedra) e torres."""
    g = Builder("CityGround")
    chao = mat_fx("FX_Ground", (0.015, 0.016, 0.02))
    na, radii = 96, [60, 90, 140, 200, 260, 360, 520, 700]
    rows = [[Vector((math.cos(2 * math.pi * j / na) * r, math.sin(2 * math.pi * j / na) * r, -0.03)) for j in range(na)] for r in radii]
    # UV = metros (x, y) / 100: o shader desenha ruas e luzes em escala de cidade
    uvs = [[(p.x / 100, p.y / 100) for p in row] for row in rows]
    g.grid(rows, chao, uvs, close_u=True, flip=True)
    ob = g.finish()
    # UV planar exata (a costura do close_u não serve aqui)
    me = ob.data
    for li, loop in enumerate(me.loops):
        co = me.vertices[loop.vertex_index].co
        me.uv_layers["UVMap"].data[li].uv = (co.x / 100, co.y / 100)

    m = Builder("Mountains")
    mm = mat_fx("FX_Mountain", (0.02, 0.03, 0.03))
    nr, na = 26, 160
    rows, uvs = [], []
    # (ângulo, raio, altura, largura): morros de granito genéricos, nenhum cartão-postal específico
    picos = [(math.radians(35), 360, 120, 95), (math.radians(118), 400, 95, 120), (math.radians(205), 340, 135, 85),
             (math.radians(290), 380, 110, 110), (math.radians(250), 450, 80, 140)]
    for i in range(nr + 1):
        r = 230 + 300 * (i / nr) ** 1.2
        row, uvr = [], []
        for j in range(na):
            a = 2 * math.pi * j / na
            perfil = math.sin(math.pi * min(1.0, (r - 230) / 260)) ** 0.8
            h = (60 + 70 * (0.5 + 0.5 * fbm(math.cos(a) * 2.2, math.sin(a) * 2.2, seed=3))) * perfil
            for (pa, pr, ph, pw) in picos:                      # morros-pão: domos íngremes
                da = math.atan2(math.sin(a - pa), math.cos(a - pa)) * r
                dist = math.hypot(da, r - pr)
                h += ph * math.exp(-(dist / pw) ** 2.4)
            h += 6 * fbm(a * 9, r / 30, oct=3, seed=5)
            row.append(Vector((math.cos(a) * r, math.sin(a) * r, max(h, 0) - 4)))
            uvr.append((j / na * 40, i / nr * 8))
        rows.append(row)
        uvs.append(uvr)
    m.grid(rows, mm, uvs, close_u=True, flip=True)
    m.finish(smooth=True)

    t = Builder("Towers")
    win = mat_fx("FX_Windows", (0.05, 0.06, 0.08))
    bill = mat_fx("FX_Billboard", (1.0, 0.2, 0.6), emit=4.0)
    n_bill = 0
    for k in range(150):
        a = rng.uniform(0, 2 * math.pi)
        r = rng.uniform(175, 300)
        # longe dos picos (não atravessar o morro); baixos o bastante para não passar por cima da cobertura
        h = rng.choice([rng.uniform(14, 34)] * 3 + [rng.uniform(48, 92)])
        w, d = rng.uniform(10, 26), rng.uniform(10, 26)
        x, y = math.cos(a) * r, math.sin(a) * r
        rot = a + rng.uniform(-0.3, 0.3)
        # UV em metros para a grade de janelas do shader
        cr, sr = math.cos(rot), math.sin(rot)
        def P(px, py, pz):
            return Vector((x + px * cr - py * sr, y + px * sr + py * cr, pz))
        cantos = [(-w / 2, -d / 2), (w / 2, -d / 2), (w / 2, d / 2), (-w / 2, d / 2)]
        s0 = 0.0
        for i in range(4):
            p0, p1 = cantos[i], cantos[(i + 1) % 4]
            L = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
            t.quad([P(*p0, -2), P(*p1, -2), P(*p1, h), P(*p0, h)], [(s0, -2), (s0 + L, -2), (s0 + L, h), (s0, h)], win)
            s0 += L
        t.quad([P(*cantos[0], h), P(*cantos[1], h), P(*cantos[2], h), P(*cantos[3], h)], [(0, 0), (0, 0), (0, 0), (0, 0)], win)
        if h > 55 and n_bill < 9:
            n_bill += 1
            # painel holográfico na face virada para o estádio
            hb, wb = min(h * 0.35, 40), w * 0.8
            z0 = h * 0.45
            dentro = Vector((-math.cos(a), -math.sin(a), 0))
            c = Vector((x, y, 0)) + dentro * (max(w, d) / 2 + 1.2)
            lado = Vector((-dentro.y, dentro.x, 0))
            t.quad([c - lado * wb / 2 + Vector((0, 0, z0)), c + lado * wb / 2 + Vector((0, 0, z0)),
                    c + lado * wb / 2 + Vector((0, 0, z0 + hb)), c - lado * wb / 2 + Vector((0, 0, z0 + hb))],
                   [(n_bill, 0), (n_bill + 1, 0), (n_bill + 1, 1), (n_bill, 1)], bill)
    t.finish()


# ───────────────────────── gramado (textura gerada) ─────────────────────────
def turf_textures(res=1024):
    """Grama curta vista de cima, tileável: ruído em oitavas + lâminas."""
    rs = np.random.default_rng(11)
    def tile_noise(cells):
        g = rs.random((cells, cells)).astype(np.float32)
        u = np.linspace(0, cells, res, endpoint=False)
        i0 = np.floor(u).astype(int)
        f = u - i0
        f = f * f * (3 - 2 * f)
        i1 = (i0 + 1) % cells
        a = g[np.ix_(i0, i0)]; b = g[np.ix_(i1, i0)]; c = g[np.ix_(i0, i1)]; d = g[np.ix_(i1, i1)]
        fx, fy = f[:, None], f[None, :]
        return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy
    macro = sum(tile_noise(c) * w for c, w in ((4, 0.5), (8, 0.3), (16, 0.2)))
    # lâminas: traços curtos acumulados com wrap-around
    blades = np.zeros((res, res), np.float32)
    n = res * res // 6
    xs = rs.integers(0, res, n); ys = rs.integers(0, res, n)
    ln = rs.integers(2, 6, n)
    ang = rs.normal(0, 0.6, n)
    br = rs.random(n).astype(np.float32)
    for k in range(6):
        sel = ln > k
        px = (xs[sel] + np.round(np.sin(ang[sel]) * k)).astype(int) % res
        py = (ys[sel] + np.round(np.cos(ang[sel]) * k)).astype(int) % res
        np.add.at(blades, (py, px), br[sel] * (1 - k / 6))
    blades = blades / blades.max()
    fine = tile_noise(256)
    h = 0.55 * blades + 0.25 * fine + 0.2 * macro
    base = np.array([0.035, 0.14, 0.035], np.float32)
    tip = np.array([0.10, 0.26, 0.06], np.float32)
    alb = base[None, None] * (1 - h[..., None]) + tip[None, None] * h[..., None]
    alb *= (0.85 + 0.3 * macro)[..., None]
    gx = np.roll(h, -1, 1) - np.roll(h, 1, 1)
    gy = np.roll(h, -1, 0) - np.roll(h, 1, 0)
    nrm = np.stack([-gx * 2.5, -gy * 2.5, np.ones_like(h)], -1)
    nrm /= np.linalg.norm(nrm, axis=-1, keepdims=True)
    rough = 0.72 + 0.2 * (1 - h)
    import athlete_texture as tx
    tx.WEB_DIR = OUT
    tx.write_png(alb, os.path.join(BUILD, "turf_albedo.png"), srgb=True)
    tx.write_png(nrm * 0.5 + 0.5, os.path.join(BUILD, "turf_normal.png"))
    tx.write_png(rough, os.path.join(BUILD, "turf_rough.png"))


def export():
    bpy.ops.object.select_all(action="SELECT")
    for o in bpy.context.scene.objects:
        if o.type != "MESH":
            o.select_set(False)
    path = os.path.join(OUT, "arena.glb")
    bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", use_selection=True,
                              export_materials="EXPORT", export_image_format="WEBP", export_image_quality=85,
                              export_yup=True, export_apply=True, export_animations=False)
    log("GLB:", path, f"{os.path.getsize(path) / 1e6:.2f} MB")


def main():
    reset_scene()
    build_ground()
    build_led_barrier()
    build_cage()
    build_goals()
    build_stands()
    build_scoreboard()
    build_backdrop()
    turf_textures()
    tot = sum(len(o.data.polygons) for o in bpy.context.scene.objects if o.type == "MESH")
    log("polígonos:", tot, "| objetos:", ", ".join(o.name for o in bpy.context.scene.objects))
    export()
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(BUILD, "arena.blend"))


if __name__ == "__main__":
    main()
