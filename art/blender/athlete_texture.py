"""Etapa 3 do atleta: texturas (Blender faz o bake, numpy desenha o uniforme).

Pipeline por objeto (Body e Gear):
  1. BAKE DE GEOMETRIA (Cycles, tipo EMIT, 1 amostra): cada pixel da UV recebe
     a posição, a normal e o "de que parte do corpo eu sou" do ponto da malha
     que cai nele. Isso transforma a UV num G-buffer.
  2. DESENHO (numpy): com posição/normal por pixel, o uniforme é desenhado em
     coordenadas do corpo — painéis, linhas de energia, malha hexagonal, fibra
     de carbono — e não na UV, então não há costura de padrão entre ilhas.
  3. BAKE DE RELEVO E AO (Cycles): o relevo desenhado vira normal map em
     espaço tangente (o mesmo MikkTSpace do three.js) e o AO sai com o
     equipamento presente, então há sombra de contato embaixo das ombreiras.

Saídas por material (em frontend/assets/visual/athlete/):
  <nome>_albedo.png   cor neutra (sRGB). Áreas tingíveis são cinza-claro.
  <nome>_orm.png      R = AO, G = rugosidade, B = metal (padrão glTF)
  <nome>_normal.png   espaço tangente, OpenGL (+Y), como o glTF pede
  <nome>_mask.png     canais de tinta do time (linear):
                        Body: R camisa · G detalhe · B calção · A meião
                        Gear: R camisa · G detalhe · B chuteira · A meião
  <nome>_emit.png     intensidade das linhas de energia (cinza)
"""
import math
import os

import bpy
import numpy as np

from cf_common import log, new_image, set_active

ASSET_DIR = None          # definido pelo build


# ───────────────────────── utilidades numpy ─────────────────────────
def smooth(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def line(d, w):
    """Linha suave de meia-largura w (mesma unidade de d)."""
    return np.exp(-(d / w) ** 2)


def band(x, a, b, soft):
    return smooth(a - soft, a + soft, x) * (1.0 - smooth(b - soft, b + soft, x))


def hex_edge(x, y, size):
    """Distância (em frações de célula) até a aresta do hexágono mais próximo."""
    q, r = x / size, y / size
    sx, sy = 1.0, 1.7320508
    ax = np.mod(q, sx) - sx / 2, np.mod(r, sy) - sy / 2
    bx = np.mod(q - sx / 2, sx) - sx / 2, np.mod(r - sy / 2, sy) - sy / 2
    use_a = (ax[0] ** 2 + ax[1] ** 2) < (bx[0] ** 2 + bx[1] ** 2)
    gx = np.abs(np.where(use_a, ax[0], bx[0]))
    gy = np.abs(np.where(use_a, ax[1], bx[1]))
    c = np.maximum(gx * 0.5 + gy * 0.8660254, gx)
    return 0.5 - c


def triplanar(P, N, fn):
    """fn(u, v) avaliado nas três projeções e misturado pela normal."""
    w = np.abs(N) ** 4
    w /= (w.sum(-1, keepdims=True) + 1e-6)
    return fn(P[..., 1], P[..., 2]) * w[..., 0] + fn(P[..., 0], P[..., 2]) * w[..., 1] + fn(P[..., 0], P[..., 1]) * w[..., 2]


def noise2(x, y, scale, seed=0):
    """Ruído de valor barato (bilinear sobre grade pseudoaleatória)."""
    rng = np.random.default_rng(seed)
    g = rng.random((257, 257)).astype(np.float32)
    u, v = x / scale, y / scale
    i0, j0 = np.floor(u).astype(np.int64), np.floor(v).astype(np.int64)
    fu, fv = u - i0, v - j0
    fu, fv = fu * fu * (3 - 2 * fu), fv * fv * (3 - 2 * fv)
    i0, j0 = i0 % 256, j0 % 256
    a, b = g[i0, j0], g[i0 + 1, j0]
    c, d = g[i0, j0 + 1], g[i0 + 1, j0 + 1]
    return (a * (1 - fu) + b * fu) * (1 - fv) + (c * (1 - fu) + d * fu) * fv


def to_srgb(c):
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1 / 2.4) - 0.055)


# ───────────────────────── bake ─────────────────────────
def _bake_material(ob):
    mat = bpy.data.materials.new(ob.name + "_bake")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    img = nt.nodes.new("ShaderNodeTexImage")
    nt.links.new(em.outputs[0], out.inputs["Surface"])
    nt.nodes.active = img
    ob.data.materials.clear()
    ob.data.materials.append(mat)
    return mat, em, img


def _source(nt, kind, attr=None):
    """Nó que gera a grandeza a ser gravada, já mapeada para 0..1."""
    if kind == "attr":
        a = nt.nodes.new("ShaderNodeAttribute")
        a.attribute_name = attr
        return a.outputs["Color"] if attr.startswith("c_") else a.outputs["Fac"]
    geo = nt.nodes.new("ShaderNodeNewGeometry")
    vm = nt.nodes.new("ShaderNodeVectorMath")
    vm.operation = "MULTIPLY_ADD"
    nt.links.new(geo.outputs["Position" if kind == "pos" else "Normal"], vm.inputs[0])
    if kind == "pos":            # x,y em [-1,1] e z em [-0.25, 2.25] -> [0,1]
        vm.inputs[1].default_value = (0.5, 0.5, 0.4)
        vm.inputs[2].default_value = (0.5, 0.5, 0.1)
    else:
        vm.inputs[1].default_value = (0.5, 0.5, 0.5)
        vm.inputs[2].default_value = (0.5, 0.5, 0.5)
    return vm.outputs[0]


def bake_buffer(ob, res, kind, attr=None, margin=12):
    mat, em, imgn = _bake_material(ob)
    nt = mat.node_tree
    nt.links.new(_source(nt, kind, attr), em.inputs["Color"])
    img = new_image(f"buf_{ob.name}_{kind}_{attr}", res, alpha=True, float_buffer=True, color=(0, 0, 0, 0))
    imgn.image = img
    s = bpy.context.scene
    s.render.bake.margin = margin
    s.render.bake.margin_type = "EXTEND"
    set_active(ob)
    bpy.ops.object.bake(type="EMIT", use_clear=True, margin=margin)
    a = np.empty(res * res * 4, np.float32)
    img.pixels.foreach_get(a)
    bpy.data.images.remove(img)
    return a.reshape(res, res, 4)


def coverage(ob, res):
    """1 onde a UV tem malha (sem a margem de extensão)."""
    b = bake_buffer(ob, res, "attr", "_one", margin=0)
    return b[..., 0] > 0.5


def gbuffer(ob, res, attrs=()):
    P = bake_buffer(ob, res, "pos")[..., :3]
    P = (P - np.array([0.5, 0.5, 0.1], np.float32)) / np.array([0.5, 0.5, 0.4], np.float32)
    N = bake_buffer(ob, res, "nor")[..., :3] * 2.0 - 1.0
    N /= (np.linalg.norm(N, axis=-1, keepdims=True) + 1e-6)
    out = {"P": P, "N": N}
    for a in attrs:
        b = bake_buffer(ob, res, "attr", a)
        out[a] = b[..., :3] if a.startswith("c_") else b[..., 0]
    return out


def add_one_attr(ob):
    me = ob.data
    if "_one" not in me.attributes:
        me.attributes.new("_one", "FLOAT", "POINT")
    me.attributes["_one"].data.foreach_set("value", [1.0] * len(me.vertices))


def weight_color_attrs(ob, groups):
    """Pesos somados por região viram atributos de cor (c_A, c_B, c_C)."""
    idx = {g.name: g.index for g in ob.vertex_groups}
    n = len(ob.data.vertices)
    vals = {k: np.zeros(n, np.float32) for k in groups}
    for v in ob.data.vertices:
        for g in v.groups:
            for k, nomes in groups.items():
                if any(idx.get(nm) == g.group for nm in nomes):
                    vals[k][v.index] += g.weight
    keys = list(groups)
    for ci in range(0, len(keys), 3):
        trio = keys[ci:ci + 3] + [None] * (3 - len(keys[ci:ci + 3]))
        nome = "c_" + "ABCDEFG"[ci // 3]
        if nome in ob.data.attributes:
            ob.data.attributes.remove(ob.data.attributes[nome])
        at = ob.data.attributes.new(nome, "FLOAT_COLOR", "POINT")
        cor = np.zeros((n, 4), np.float32)
        cor[:, 3] = 1.0
        for j, k in enumerate(trio):
            if k:
                cor[:, j] = vals[k]
        at.data.foreach_set("color", cor.ravel())
    return {k: ("c_" + "ABCDEFG"[i // 3], i % 3) for i, k in enumerate(keys)}


# ───────────────────────── gravação ─────────────────────────
WEB_DIR = None            # se definido, cada PNG mestre ganha uma cópia .webp aqui


def write_png(arr, path, srgb=False, web=True):
    h, w = arr.shape[:2]
    ch = arr.shape[2] if arr.ndim == 3 else 1
    rgba = np.ones((h, w, 4), np.float32)
    if ch == 1:
        rgba[..., :3] = arr[..., None] if arr.ndim == 2 else arr
    else:
        rgba[..., :ch] = arr
    if srgb:
        rgba[..., :3] = to_srgb(rgba[..., :3])
    img = new_image("out_" + os.path.basename(path), w, alpha=(ch == 4))
    img.colorspace_settings.name = "sRGB" if srgb else "Non-Color"
    img.pixels.foreach_set(np.clip(rgba, 0, 1).ravel())
    img.filepath_raw = path
    img.file_format = "PNG"
    img.save()
    if web and WEB_DIR:
        if ch == 4:
            # Dado no alfa (máscara do meião): o WebP descarta o RGB onde alfa = 0,
            # então esses vão em PNG, que guarda os quatro canais intactos.
            img.filepath_raw = os.path.join(WEB_DIR, os.path.basename(path))
            img.save()
        else:
            # emissão sem perda (é dado, não foto); o resto WebP 90
            sem_perda = path.endswith("_emit.png")
            img.filepath_raw = os.path.join(WEB_DIR, os.path.basename(path)[:-4] + ".webp")
            img.file_format = "WEBP"
            img.save(quality=100 if sem_perda else 90)
    bpy.data.images.remove(img)
    log("textura", os.path.basename(path), f"{w}x{h}")


# ───────────────────────── desenho: uniforme (Body) ─────────────────────────
DARK = np.array([0.018, 0.020, 0.025], np.float32)       # tecido grafite
TINT = np.array([0.72, 0.72, 0.72], np.float32)          # área tingível (neutra)


def paint_body(G, rig_pts):
    P, N = G["P"], G["N"]
    x, y, z = P[..., 0], P[..., 1], P[..., 2]
    nx, ny, nz = N[..., 0], N[..., 1], N[..., 2]
    R = G["regions"]
    tronco, braco, ante = R["torso"], R["uparm"], R["lowarm"]
    mao, coxa, canela, pe, cab = R["hand"], R["thigh"], R["shin"], R["foot"], R["head"]
    J = rig_pts
    side = np.sign(x + 1e-6)

    # Malha de compressão: tricô em losango (relevo fino) + leve variação de tom.
    knit = triplanar(P, N, lambda u, v: np.sin(u * 2 * math.pi / 0.007 + v * 2 * math.pi / 0.011) *
                     np.sin(u * 2 * math.pi / 0.007 - v * 2 * math.pi / 0.011))
    height = 0.5 + 0.10 * knit
    tom = 0.92 + 0.10 * noise2(x * 3 + z, y * 3 + z * 2, 0.05, 1)

    # ── regiões de tinta ──
    camisa = np.clip(tronco + braco, 0, 1)
    cintura = J["Hips"][2] + 0.075
    camisa *= smooth(cintura - 0.01, cintura + 0.01, z)
    manga_fim = J["LowerArm"][2] + 0.065
    camisa *= np.where(braco > 0.3, smooth(manga_fim - 0.006, manga_fim + 0.006, z), 1.0)
    lateral = smooth(0.56, 0.64, np.abs(nx)) * (tronco > 0.4) * band(z, cintura + 0.02, J["Chest"][2] + 0.25, 0.01)
    # gola escura: o pescoço tem metade do peso no peito, e sem o limiar ele
    # saía meio tingido (um cinza-azulado lavado entre o capacete e o peitoral)
    gola = np.maximum(smooth(0.12, 0.30, cab), smooth(J["Neck"][2] - 0.05, J["Neck"][2] - 0.02, z) * (np.abs(x) < 0.09))
    primario = np.clip(camisa * (1 - lateral) * (1 - gola), 0, 1)

    # faixa em V (detalhe) atravessando o abdômen e a lombar
    diag = band(z - 0.35 * np.abs(x), J["Spine"][2] + 0.02, J["Spine"][2] + 0.06, 0.004)
    punho_manga = band(z, manga_fim, manga_fim + 0.022, 0.003) * (braco > 0.2)
    detalhe = np.clip((diag * (tronco > 0.4) * (1 - lateral) + punho_manga) * camisa, 0, 1)
    primario *= (1 - detalhe)

    calcao_fim = J["LowerLeg"][2] + 0.21
    calcao = np.clip((coxa + tronco) * (z < cintura + 0.01) * smooth(calcao_fim - 0.006, calcao_fim + 0.006, z), 0, 1)
    calcao *= (1 - mao) * (1 - braco) * (1 - ante)
    # listra lateral do calção (detalhe)
    faixa_calcao = smooth(0.80, 0.86, nx * side) * calcao
    calcao *= (1 - faixa_calcao)
    detalhe = np.clip(detalhe + faixa_calcao, 0, 1)

    meiao = np.clip(canela, 0, 1) * smooth(0.0, 0.01, J["LowerLeg"][2] - 0.02 - z)

    # Painéis laterais: respiro perfurado (relevo de furinhos hexagonais).
    furos = triplanar(P, N, lambda u, v: hex_edge(u, v, 0.009))
    height -= lateral * 0.25 * smooth(0.18, 0.08, furos)

    # ── linhas de energia ──
    emit = np.zeros_like(z)
    # braço e perna: linha na face externa do membro, por ângulo em volta dele
    phi = np.arctan2(ny, nx * side)                                   # 0 = lado de fora
    membro = np.clip(braco + ante, 0, 1) * (z < J["UpperArm"][2] - 0.05)
    emit += line(phi * 0.045, 0.0022) * membro
    emit += line((phi - 0.9) * 0.045, 0.0016) * np.clip(ante, 0, 1)
    perna = np.clip(coxa + canela, 0, 1) * (z < cintura - 0.08) * (z > 0.17)
    emit += line(phi * 0.07, 0.0024) * perna
    # anéis: punho, barra da manga, barra do calção, cós
    emit += line(z - (J["Hand"][2] + 0.045), 0.0018) * np.clip(ante, 0, 1)
    emit += line(z - (manga_fim - 0.006), 0.0016) * (braco > 0.2)
    emit += line(z - (calcao_fim - 0.008), 0.0018) * np.clip(coxa, 0, 1)
    emit += line(z - (cintura + 0.004), 0.0016) * (tronco > 0.4)
    # contorno dos painéis laterais e "V" de energia no abdômen
    emit += line(np.abs(nx) - 0.60, 0.012) * (tronco > 0.4) * band(z, cintura + 0.02, J["Chest"][2] + 0.25, 0.01)
    vee = z - (J["Hips"][2] + 0.13 + np.abs(x) * 0.95)
    emit += line(vee, 0.0018) * (ny < -0.25) * (np.abs(x) < 0.13) * (tronco > 0.4)
    # coluna: traço de circuito nas costas
    emit += line(x, 0.0018) * (ny > 0.35) * band(z, cintura + 0.02, J["Chest"][2] + 0.04, 0.01)
    emit += line(z - (cintura + 0.07 + np.abs(x) * 0.7), 0.0016) * (ny > 0.35) * (np.abs(x) < 0.10)
    # luva: ponto de energia no dorso da mão
    emit += line(np.hypot(phi * 0.03, z - (J["Hand"][2] - 0.05)), 0.006) * np.clip(mao, 0, 1) * 0.8
    emit = np.clip(emit, 0, 1)
    height -= emit * 0.35                                     # a linha corre num sulco

    # Costuras (sulco fino) nas bordas das regiões de cor
    for m in (primario, calcao, detalhe, meiao):
        borda = 4.0 * m * (1 - m)
        height -= 0.25 * borda

    # ── albedo / rugosidade / metal ──
    tint = np.clip(primario + detalhe + calcao + meiao, 0, 1)
    alb = DARK[None, None, :] * (1 - tint[..., None]) + TINT[None, None, :] * tint[..., None]
    hexprint = triplanar(P, N, lambda u, v: hex_edge(u, v, 0.03))
    alb *= (1.0 - 0.10 * primario * smooth(0.06, 0.02, hexprint) * smooth(J["Hips"][2], J["Chest"][2] + 0.3, z))[..., None]
    luva = np.clip(mao, 0, 1)
    alb = alb * (1 - luva[..., None]) + np.array([0.012, 0.012, 0.014])[None, None, :] * luva[..., None]
    alb *= tom[..., None]
    alb = alb * (1 - emit[..., None]) + np.array([0.9, 0.9, 0.9])[None, None, :] * emit[..., None]

    rough = 0.66 - 0.06 * knit * 0.5 + lateral * 0.08 - luva * 0.22 - emit * 0.35
    metal = np.zeros_like(z)
    mask = np.stack([primario, detalhe, calcao, meiao], -1)
    return alb, rough, metal, mask, emit, np.clip(height, 0, 1)


# ───────────────────────── desenho: equipamento (Gear) ─────────────────────────
CARBON = np.array([0.028, 0.030, 0.034], np.float32)


def carbon_weave(P, N):
    """Sarja 2x2 de fibra de carbono (projeção triplanar)."""
    def f(u, v):
        a = np.floor(u / 0.0045) + np.floor(v / 0.0045)
        dirn = np.mod(a, 2)
        s = np.where(dirn > 0.5, np.sin(u * 2 * math.pi / 0.0045), np.sin(v * 2 * math.pi / 0.0045))
        return dirn * 0.6 + 0.4 * (0.5 + 0.5 * s)
    return triplanar(P, N, f)


def paint_gear(G, J):
    P, N = G["P"], G["N"]
    x, y, z = P[..., 0], P[..., 1], P[..., 2]
    nx, ny, nz = N[..., 0], N[..., 1], N[..., 2]
    gid = np.rint(G["gid"] * 1.0).astype(np.int32)
    e = G["edge"]
    side = np.sign(x + 1e-6)
    ids = {k: (gid == v).astype(np.float32) for k, v in dict(
        helmet=1, visor=2, shoulder=3, chest=4, back=5, abs=6, bracer=7, shin=8, knee=9, boot=10,
        earpod=12, crest=13).items()}

    cw = carbon_weave(P, N)
    trim = smooth(0.013, 0.010, e)                            # faixa junto da borda
    emit_borda = line(e - 0.017, 0.0016)                       # filete de luz rente à faixa

    prim = np.zeros_like(z); det = np.zeros_like(z); chut = np.zeros_like(z); mei = np.zeros_like(z)
    emit = np.zeros_like(z); height = np.full_like(z, 0.5)
    rough = np.full_like(z, 0.35); metal = np.zeros_like(z)
    carb = np.zeros_like(z)

    # capacete: casco na cor do time, faixa central no detalhe, moldura escura
    h = ids["helmet"]
    faixa = smooth(0.030, 0.026, np.abs(x)) * (z > J["Head"][2] + 0.02)
    prim += h * (1 - faixa) * (1 - trim)
    det += h * faixa * (1 - trim)
    emit += h * (line(np.abs(x) - 0.030, 0.0014) * (z > J["Head"][2] + 0.03) + emit_borda * 0.9)
    rough = np.where(h > 0, 0.22 - trim * 0.0, rough)
    height += h * (trim * 0.25 - line(np.abs(x) - 0.030, 0.002) * 0.3)
    # módulos laterais: carbono com anel de luz
    pod = ids["earpod"]
    emit += pod * line(e - 0.006, 0.0018)
    carb += pod * (1 - line(e - 0.006, 0.003))
    # crista: detalhe com o fio de cima aceso
    cr = ids["crest"]
    det += cr
    emit += cr * smooth(0.70, 0.9, nz) * 0.6
    # viseira: vidro fumê espelhado, com retícula de HUD bem fraca
    v = ids["visor"]
    hud = line(hex_edge(x, z, 0.009), 0.04) * smooth(0.0, 0.05, z - J["Head"][2])
    emit += v * (line(e, 0.0022) * 0.9 + hud * 0.035)
    rough = np.where(v > 0, 0.05, rough)
    metal = np.where(v > 0, 1.0, metal)

    # ombreiras: casco do time, aba de detalhe, filete de luz
    o = ids["shoulder"]
    prim += o * (1 - trim)
    det += o * trim
    emit += o * emit_borda
    height += o * (trim * 0.35)
    # peito, costas, abdômen: carbono com contorno na cor e núcleo de energia
    for k, nucleo in (("chest", True), ("back", False), ("abs", False)):
        m = ids[k]
        carb += m * (1 - trim)
        det += m * trim * (0 if k == "abs" else 1)
        prim += m * trim * (1 if k == "abs" else 0)
        emit += m * emit_borda
        height += m * trim * 0.3
    # núcleo: hexágono aceso no esterno
    cz = J["Chest"][2] + 0.205
    core_d = hex_edge(x + 0.0, z - cz + 0.0, 0.075)
    dentro = (np.hypot(x, (z - cz)) < 0.045).astype(np.float32)
    emit += ids["chest"] * dentro * (line(core_d - 0.12, 0.025) + 0.35 * smooth(0.25, 0.4, core_d))
    height += ids["chest"] * dentro * 0.15
    # células de energia nas costas: duas barras verticais
    for sx in (-0.045, 0.045):
        emit += ids["back"] * band(x, sx - 0.006, sx + 0.006, 0.0015) * band(z, J["Chest"][2] + 0.10, J["Chest"][2] + 0.26, 0.004)
    # braçadeira: cor de detalhe com dois anéis de luz
    b = ids["bracer"]
    det += b
    for dz in (0.022, 0.034):
        emit += b * line(z - (J["Hand"][2] + 0.04 + dz), 0.0013)
    height += b * 0.1
    # caneleira: meião com nervura central de carbono e fio de luz
    s = ids["shin"]
    nerv = smooth(0.016, 0.012, np.abs(x - J["shin_x"] * side))
    mei += s * (1 - nerv) * (1 - trim)
    carb += s * (nerv + trim * (1 - nerv))
    emit += s * (line(np.abs(x - J["shin_x"] * side) - 0.016, 0.0013) + emit_borda * 0.8)
    # joelheira: carbono com borda na cor
    k = ids["knee"]
    carb += k * (1 - trim)
    prim += k * trim
    emit += k * emit_borda
    # chuteira: cor da chuteira, sola de borracha com filete de luz, bico de detalhe
    c = ids["boot"]
    sola = smooth(0.030, 0.024, z) + smooth(-0.55, -0.7, nz)
    sola = np.clip(sola, 0, 1)
    bico = smooth(J["toe_y"] + 0.07, J["toe_y"] + 0.05, y) * (1 - sola)
    calcanhar = smooth(J["heel_y"] - 0.035, J["heel_y"] - 0.02, y) * (1 - sola)
    chut += c * (1 - sola) * (1 - bico) * (1 - calcanhar) * (1 - trim)
    det += c * bico
    carb += c * (calcanhar + trim * (1 - sola))
    emit += c * (line(z - 0.033, 0.0016) * (1 - smooth(-0.3, -0.5, nz)) + 0.9 * line(z - 0.012, 0.0014) * (nz > -0.4))
    # traço diagonal na lateral (detalhe)
    diag = band((z - 0.06) - (y - J["toe_y"]) * 0.45, 0.0, 0.012, 0.002) * (np.abs(nx) > 0.5) * (1 - sola)
    det += c * diag
    chut *= (1 - c * diag)
    rough = np.where(c * sola > 0.5, 0.75, rough)
    height += c * (-sola * 0.15 + calcanhar * 0.1)

    carb = np.clip(carb, 0, 1)
    emit = np.clip(emit, 0, 1)
    tint = np.clip(prim + det + chut + mei, 0, 1)
    # carbono: tom e relevo da trama
    alb = np.zeros(P.shape, np.float32) + np.array([0.06, 0.062, 0.068], np.float32)[None, None, :]
    alb = alb * (1 - carb[..., None]) + (CARBON[None, None, :] * (0.7 + 0.6 * cw[..., None])) * carb[..., None]
    alb = alb * (1 - tint[..., None]) + TINT[None, None, :] * tint[..., None]
    alb = alb * (1 - v[..., None]) + np.array([0.008, 0.009, 0.011])[None, None, :] * v[..., None]
    alb = alb * (1 - emit[..., None]) + np.array([0.9, 0.9, 0.9])[None, None, :] * emit[..., None]
    height += carb * (cw - 0.5) * 0.12
    height -= emit * 0.2
    rough = np.where(carb > 0.5, 0.30 + 0.05 * cw, rough)
    rough = np.clip(rough - emit * 0.15, 0.03, 1)
    mask = np.clip(np.stack([prim, det, chut, mei], -1), 0, 1)
    return alb, rough, metal, mask, emit, np.clip(height, 0, 1)


# ───────────────────────── relevo -> normal map e AO ─────────────────────────
def bake_normal_and_ao(ob, height_png, res, ao_res, distance):
    mat = bpy.data.materials.new(ob.name + "_nbake")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    hi = nt.nodes.new("ShaderNodeTexImage")
    hi.image = bpy.data.images.load(height_png, check_existing=False)
    hi.image.colorspace_settings.name = "Non-Color"
    hi.interpolation = "Cubic"
    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Distance"].default_value = distance
    bump.inputs["Strength"].default_value = 1.0
    nt.links.new(hi.outputs["Color"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    nt.links.new(bsdf.outputs[0], out.inputs["Surface"])
    tgt = nt.nodes.new("ShaderNodeTexImage")
    nt.nodes.active = tgt
    ob.data.materials.clear()
    ob.data.materials.append(mat)

    s = bpy.context.scene
    s.cycles.samples = 4
    s.render.bake.margin = 12
    s.render.bake.normal_space = "TANGENT"
    nimg = new_image(ob.name + "_n", res, float_buffer=True, color=(0.5, 0.5, 1, 1))
    nimg.colorspace_settings.name = "Non-Color"
    tgt.image = nimg
    set_active(ob)
    bpy.ops.object.bake(type="NORMAL", use_clear=True, margin=12, normal_space="TANGENT")
    nrm = np.empty(res * res * 4, np.float32)
    nimg.pixels.foreach_get(nrm)

    s.cycles.samples = 48
    aimg = new_image(ob.name + "_ao", ao_res, float_buffer=True, color=(1, 1, 1, 1))
    aimg.colorspace_settings.name = "Non-Color"
    tgt.image = aimg
    bpy.ops.object.bake(type="AO", use_clear=True, margin=12)
    ao = np.empty(ao_res * ao_res * 4, np.float32)
    aimg.pixels.foreach_get(ao)
    ao = ao.reshape(ao_res, ao_res, 4)[..., 0]
    if ao_res != res:                                  # AO é de baixa frequência: sobe bilinear
        k = res // ao_res
        ao = np.repeat(np.repeat(ao, k, 0), k, 1)
        ao = (ao + np.roll(ao, 1, 0) + np.roll(ao, 1, 1) + np.roll(np.roll(ao, 1, 0), 1, 1)) / 4
    return nrm.reshape(res, res, 4)[..., :3], ao


def texture_object(ob, kind, res, ao_res, joints, out_dir, name):
    add_one_attr(ob)
    attrs = ["_one"]
    if kind == "body":
        mapa = weight_color_attrs(ob, {
            "torso": ["Hips", "Spine", "Chest", "LeftShoulder", "RightShoulder"],
            "uparm": ["LeftUpperArm", "RightUpperArm"],
            "lowarm": ["LeftLowerArm", "RightLowerArm"],
            "hand": ["LeftHand", "RightHand"],
            "thigh": ["LeftUpperLeg", "RightUpperLeg"],
            "shin": ["LeftLowerLeg", "RightLowerLeg"],
            "foot": ["LeftFoot", "RightFoot"],
            "head": ["Neck", "Head"],
        })
        attrs += sorted({a for a, _ in mapa.values()})
    else:
        attrs += ["gid", "edge"]
    G = gbuffer(ob, res, attrs)
    cov = coverage(ob, res)
    if kind == "body":
        G["regions"] = {k: G[a][..., ch] for k, (a, ch) in mapa.items()}
        alb, rough, metal, mask, emit, height = paint_body(G, joints)
    else:
        G["gid"] = G["gid"] * 1.0
        alb, rough, metal, mask, emit, height = paint_gear(G, joints)
    del G

    hp = os.path.join(out_dir, f"{name}_height.png")
    write_png(height, hp, web=False)
    nrm, ao = bake_normal_and_ao(ob, hp, res, ao_res, distance=0.0035)
    for im in [im for im in bpy.data.images if im.filepath and os.path.basename(im.filepath) == os.path.basename(hp)]:
        bpy.data.images.remove(im)
    ao = np.clip(0.35 + 0.65 * ao, 0, 1)
    orm = np.stack([ao, np.clip(rough, 0.03, 1), metal], -1)
    write_png(alb, os.path.join(out_dir, f"{name}_albedo.png"), srgb=True)
    write_png(orm, os.path.join(out_dir, f"{name}_orm.png"))
    write_png(nrm, os.path.join(out_dir, f"{name}_normal.png"))
    write_png(mask, os.path.join(out_dir, f"{name}_mask.png"))
    write_png(emit, os.path.join(out_dir, f"{name}_emit.png"))
    os.remove(hp)
    log("coberto:", f"{cov.mean() * 100:.1f}% da UV")
