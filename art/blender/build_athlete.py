"""Gera o atleta futurista do CREATIVE FOOTBALL.

    blender -b --factory-startup -P art/blender/build_athlete.py

(sem --factory-startup se o MPFB estiver instalado só na config portátil —
 ver art/README.md)

Saídas:
  frontend/assets/visual/athlete/athlete.glb      malha + esqueleto (19 ossos do jogo)
  frontend/assets/visual/athlete/*.webp           texturas (ver athlete_texture.py)
  art/build/athlete.blend                         cena para renders e ajustes
"""
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import bmesh
import bpy
import numpy as np

from cf_common import BUILD, PREVIEW_ASSETS, log, reset_scene, set_active, use_cycles
from athlete_body import build_body
from athlete_gear import build_gear, weights_of
import athlete_texture as tex

OUT = os.path.join(PREVIEW_ASSETS, "athlete")
MASTER = os.path.join(BUILD, "athlete_tex")
os.makedirs(OUT, exist_ok=True)
os.makedirs(MASTER, exist_ok=True)

RES = int(os.environ.get("CF_TEX_RES", "2048"))
AO_RES = RES // 2


def drop_hidden_body(body, rig, gear):
    """Some com a pele que o capacete e a chuteira cobrem por inteiro: são
    ~3 mil vértices que a GPU deformaria a cada quadro sem ninguém ver."""
    w_head = weights_of(body, ["Head"])
    w_feet = weights_of(body, ["LeftFoot", "RightFoot"])
    pescoco = (rig.matrix_world @ rig.data.bones["Neck"].head_local).z
    bm = bmesh.new()
    bm.from_mesh(body.data)
    bm.verts.ensure_lookup_table()
    esconder = set()
    for v in bm.verts:
        i = v.index
        if w_head[i] > 0.97 and v.co.z > pescoco + 0.10:
            esconder.add(i)
        if w_feet[i] > 0.97 and v.co.z < 0.10:
            esconder.add(i)
    faces = [f for f in bm.faces if all(v.index in esconder for v in f.verts)]
    bmesh.ops.delete(bm, geom=faces, context="FACES_ONLY")
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context="VERTS")
    bm.to_mesh(body.data)
    bm.free()
    log("pele escondida removida:", len(faces), "faces; corpo com", len(body.data.vertices), "vértices")


def join_gear(gear, rig):
    for g in gear:
        set_active(g)
        while g.data.uv_layers:
            g.data.uv_layers.remove(g.data.uv_layers[0])
        g.data.uv_layers.new(name="UVMap")
    bpy.ops.object.select_all(action="DESELECT")
    for g in gear:
        g.select_set(True)
    bpy.context.view_layer.objects.active = gear[0]
    bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active
    ob.name = ob.data.name = "Gear"
    # UV: projeção por ângulo + empacotamento (texel uniforme no equipamento todo)
    set_active(ob)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=math.radians(60), island_margin=0.004, area_weight=0.0,
                             correct_aspect=True, scale_to_bounds=False)
    bpy.ops.uv.pack_islands(rotate=True, margin=0.004)
    bpy.ops.object.mode_set(mode="OBJECT")
    ob.parent = rig
    mod = ob.modifiers.new("Armature", "ARMATURE")
    mod.object = rig
    log("equipamento unido:", len(ob.data.vertices), "vértices")
    return ob


def joints(rig, body, gear):
    J = {}
    for b in rig.data.bones:
        h = rig.matrix_world @ b.head_local
        nome = b.name.replace("Left", "").replace("Right", "")
        if b.name.startswith("Left"):
            continue                              # z é o mesmo dos dois lados
        J[nome] = np.array([h.x, h.y, h.z], np.float32)
    J["shin_x"] = abs(float(J["LowerLeg"][0]))
    ys = [v.co.y for v in gear.data.vertices if v.co.z < 0.08]
    J["toe_y"], J["heel_y"] = min(ys), max(ys)
    return J


def final_material(ob, name):
    """Material glTF: albedo + ORM + normal (as máscaras de time vão à parte)."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(bsdf.outputs[0], out.inputs["Surface"])

    def img(kind, non_color=True):
        n = nt.nodes.new("ShaderNodeTexImage")
        n.image = bpy.data.images.load(os.path.join(MASTER, f"{name}_{kind}.png"), check_existing=True)
        if non_color:
            n.image.colorspace_settings.name = "Non-Color"
        return n
    alb = img("albedo", non_color=False)
    nt.links.new(alb.outputs["Color"], bsdf.inputs["Base Color"])
    orm = img("orm")
    sep = nt.nodes.new("ShaderNodeSeparateColor")
    nt.links.new(orm.outputs["Color"], sep.inputs["Color"])
    nt.links.new(sep.outputs["Green"], bsdf.inputs["Roughness"])
    nt.links.new(sep.outputs["Blue"], bsdf.inputs["Metallic"])
    nrm = img("normal")
    nm = nt.nodes.new("ShaderNodeNormalMap")
    nt.links.new(nrm.outputs["Color"], nm.inputs["Color"])
    nt.links.new(nm.outputs["Normal"], bsdf.inputs["Normal"])
    ob.data.materials.clear()
    ob.data.materials.append(mat)
    return mat


def strip_bake_attrs(ob):
    for a in [a.name for a in ob.data.attributes if a.name in ("gid", "edge", "_one") or a.name.startswith("c_")]:
        ob.data.attributes.remove(ob.data.attributes[a])
    for g in [g for g in ob.vertex_groups if g.name not in bpy.data.objects["CF_Rig"].data.bones]:
        ob.vertex_groups.remove(g)


def export_glb(body, gear, rig):
    bpy.ops.object.select_all(action="DESELECT")
    for o in (body, gear, rig):
        o.select_set(True)
    bpy.context.view_layer.objects.active = rig
    path = os.path.join(OUT, "athlete.glb")
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True,
        export_skins=True, export_animations=False, export_morph=False,
        export_materials="PLACEHOLDER", export_tangents=True, export_yup=True,
        export_def_bones=True, export_apply=False,
    )
    log("GLB:", path, f"{os.path.getsize(path) / 1e6:.2f} MB")


def main():
    reset_scene()
    use_cycles(samples=1)
    if bpy.context.scene.world is None:
        bpy.context.scene.world = bpy.data.worlds.new("World")
    bpy.context.scene.world.light_settings.distance = 0.12   # alcance do AO
    body, rig = build_body()
    gear_parts = build_gear(body, rig)
    drop_hidden_body(body, rig, gear_parts)
    gear = join_gear(gear_parts, rig)
    J = joints(rig, body, gear)

    tex.WEB_DIR = OUT
    tex.texture_object(body, "body", RES, AO_RES, J, MASTER, "body")
    tex.texture_object(gear, "gear", RES, AO_RES, J, MASTER, "gear")
    final_material(body, "body")
    final_material(gear, "gear")
    for o in (body, gear):
        strip_bake_attrs(o)
    export_glb(body, gear, rig)
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(BUILD, "athlete.blend"))
    log("pronto")


if __name__ == "__main__":
    main()
