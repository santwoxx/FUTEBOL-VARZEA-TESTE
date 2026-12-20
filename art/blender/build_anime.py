"""Gera os personagens anime-ciborgue do CREATIVE FOOTBALL (o elenco do jogo:
KAITO, YUNA, RYO e MIKA — ver frontend/visual/elenco.js).

    blender -b -P art/blender/build_anime.py                 # todos
    $env:CF_CHAR = "kaito"; blender -b -P art/blender/build_anime.py   # um só

(sem --factory-startup: o corpo base vem do MPFB, ver art/README.md)

Saídas, em frontend/assets/visual/anime/:
  <id>.glb         malha única + os 19 ossos do jogo + atributo _cfd por vértice
  <id>_face.png    rosto (metade esquerda: cor; direita: o que brilha)
  chars.json       nome, cores e textos de cada personagem (lido pelo navegador)
"""
import json
import math
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import bpy

from anime_body import build_outfit, drop_feet, make_body, medir_pes, remove_head
from anime_common import ATTR, MAT, set_uniform
from anime_face import paint_face
from anime_head import (STYLES, HeadFrame, build_ear_modules, build_face_plate, build_hair, build_hair_cap,
                        build_head, head_params)
from athlete_gear import body_bvh, head_landmarks
from cf_common import BUILD, PREVIEW_ASSETS, log, reset_scene, set_active

OUT = os.path.join(PREVIEW_ASSETS, "anime")
HEAD_LIFT = 0.035
os.makedirs(OUT, exist_ok=True)

EYE_M = dict(x=0.143, w=0.083, up=0.68, lo=0.52, tilt=0.05, lash=(0.06, 0.05, 0.08), lash_in=0.06, lash_out=0.13,
             wing=-0.30, wing_len=0.16)
EYE_F = dict(x=0.146, w=0.089, up=0.76, lo=0.58, tilt=0.07, lash=(0.07, 0.04, 0.08), lash_in=0.07, lash_out=0.18,
             wing=0.45, wing_len=0.26)
BROW_M = dict(x=0.145, w=0.085, z=0.112, arch=0.010, slope=0.014, t=0.017)
BROW_F = dict(x=0.145, w=0.080, z=0.128, arch=0.014, slope=0.010, t=0.010)

CHARS = {
    "kaito": dict(
        name="KAITO", title="O Relâmpago", role="Atacante",
        bio="Franja varrida, braço esquerdo de liga leve com núcleo de energia. Acelera como um raio.",
        kind="m", style="swept", head_scale=1.05, sleeve=0.15, collar="crew",
        mech=dict(arms=[1], pads=[1]), ear=dict(r=0.100, depth=0.070, fin=(0.10, 0.16)),
        colors=dict(skin="#f2c9a6", hair="#161c2b", hair2="#3f7bff", metal="#dfe5ef", gunmetal="#2b313d",
                    core="#0a0c12", accent="#2ad4ff"),
        face=dict(eye=dict(EYE_M, iris_light=(1.0, 0.80, 0.32), iris_dark=(0.52, 0.22, 0.03)),
                  brow=BROW_M, brow_col=(0.09, 0.10, 0.16),
                  mouth=dict(w=0.040, z=-0.245, smile=0.005, t=0.0085, col=(0.42, 0.20, 0.20)),
                  marks=[dict(kind="cheek_lines", side=1, col=(0.25, 0.90, 1.0))])),
    "yuna": dict(
        name="YUNA", title="A Lâmina", role="Meia",
        bio="Rabo de cavalo prateado e pernas biônicas de cerâmica. Drible que corta como lâmina.",
        kind="f", style="hime_pony", head_scale=1.04, sleeve=0.13, collar="v",
        mech=dict(legs=True), ear=dict(r=0.105, depth=0.08, fin=(0.17, 0.12), fin_mat="METAL"),
        colors=dict(skin="#f8dccb", hair="#cfc8ef", hair2="#ff5bd6", metal="#f3f1f7", gunmetal="#3a2f45",
                    core="#120c16", accent="#ff4fd1"),
        face=dict(eye=dict(EYE_F, iris_light=(1.0, 0.55, 0.88), iris_dark=(0.40, 0.08, 0.38)),
                  brow=BROW_F, brow_col=(0.55, 0.50, 0.66), blush=0.22,
                  mouth=dict(w=0.032, z=-0.248, smile=0.007, t=0.0075, col=(0.62, 0.26, 0.30)),
                  marks=[dict(kind="forehead_dot", col=(1.0, 0.35, 0.85))])),
    "ryo": dict(
        name="RYO", title="O Forjado", role="Zagueiro",
        bio="Meia máscara de titânio e olho óptico vermelho. Braço direito hidráulico: ninguém passa.",
        kind="m", style="center", head_scale=1.05, sleeve=0.16, collar="crew",
        mech=dict(arms=[-1], pads=[-1]), face_plate=-1, ear=dict(r=0.11, depth=0.08, fin=(0.20, 0.06), fin_mat="GUNMETAL"),
        colors=dict(skin="#c98f66", hair="#a5122a", hair2="#ff5a3a", metal="#c7ccd6", gunmetal="#24262d",
                    core="#0b0b0e", accent="#ff3b2f"),
        face=dict(eye=dict(EYE_M, tilt=0.02, up=0.58, iris_light=(1.0, 0.82, 0.38), iris_dark=(0.50, 0.25, 0.05),
                           robot=-1, robot_col=(1.0, 0.18, 0.12)),
                  brow=dict(BROW_M, slope=0.022, t=0.019), brow_col=(0.30, 0.04, 0.07),
                  mouth=dict(w=0.040, z=-0.248, smile=-0.003, t=0.009, col=(0.38, 0.17, 0.16)))),
    "mika": dict(
        name="MIKA", title="A Androide", role="Goleira",
        bio="Androide de porcelana com olhos de varredura. Antebraços mecânicos que leem a bola antes do chute.",
        kind="f", style="bob", head_scale=1.04, sleeve=0.12, collar="crew",
        mech=dict(arms=[-1, 1]), ear=dict(r=0.095, depth=0.07, fin=(0.30, 0.20), fin_mat="METAL"),
        colors=dict(skin="#f6ebe6", hair="#edf2ff", hair2="#7ae6ff", metal="#f4f6fa", gunmetal="#2f3644",
                    core="#0c1016", accent="#47f0ff"),
        face=dict(eye=dict(EYE_F, tilt=0.03, wing=0.25, iris_light=(0.62, 1.0, 1.0), iris_dark=(0.0, 0.42, 0.62),
                           iris_glow=0.40),
                  brow=dict(BROW_F, t=0.008), brow_col=(0.62, 0.68, 0.80),
                  mouth=dict(w=0.030, z=-0.25, smile=0.002, t=0.007, col=(0.66, 0.40, 0.44)),
                  marks=[dict(kind="seams", col=(0.35, 0.95, 1.0))])),
}


def finish(ob, smooth=True, angle=None):
    set_active(ob)
    if angle is None:
        bpy.ops.object.shade_smooth()
    else:
        bpy.ops.object.shade_smooth_by_angle(angle=math.radians(angle))
    me = ob.data
    for a in [a.name for a in me.attributes if a.name in ("gid", "edge", "_one") or a.name.startswith("c_")]:
        me.attributes.remove(me.attributes[a])
    if ATTR not in me.attributes:
        set_uniform(ob, "SKIN")
    if ob.name != "AHead":
        while me.uv_layers:
            me.uv_layers.remove(me.uv_layers[0])


def build_char(cid, C):
    reset_scene()
    rng = random.Random(hash(cid) & 0xFFFF)
    body, rig = make_body(C["kind"])
    L = head_landmarks(body, rig)
    remove_head(body)
    pes = medir_pes(body)          # antes de drop_feet: a chuteira sai do tamanho do pé
    drop_feet(body)
    head_bone = rig.matrix_world @ rig.data.bones["Head"].head_local
    H = (L["topo"] - L["queixo"]) * C["head_scale"]
    # A cabeça sobe 3,5 cm: no lugar do queixo da cabeça realista o anime ficava
    # com o queixo na junta do pescoço (pescoço quase sumido, anel na mandíbula)
    frame = HeadFrame(L["queixo"] - 0.004 + HEAD_LIFT, head_bone.y - 0.012, H)
    P = head_params(C["kind"])
    head, head_local, sdf = build_head(frame, P)
    bvh = body_bvh(body)
    cap, cap_sdf = build_hair_cap(frame, P, sdf)
    hair = build_hair(frame, P, sdf, cap_sdf, STYLES[C["style"]](rng, C), bvh, seed=len(cid))
    ears = build_ear_modules(frame, P, sdf, C["ear"])
    extra = [cap, hair, ears]
    if C.get("face_plate"):
        extra.append(build_face_plate(frame, P, head_local, side=C["face_plate"]))
    head_local.free()
    R, parts = build_outfit(body, rig, C, pes=pes, head=head)

    paint_face(os.path.join(OUT, f"{cid}_face.png"), C["face"])

    organic = {body.name, head.name, cap.name, hair.name, "Jersey", "Shorts", "LeftBoot", "RightBoot"}
    for ob in [body, head] + extra + parts:
        finish(ob, angle=None if ob.name in organic or ob.name.endswith("Boot") else 38)

    bpy.ops.object.select_all(action="DESELECT")
    for ob in [head] + extra + parts:
        ob.select_set(True)
    body.select_set(True)
    bpy.context.view_layer.objects.active = body
    bpy.ops.object.join()
    char = bpy.context.view_layer.objects.active
    char.name = char.data.name = "Char"
    for g in [g for g in char.vertex_groups if g.name not in rig.data.bones]:
        char.vertex_groups.remove(g)
    if not any(m.type == "ARMATURE" for m in char.modifiers):
        m = char.modifiers.new("Armature", "ARMATURE")
        m.object = rig
    char.parent = rig
    log(cid, "malha final:", len(char.data.vertices), "vértices,", len(char.data.polygons), "faces")

    bpy.ops.object.select_all(action="DESELECT")
    char.select_set(True)
    rig.select_set(True)
    bpy.context.view_layer.objects.active = rig
    path = os.path.join(OUT, f"{cid}.glb")
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True,
        export_skins=True, export_animations=False, export_morph=False,
        export_materials="NONE", export_attributes=True, export_vertex_color="NONE",
        export_yup=True, export_def_bones=True, export_apply=False, export_texcoords=True, export_normals=True,
    )
    log("GLB:", path, f"{os.path.getsize(path) / 1e6:.2f} MB")
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(BUILD, f"anime_{cid}.blend"))
    return dict(id=cid, name=C["name"], title=C["title"], role=C["role"], bio=C["bio"], kind=C["kind"],
                colors=C["colors"], verts=len(char.data.vertices))


def main():
    so = os.environ.get("CF_CHAR")
    man_path = os.path.join(OUT, "chars.json")
    man = {}
    if os.path.exists(man_path):
        with open(man_path, encoding="utf-8") as fh:
            man = {c["id"]: c for c in json.load(fh).get("chars", [])}
    for cid, C in CHARS.items():
        if so and cid not in so.split(","):
            continue
        man[cid] = build_char(cid, C)
    ordem = [c for c in CHARS if c in man]
    with open(man_path, "w", encoding="utf-8") as fh:
        json.dump({"mat": MAT, "chars": [man[c] for c in ordem]}, fh, ensure_ascii=False, indent=1)
    log("pronto:", ", ".join(ordem))


if __name__ == "__main__":
    main()
