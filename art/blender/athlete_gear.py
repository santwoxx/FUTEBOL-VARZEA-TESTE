"""Etapa 2 do atleta: equipamento hard-surface ajustado ao corpo.

Nada aqui é modelado à mão. Duas técnicas:

* CASCA ENVOLVENTE (capacete). Um elipsoide é projetado sobre a cabeça por
  raios que saem do centro; o raio de cada vértice é suavizado com a restrição
  "nunca chegar a menos de X da pele". Sai uma casca lisa que cobre nariz e
  orelhas sem copiar o formato deles.
* PLACA RECORTADA (ombreira, peitoral, costas, abdômen, braçadeira, caneleira,
  joelheira, chuteira). As faces do corpo são copiadas e RECORTADAS por um
  campo implícito f(p): as arestas que cruzam f = 0 são divididas exatamente no
  cruzamento e o lado f > 0 é descartado (como marching triangles). A borda sai
  limpa, com o desenho do campo, e não com a escadinha dos quads. Como as
  placas são cópia do corpo, herdam os pesos e deformam junto, sem atravessar.

Cada peça grava dois atributos de vértice para o texturizador:
    gid   (int)   qual peça é (GEAR_IDS)
    edge  (float) distância geodésica até a borda da peça (unidades do jogo)
"""
import heapq
import math

import bmesh
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

from cf_common import log, set_active

GEAR_IDS = {
    "helmet": 1, "visor": 2, "shoulder": 3, "chest": 4, "back": 5, "abs": 6,
    "bracer": 7, "shin": 8, "knee": 9, "boot": 10, "earpod": 12, "crest": 13,
}


def smax(*vals, k=0.006):
    """Máximo suave (união/interseção com quina arredondada de raio ~k metros)."""
    m = max(vals)
    return m + k * math.log(sum(math.exp((v - m) / k) for v in vals))


# ───────────────────────── leitura do corpo ─────────────────────────
def bone_head(rig, name):
    return (rig.matrix_world @ rig.data.bones[name].head_local).copy()


def weights_of(body, names):
    idx = {body.vertex_groups[n].index for n in names if n in body.vertex_groups}
    out = [0.0] * len(body.data.vertices)
    for v in body.data.vertices:
        out[v.index] = sum(g.weight for g in v.groups if g.group in idx)
    return out


def body_bvh(body):
    m = body.data
    return BVHTree.FromPolygons([v.co.copy() for v in m.vertices], [tuple(p.vertices) for p in m.polygons])


# ───────────────────────── malha ─────────────────────────
def copy_region(body, mask):
    """bmesh com as faces do corpo cujos vértices passam na máscara (com pesos)."""
    bm = bmesh.new()
    bm.from_mesh(body.data)
    bm.verts.ensure_lookup_table()
    ok = [mask(i) for i in range(len(bm.verts))]
    bmesh.ops.delete(bm, geom=[f for f in bm.faces if not all(ok[v.index] for v in f.verts)], context="FACES")
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context="VERTS")
    return bm


def cut_by_field(bm, field, use_normal=False):
    """Mantém só a parte com field(p) <= 0, com a borda exatamente em field = 0.

    Triangula antes: num triângulo o contorno cruza no máximo duas arestas, então
    ligar os dois pontos de corte sempre dá uma aresta válida (num quad côncavo
    da axila, não dava, e sobravam lascas)."""
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.normal_update()
    lay = bm.verts.layers.float.new("_f")
    for v in bm.verts:
        x = field(v.co, v.normal) if use_normal else field(v.co)
        v[lay] = x if abs(x) > 1e-7 else 1e-7
    zero = set()
    for e in [e for e in bm.edges if (e.verts[0][lay] < 0) != (e.verts[1][lay] < 0)]:
        a, b = e.verts
        # longe das pontas: corte em t ~ 0 ou 1 gera triângulo degenerado
        t = min(0.9, max(0.1, a[lay] / (a[lay] - b[lay])))
        _, nv = bmesh.utils.edge_split(e, a, t)       # interpola pesos e atributos
        nv[lay] = 0.0
        zero.add(nv)
    for f in list(bm.faces):
        zs = [v for v in f.verts if v in zero]
        if len(zs) == 2 and not any(e.other_vert(zs[0]) is zs[1] for e in zs[0].link_edges):
            try:
                bmesh.ops.connect_verts(bm, verts=zs)
            except Exception:
                pass
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if v[lay] > 1e-9], context="VERTS")
    bm.verts.layers.float.remove(lay)
    # cortes vizinhos podem cair quase no mesmo ponto: funde e some com as lascas
    bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=0.0015)
    bmesh.ops.dissolve_degenerate(bm, dist=0.0008, edges=bm.edges[:])
    keep_largest_island(bm)
    return bm


def keep_largest_island(bm):
    visto, ilhas = set(), []
    for v in bm.verts:
        if v in visto:
            continue
        pilha, ilha = [v], []
        visto.add(v)
        while pilha:
            a = pilha.pop()
            ilha.append(a)
            for e in a.link_edges:
                b = e.other_vert(a)
                if b not in visto:
                    visto.add(b)
                    pilha.append(b)
        ilhas.append(ilha)
    ilhas.sort(key=len, reverse=True)
    for ilha in ilhas[1:]:
        bmesh.ops.delete(bm, geom=ilha, context="VERTS")


def relax(bm, iters, factor=0.5, pin_boundary=True, taubin=False):
    """Laplaciano (a borda fica presa para não encolher o recorte). Com taubin,
    cada passo de suavização é seguido de um passo negativo (Taubin λ/μ): some o
    detalhe fino sem a peça inteira encolher."""
    vs = [v for v in bm.verts if not (pin_boundary and v.is_boundary) and v.link_edges]
    viz = {v: [e.other_vert(v) for e in v.link_edges] for v in vs}
    passos = (factor, -factor * 1.06) if taubin else (factor,)
    for _ in range(iters):
        for f in passos:
            novo = {}
            for v in vs:
                m = Vector()
                for n in viz[v]:
                    m += n.co
                novo[v] = v.co.lerp(m / len(viz[v]), f)
            for v, c in novo.items():
                v.co = c


def inflate(bm, d):
    bm.normal_update()
    for v in bm.verts:
        v.co += v.normal * d


def edge_distance_bm(bm):
    bm.verts.ensure_lookup_table()
    dist = [math.inf] * len(bm.verts)
    fila = [(0.0, v.index) for v in bm.verts if v.is_boundary]
    for _, i in fila:
        dist[i] = 0.0
    heapq.heapify(fila)
    while fila:
        d, i = heapq.heappop(fila)
        if d > dist[i]:
            continue
        a = bm.verts[i]
        for e in a.link_edges:
            b = e.other_vert(a)
            nd = d + e.calc_length()
            if nd < dist[b.index]:
                dist[b.index] = nd
                heapq.heappush(fila, (nd, b.index))
    return [d if d < math.inf else 1.0 for d in dist]


def to_object(bm, name, body=None):
    bm.verts.index_update()
    edge = edge_distance_bm(bm)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    if body is not None:                      # mesma ordem de grupos = mesmos índices da camada deform
        for g in body.vertex_groups:
            ob.vertex_groups.new(name=g.name)
    return ob, edge


def set_attrs(ob, gid, edge):
    me = ob.data
    for nome, tipo in (("gid", "INT"), ("edge", "FLOAT")):
        if nome in me.attributes:
            me.attributes.remove(me.attributes[nome])
        me.attributes.new(nome, tipo, "POINT")
    me.attributes["gid"].data.foreach_set("value", [gid] * len(me.vertices))
    me.attributes["edge"].data.foreach_set("value", edge)


def solidify(ob, thickness):
    set_active(ob)
    mod = ob.modifiers.new("Solid", "SOLIDIFY")
    mod.thickness = thickness
    mod.offset = 1.0
    mod.use_rim = True
    # Sem "even thickness": ele divide a espessura pelo cosseno do ângulo entre
    # faces, e um triângulo fino na borda do recorte vira uma lança de 1 metro.
    mod.use_even_offset = False
    mod.use_quality_normals = True
    bpy.ops.object.modifier_apply(modifier=mod.name)


def weight_all_to(ob, bone):
    for g in list(ob.vertex_groups):
        ob.vertex_groups.remove(g)
    ob.vertex_groups.new(name=bone).add(list(range(len(ob.data.vertices))), 1.0, "REPLACE")


def plate(body, name, gid, mask, field, offset, thickness, relax_iters=4, use_normal=False):
    bm = copy_region(body, mask)
    cut_by_field(bm, field, use_normal=use_normal)
    if not bm.faces:
        log("AVISO: peça vazia", name)
        bm.free()
        return None
    relax(bm, relax_iters)
    inflate(bm, offset)
    ob, edge = to_object(bm, name, body)
    set_attrs(ob, GEAR_IDS[gid], edge)
    solidify(ob, thickness)
    return ob


# ───────────────────────── capacete ─────────────────────────
def wrap_hull(bvh, center, radii, margin, iters=80, segs=64, rings=40):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings, radius=1.0)
    c = Vector(center)
    origem = c
    direcao, contato = [], []
    for v in bm.verts:
        q = Vector((c.x + v.co.x * radii[0], c.y + v.co.y * radii[1], c.z + v.co.z * radii[2]))
        d = (q - c).normalized()
        # A interseção MAIS EXTERNA, não a primeira: o raio que desce para o
        # queixo atravessa antes a cavidade da boca do modelo, e a casca do
        # capacete passava por dentro do rosto.
        r, origem_raio = None, c.copy()
        for _ in range(8):
            # 0,25 m: além do nariz (o ponto mais longe da cabeça, ~0,19) e antes do peito
            hit = bvh.ray_cast(origem_raio, d, 0.25 - (origem_raio - c).length)
            if hit[0] is None:
                break
            r = (hit[0] - c).length
            origem_raio = hit[0] + d * 1e-4
        if r is None:
            r = (q - c).length
        direcao.append(d)
        # Para baixo o raio bate no pescoço/ombro a distâncias irregulares; essa
        # parte é recortada depois, então ali vale só o alisamento (sem contato),
        # senão a borda inferior do capacete sai ondulada.
        pescoco = d.z < -0.55 and d.y > -0.30          # para baixo e não para a frente (queixo fica)
        contato.append(0.0 if pescoco else r + margin)
    bm.verts.ensure_lookup_table()
    viz = [[e.other_vert(v).index for e in v.link_edges] for v in bm.verts]
    r = contato[:]
    for _ in range(iters):
        r = [max(contato[i], 0.5 * r[i] + 0.5 * sum(r[j] for j in viz[i]) / len(viz[i])) for i in range(len(r))]
    for v in bm.verts:
        v.co = origem + direcao[v.index] * r[v.index]
    return bm


def head_landmarks(body, rig):
    co = [v.co.copy() for v in body.data.vertices]
    wh = weights_of(body, ["Head"])
    cab = [p for p, w in zip(co, wh) if w > 0.6]
    x0, x1 = min(p.x for p in cab), max(p.x for p in cab)
    y0, y1 = min(p.y for p in cab), max(p.y for p in cab)
    topo = max(p.z for p in cab)
    pescoco = bone_head(rig, "Neck")
    # queixo: o ponto mais baixo da metade da frente da cabeça (o nariz projeta
    # mais que o queixo, então "perto do ponto mais à frente" pegava a boca)
    meio_y = (y0 + y1) / 2
    frente = [p for p, w in zip(co, wh) if w > 0.5 and p.y < meio_y - 0.02 and abs(p.x) < 0.04 and p.z > pescoco.z]
    queixo = min(p.z for p in frente)
    return dict(x0=x0, x1=x1, y0=y0, y1=y1, topo=topo, queixo=queixo)


def build_helmet(body, rig, bvh):
    L = head_landmarks(body, rig)
    altura = L["topo"] - L["queixo"]
    olho = L["queixo"] + altura * 0.52
    cx, cy, cz = 0.0, (L["y0"] + L["y1"]) / 2 + 0.008, L["queixo"] + altura * 0.58
    radii = ((L["x1"] - L["x0"]) / 2 + 0.03, (L["y1"] - L["y0"]) / 2 + 0.03, altura * 0.55)
    hull = wrap_hull(bvh, (cx, cy, cz), radii, margin=0.020, iters=260)
    c = Vector((cx, cy, cz))
    rh = 0.11

    def angulo(p):                       # 0 = de frente, ±pi/2 = lados
        return math.atan2(p.x - cx, -(p.y - cy))

    def f_viseira(p):
        a = abs(angulo(p))
        t = a / (math.pi / 2)
        alto = olho + 0.036 - t * t * 0.028
        baixo = olho - 0.040 + t ** 1.5 * 0.034
        return smax((a - math.radians(78)) * rh, baixo - p.z, p.z - alto, k=0.008)

    # Abertura de baixo: protege o queixo na frente, sobe até a nuca atrás.
    frente, nuca = L["queixo"] - 0.020, L["queixo"] + 0.070

    def f_base(p):
        s = max(0.0, min(1.0, (p.y - L["y0"]) / (L["y1"] - L["y0"])))
        return (frente + (nuca - frente) * s ** 1.6) - p.z

    casca = hull.copy()
    cut_by_field(casca, lambda p: smax(f_base(p), -f_viseira(p), k=0.006))
    viseira = hull.copy()
    cut_by_field(viseira, f_viseira)
    hull.free()
    for v in viseira.verts:                  # viseira embutida na moldura
        v.co -= (v.co - c).normalized() * 0.005

    partes = []
    for bm, nome, gid, esp in ((casca, "Helmet", "helmet", 0.012), (viseira, "Visor", "visor", 0.005)):
        bm.normal_update()
        bm.faces.ensure_lookup_table()
        if bm.faces and (bm.faces[0].calc_center_median() - c).dot(bm.faces[0].normal) < 0:
            bmesh.ops.reverse_faces(bm, faces=bm.faces)
        ob, edge = to_object(bm, nome)
        set_attrs(ob, GEAR_IDS[gid], edge)
        solidify(ob, esp)
        weight_all_to(ob, "Head")
        partes.append(ob)
    helmet = partes[0]

    # Crista: lâmina fina no topo, da testa até a nuca.
    hb = BVHTree.FromObject(helmet, bpy.context.evaluated_depsgraph_get())
    cb = bmesh.new()
    aneis = []
    for k in range(29):
        t = k / 28.0
        ang = math.radians(32 + t * 118)
        d = Vector((0, -math.cos(ang), math.sin(ang)))
        hit = hb.ray_cast(c + d * 0.5, -d, 1.0)
        p = hit[0] if hit[0] is not None else c + d * radii[2]
        h = 0.017 * math.sin(math.pi * t) ** 0.6 + 0.002
        w = 0.0065 * (1.0 - 0.5 * t)
        q = p + d * h
        aneis.append([cb.verts.new(p - d * 0.003 + Vector((-w, 0, 0))), cb.verts.new(q + Vector((-w * 0.45, 0, 0))),
                      cb.verts.new(q + Vector((w * 0.45, 0, 0))), cb.verts.new(p - d * 0.003 + Vector((w, 0, 0)))])
    for a, b in zip(aneis, aneis[1:]):
        for i in range(3):
            cb.faces.new((a[i], b[i], b[i + 1], a[i + 1]))
    cb.faces.new(list(reversed(aneis[0])))
    cb.faces.new(aneis[-1])
    crest, _ = to_object(cb, "Crest")
    set_attrs(crest, GEAR_IDS["crest"], [1.0] * len(crest.data.vertices))
    weight_all_to(crest, "Head")
    partes.append(crest)

    # Módulos laterais com anel de luz (onde seriam as orelhas).
    for sx in (-1, 1):
        o = Vector((cx, cy + 0.012, olho - 0.010))
        hit = hb.ray_cast(o + Vector((sx * 0.5, 0, 0)), Vector((-sx, 0, 0)), 1.0)
        p = hit[0] if hit[0] is not None else o + Vector((sx * radii[0], 0, 0))
        pb = bmesh.new()
        bmesh.ops.create_cone(pb, cap_ends=True, cap_tris=False, segments=32, radius1=0.034, radius2=0.027, depth=0.018)
        for v in pb.verts:
            v.co = Vector((sx * (v.co.z + 0.004), v.co.y, v.co.x)) + p
        pod, _ = to_object(pb, "EarPod")
        dist = [Vector((0.0, (v.co - p).y, (v.co - p).z)).length for v in pod.data.vertices]
        set_attrs(pod, GEAR_IDS["earpod"], [0.034 - d for d in dist])
        weight_all_to(pod, "Head")
        partes.append(pod)
    return partes


def transfer_weights(src_body, ob):
    """Pesos do corpo mais próximo, para peças que não são cópia do corpo."""
    for g in src_body.vertex_groups:
        if g.name not in ob.vertex_groups:
            ob.vertex_groups.new(name=g.name)
    set_active(ob)
    mod = ob.modifiers.new("DT", "DATA_TRANSFER")
    mod.object = src_body
    mod.use_vert_data = True
    mod.data_types_verts = {"VGROUP_WEIGHTS"}
    mod.vert_mapping = "POLYINTERP_NEAREST"
    mod.layers_vgroup_select_src = "ALL"
    mod.layers_vgroup_select_dst = "NAME"
    bpy.ops.object.modifier_apply(modifier=mod.name)


def build_boot(body, co, W, tornozelo, pre, lado):
    """Chuteira por remesh volumétrico. O pé até o cano vira um volume fechado; o
    voxel (maior que o vão entre os dedos) funde os dedos numa forma só; Taubin
    alisa sem encolher; o corte reabre o cano com borda limpa."""
    w_pe = W(pre + "Foot", pre + "LowerLeg")
    bm = copy_region(body, lambda i: lado(i) and w_pe[i] > 0.3 and co[i].z < 0.32)
    cano = lambda p: p.z - (0.172 + (p.y - tornozelo.y) * 0.35)      # +Y é atrás: mais alto no calcanhar
    cut_by_field(bm, lambda p: cano(p) - 0.035)                       # sobra: o remesh come a borda
    bmesh.ops.holes_fill(bm, edges=bm.edges[:], sides=0)
    vol, _ = to_object(bm, pre + "BootVol")
    set_active(vol)
    m = vol.modifiers.new("Vox", "REMESH")
    m.mode = "VOXEL"
    m.voxel_size = 0.009
    m.adaptivity = 0.0
    bpy.ops.object.modifier_apply(modifier=m.name)
    bm = bmesh.new()
    bm.from_mesh(vol.data)
    bpy.data.objects.remove(vol)
    relax(bm, 14, 0.5, pin_boundary=False, taubin=True)
    inflate(bm, 0.007)
    cut_by_field(bm, cano)
    piso = min(v.co.z for v in bm.verts)
    for v in bm.verts:                               # sola plana, encostada no chão
        if v.co.z < piso + 0.010:
            v.co.z = piso + (v.co.z - piso) * 0.3
    boot, edge = to_object(bm, pre + "Boot")
    set_attrs(boot, GEAR_IDS["boot"], edge)
    solidify(boot, 0.005)
    transfer_weights(body, boot)
    return boot


# ───────────────────────── peças do corpo ─────────────────────────
def build_gear(body, rig):
    bvh = body_bvh(body)
    co = [v.co.copy() for v in body.data.vertices]
    W = lambda *n: weights_of(body, list(n))
    pecas = build_helmet(body, rig, bvh)

    quadril, peito, pescoco = bone_head(rig, "Hips"), bone_head(rig, "Chest"), bone_head(rig, "Neck")

    for s in (-1, 1):
        pre = "Left" if s < 0 else "Right"
        ombro, cotovelo, mao = bone_head(rig, pre + "UpperArm"), bone_head(rig, pre + "LowerArm"), bone_head(rig, pre + "Hand")
        joelho, tornozelo = bone_head(rig, pre + "LowerLeg"), bone_head(rig, pre + "Foot")
        lado = lambda i, s=s: s * co[i].x > 0.02

        # Ombreira: calota elíptica sobre o deltoide.
        w_braco = W(pre + "UpperArm", pre + "Shoulder", "Chest")
        c_omb = ombro + Vector((s * 0.035, 0.0, 0.035))
        fora = Vector((s * 0.80, 0.0, 0.60))
        def f_ombro(p, n, c=c_omb, s=s, ombro=ombro, fora=fora):
            d = p - c
            elip = math.sqrt(d.x ** 2 + (d.y / 0.92) ** 2 + (d.z / 1.08) ** 2) - 0.122
            # só onde a pele olha para fora/cima: a dobra da axila fica de fora
            return smax(elip, 0.118 - s * p.x, (ombro.z - 0.105) - p.z, (0.15 - n.dot(fora)) * 0.06, k=0.01)
        pecas.append(plate(body, pre + "Shoulder", "shoulder",
                           lambda i, w=w_braco, lado=lado: lado(i) and w[i] > 0.3 and co[i].z > ombro.z - 0.22,
                           f_ombro, 0.020, 0.010, relax_iters=8, use_normal=True))

        # Braçadeira: anel do meio do antebraço até o punho.
        w_ante = W(pre + "LowerArm")
        pecas.append(plate(body, pre + "Bracer", "bracer",
                           lambda i, w=w_ante: w[i] > 0.4,
                           lambda p, c=cotovelo, m=mao: smax(p.z - (c.z - 0.080), (m.z + 0.038) - p.z, k=0.004),
                           0.010, 0.008))

        # Caneleira: frente e laterais da canela.
        w_can = W(pre + "LowerLeg")
        pecas.append(plate(body, pre + "Shin", "shin",
                           lambda i, w=w_can: w[i] > 0.4,
                           lambda p, j=joelho, t=tornozelo: smax(p.z - (j.z - 0.070), (t.z + 0.125) - p.z,
                                                                 p.y - (j.y + 0.010), k=0.012),
                           0.013, 0.009, relax_iters=6))

        # Joelheira: concha na frente do joelho.
        w_joe = W(pre + "UpperLeg", pre + "LowerLeg")
        cj = joelho + Vector((0, -0.05, 0.005))
        pecas.append(plate(body, pre + "Knee", "knee",
                           lambda i, w=w_joe, lado=lado: lado(i) and w[i] > 0.4,
                           lambda p, cj=cj, j=joelho: smax(math.sqrt((p.x - cj.x) ** 2 + ((p.z - cj.z) / 1.25) ** 2) - 0.058,
                                                           p.y - (j.y - 0.020), k=0.008),
                           0.015, 0.010, relax_iters=8))

        pecas.append(build_boot(body, co, W, tornozelo, pre, lado))

    # Tronco.
    w_tronco = W("Chest", "Spine", "LeftShoulder", "RightShoulder")
    z_top, z_bot = pescoco.z - 0.072, peito.z + 0.060
    def f_peito(p):
        t = max(0.0, min(1.0, (p.z - z_bot) / (z_top - z_bot)))
        return smax(abs(p.x) - (0.098 + 0.072 * t), p.z - z_top, z_bot - p.z, p.y + 0.012,
                    p.z - (z_top - 0.050 + abs(p.x) * 0.9),          # recorte em V na gola
                    k=0.010)
    pecas.append(plate(body, "ChestPlate", "chest", lambda i: w_tronco[i] > 0.4 and co[i].y < 0.04,
                       f_peito, 0.017, 0.011, relax_iters=6))

    def f_costas(p):
        t = max(0.0, min(1.0, (p.z - (peito.z + 0.02)) / ((pescoco.z - 0.05) - (peito.z + 0.02))))
        return smax(abs(p.x) - (0.085 + 0.060 * t), p.z - (pescoco.z - 0.050), (peito.z + 0.020) - p.z, 0.015 - p.y, k=0.012)
    pecas.append(plate(body, "BackPlate", "back", lambda i: w_tronco[i] > 0.4 and co[i].y > -0.04,
                       f_costas, 0.016, 0.011, relax_iters=6))

    w_abd = W("Spine", "Chest", "Hips")
    def f_abs(p):
        return smax(abs(p.x) - 0.078, p.z - (peito.z + 0.030), (quadril.z + 0.150) - p.z, p.y + 0.020, k=0.010)
    pecas.append(plate(body, "AbsPlate", "abs", lambda i: w_abd[i] > 0.4 and co[i].y < 0.0,
                       f_abs, 0.009, 0.008, relax_iters=4))

    pecas = [p for p in pecas if p]
    for p in pecas:
        set_active(p)
        bpy.ops.object.shade_smooth()
    log("equipamento:", ", ".join(f"{p.name}({len(p.data.vertices)})" for p in pecas))
    return pecas
