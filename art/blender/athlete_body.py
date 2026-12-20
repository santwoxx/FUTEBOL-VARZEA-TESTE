"""Etapa 1 do atleta: corpo base do MPFB adaptado ao esqueleto do jogo.

Saída: o objeto "Body" (malha) com pesos já nos nomes de osso do jogo, preso
ao armature "CF_Rig". Três decisões que vêm direto do frontend/index.html:

1. NOMES DOS OSSOS. O animateHumanoid() gira grupos chamados Hips, Spine,
   Chest, Neck, Head, Left/Right Shoulder/UpperArm/LowerArm/Hand e
   Left/Right UpperLeg/LowerLeg/Foot. O rig "game_engine" do MPFB tem 53 ossos
   (dedos, ball, spine_02, Root); os pesos deles são somados no osso do jogo
   que os contém.
2. LADO. No jogo, "Left" é o lado x<0 (side = -1). No MPFB o sufixo _l é o
   lado anatômico esquerdo, que fica em x>0. Então _l -> Right e _r -> Left.
   (Não é erro: é só o referencial do jogo.)
3. POSE DE REPOUSO E ESCALA. As animações escrevem rotações ABSOLUTAS assumindo
   braços pendurados e cotovelo reto, e posição absoluta do quadril em 1,05.
   O MPFB nasce em pose "A" com o cotovelo dobrado; aqui a pose é corrigida e
   aplicada como repouso, e o boneco é escalado para o pelvis cair em 1,05.
"""
import bmesh
import bpy
from mathutils import Matrix, Vector

from cf_common import apply_all_modifiers, enable_mpfb, log, mpfb, set_active

HIP_HEIGHT = 1.05

# Atleta: homem adulto magro e definido. Raça só mexe no formato do rosto, que
# o capacete cobre — fica uma mistura neutra.
MACRO = {
    "gender": 1.0, "age": 0.45, "muscle": 1.0, "weight": 0.56, "proportions": 1.0,
    "height": 0.60, "cupsize": 0.5, "firmness": 0.5,
    "race": {"asian": 0.25, "caucasian": 0.30, "african": 0.45},
}

FINGERS = ("thumb", "index", "middle", "ring", "pinky")


def game_bone_for(mpfb_name):
    """Para cada osso do MPFB, em quais ossos do jogo o peso dele cai (e quanto)."""
    n = mpfb_name
    side = None
    if n.endswith("_l"):
        side, n = "Right", n[:-2]
    elif n.endswith("_r"):
        side, n = "Left", n[:-2]
    if n == "pelvis":
        return {"Hips": 1.0}
    if n == "spine_01":
        return {"Spine": 1.0}
    if n == "spine_02":
        return {"Spine": 0.5, "Chest": 0.5}
    if n == "spine_03":
        return {"Chest": 1.0}
    if n == "neck_01":
        return {"Neck": 1.0}
    if n == "head":
        return {"Head": 1.0}
    if side:
        if n == "clavicle":
            return {side + "Shoulder": 1.0}
        if n == "upperarm":
            return {side + "UpperArm": 1.0}
        if n == "lowerarm":
            return {side + "LowerArm": 1.0}
        if n == "hand" or n.split("_")[0] in FINGERS:
            return {side + "Hand": 1.0}
        if n == "thigh":
            return {side + "UpperLeg": 1.0}
        if n == "calf":
            return {side + "LowerLeg": 1.0}
        if n in ("foot", "ball"):
            return {side + "Foot": 1.0}
    return {}


# Osso do jogo -> (osso do MPFB que dá a posição da junta, pai no jogo)
GAME_RIG = {
    "Hips":          ("pelvis",     None),
    "Spine":         ("spine_01",   "Hips"),
    "Chest":         ("spine_03",   "Spine"),
    "Neck":          ("neck_01",    "Chest"),
    "Head":          ("head",       "Neck"),
    "LeftShoulder":  ("clavicle_r", "Chest"),
    "LeftUpperArm":  ("upperarm_r", "LeftShoulder"),
    "LeftLowerArm":  ("lowerarm_r", "LeftUpperArm"),
    "LeftHand":      ("hand_r",     "LeftLowerArm"),
    "RightShoulder": ("clavicle_l", "Chest"),
    "RightUpperArm": ("upperarm_l", "RightShoulder"),
    "RightLowerArm": ("lowerarm_l", "RightUpperArm"),
    "RightHand":     ("hand_l",     "RightLowerArm"),
    "LeftUpperLeg":  ("thigh_r",    "Hips"),
    "LeftLowerLeg":  ("calf_r",     "LeftUpperLeg"),
    "LeftFoot":      ("foot_r",     "LeftLowerLeg"),
    "RightUpperLeg": ("thigh_l",    "Hips"),
    "RightLowerLeg": ("calf_l",     "RightUpperLeg"),
    "RightFoot":     ("foot_l",     "RightLowerLeg"),
}
GAME_BONES = list(GAME_RIG.keys())


# Alvos finos do MPFB além dos macros (nome do arquivo .target -> peso). Viram
# shape keys e são assados junto com os macros em bake_shape_and_drop_helpers.
TARGETS = {}


def create_mpfb_human():
    enable_mpfb()
    HumanService = mpfb("mpfb.services.humanservice", "HumanService")
    body = HumanService.create_human(macro_detail_dict=MACRO)
    if TARGETS:
        TargetService = mpfb("mpfb.services.targetservice", "TargetService")
        for nome, peso in TARGETS.items():
            TargetService.load_target(body, TargetService.target_full_path(nome), weight=peso, name=nome)
    rig = HumanService.add_builtin_rig(body, "game_engine")
    return body, rig


def bake_shape_and_drop_helpers(body):
    set_active(body)
    if body.data.shape_keys:
        bpy.ops.object.shape_key_remove(all=True, apply_mix=True)
    for m in list(body.modifiers):
        if m.type == "MASK":
            body.modifiers.remove(m)
    gi = body.vertex_groups["body"].index
    bm = bmesh.new()
    bm.from_mesh(body.data)
    dl = bm.verts.layers.deform.active
    lixo = [v for v in bm.verts if v[dl].get(gi, 0.0) < 0.5]
    bmesh.ops.delete(bm, geom=lixo, context="VERTS")
    bm.to_mesh(body.data)
    bm.free()
    log("corpo sem helpers:", len(body.data.vertices), "vértices")


def remap_weights(body, rig):
    """Soma os pesos do MPFB nos ossos do jogo e deixa no máximo 4 por vértice."""
    mpfb_bones = {b.name for b in rig.data.bones}
    idx_to_name = {g.index: g.name for g in body.vertex_groups}
    novos = []
    for v in body.data.vertices:
        acc = {}
        for g in v.groups:
            nome = idx_to_name[g.group]
            if nome not in mpfb_bones:
                continue
            for alvo, f in game_bone_for(nome).items():
                acc[alvo] = acc.get(alvo, 0.0) + g.weight * f
        top = sorted(acc.items(), key=lambda kv: -kv[1])[:4]
        s = sum(w for _, w in top)
        novos.append([(n, w / s) for n, w in top if w / s > 0.004] if s > 0 else [])
    sem_peso = sum(1 for n in novos if not n)
    if sem_peso:
        log("AVISO: vértices sem peso:", sem_peso)
    for g in list(body.vertex_groups):
        body.vertex_groups.remove(g)
    grupos = {n: body.vertex_groups.new(name=n) for n in GAME_BONES}
    for i, pares in enumerate(novos):
        for n, w in pares:
            grupos[n].add([i], w, "REPLACE")


def rebuild_armature(rig):
    """Troca os 53 ossos do MPFB pelos 19 do jogo, nas mesmas juntas."""
    set_active(rig)
    bpy.ops.object.mode_set(mode="EDIT")
    eb = rig.data.edit_bones
    heads = {b.name: (b.head.copy(), b.tail.copy()) for b in eb}
    for b in list(eb):
        eb.remove(b)
    criados = {}
    for nome, (fonte, pai) in GAME_RIG.items():
        h, t = heads[fonte]
        b = eb.new(nome)
        b.head, b.tail = h, t
        if (t - h).length < 0.03:                    # mão/pé do MPFB são curtinhos
            b.tail = h + (t - h).normalized() * 0.08
        criados[nome] = b
    for nome, (_, pai) in GAME_RIG.items():
        if pai:
            criados[nome].parent = criados[pai]
            criados[nome].use_connect = False
    bpy.ops.object.mode_set(mode="OBJECT")


def aim_bone(rig, nome, alvo_dir):
    """Gira o pose bone (no espaço do armature) para a cauda apontar em alvo_dir."""
    pb = rig.pose.bones[nome]
    cabeca = pb.head.copy()
    atual = (pb.tail - pb.head).normalized()
    q = atual.rotation_difference(alvo_dir.normalized())
    pb.matrix = Matrix.Translation(cabeca) @ q.to_matrix().to_4x4() @ Matrix.Translation(-cabeca) @ pb.matrix
    bpy.context.view_layer.update()


def apply_game_rest_pose(body, rig):
    """Braços pendurados (12° de abertura, como o upperArm.rotation.z = 0,22 do
    jogo), cotovelo reto, pernas quase retas. Depois vira a pose de repouso."""
    import math
    set_active(rig)
    bpy.ops.object.mode_set(mode="POSE")
    abre = math.radians(12.0)
    for lado, sx in (("Left", -1.0), ("Right", 1.0)):
        braco = Vector((sx * math.sin(abre), -0.04, -math.cos(abre)))
        aim_bone(rig, lado + "UpperArm", braco)
        aim_bone(rig, lado + "LowerArm", braco)
        aim_bone(rig, lado + "Hand", braco)
        perna = Vector((sx * math.sin(math.radians(2.5)), 0.0, -1.0))
        aim_bone(rig, lado + "UpperLeg", perna)
        aim_bone(rig, lado + "LowerLeg", perna)
    bpy.ops.object.mode_set(mode="OBJECT")

    set_active(body)
    for m in body.modifiers:
        if m.type == "ARMATURE":
            bpy.ops.object.modifier_apply(modifier=m.name)
    set_active(rig)
    bpy.ops.object.mode_set(mode="POSE")
    bpy.ops.pose.armature_apply(selected=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    arm = body.modifiers.new("Armature", "ARMATURE")
    arm.object = rig


def scale_to_game(body, rig):
    s = HIP_HEIGHT / (rig.matrix_world @ rig.data.bones["Hips"].head_local).z
    body.parent = None
    for o in (rig, body):
        o.matrix_world = Matrix.Scale(s, 4) @ o.matrix_world
        set_active(o)
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    body.parent = rig
    body.matrix_parent_inverse = Matrix.Identity(4)
    log(f"escala {s:.4f}: quadril em {HIP_HEIGHT}")


def build_body():
    body, rig = create_mpfb_human()
    bake_shape_and_drop_helpers(body)
    remap_weights(body, rig)
    rebuild_armature(rig)
    apply_game_rest_pose(body, rig)
    scale_to_game(body, rig)
    body.name, rig.name = "Body", "CF_Rig"
    body.data.name, rig.data.name = "Body", "CF_Rig"
    set_active(body)
    bpy.ops.object.shade_smooth()
    zs = [v.co.z for v in body.data.vertices]
    log(f"altura do corpo: {max(zs) - min(zs):.3f} (unidades do jogo, antes do root.scale 1,22)")
    return body, rig
