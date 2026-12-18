"""Estúdio de render: luz de três pontos com recorte neon, chão escuro brilhante."""
import math

import bpy
from mathutils import Vector


def engine(name="EEVEE", samples=64):
    s = bpy.context.scene
    ids = [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items]
    if name == "EEVEE":
        s.render.engine = "BLENDER_EEVEE" if "BLENDER_EEVEE" in ids else "BLENDER_EEVEE_NEXT"
        ee = s.eevee
        ee.taa_render_samples = samples
        for attr, val in (("use_raytracing", True), ("use_shadows", True), ("use_gtao", True),
                          ("use_bloom", True), ("use_ssr", True)):
            if hasattr(ee, attr):
                setattr(ee, attr, val)
        if hasattr(ee, "ray_tracing_options"):
            ee.ray_tracing_options.resolution_scale = "2"
    else:
        s.render.engine = "CYCLES"
        s.cycles.device = "CPU"
        s.cycles.samples = samples
        s.cycles.use_denoising = True
    s.view_settings.view_transform = "AgX"
    try:
        s.view_settings.look = "AgX - Punchy"
    except TypeError:
        s.view_settings.look = "None"
    return s


def area(name, loc, target, energy, color, size=1.0):
    d = bpy.data.lights.new(name, "AREA")
    d.energy = energy
    d.color = color
    d.size = size
    o = bpy.data.objects.new(name, d)
    bpy.context.scene.collection.objects.link(o)
    o.location = loc
    o.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    return o


def camera(loc, target, lens=50, name="Cam"):
    cd = bpy.data.cameras.new(name)
    cd.lens = lens
    cd.dof.use_dof = False
    c = bpy.data.objects.new(name, cd)
    bpy.context.scene.collection.objects.link(c)
    c.location = loc
    c.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    bpy.context.scene.camera = c
    return c


def world(color=(0.004, 0.005, 0.010), strength=1.0):
    w = bpy.context.scene.world or bpy.data.worlds.new("World")
    bpy.context.scene.world = w
    w.use_nodes = True
    bg = w.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = (*color, 1)
    bg.inputs["Strength"].default_value = strength
    return w


def floor(size=30, color=(0.012, 0.013, 0.016), rough=0.18):
    bpy.ops.mesh.primitive_plane_add(size=size, location=(0, 0, 0))
    f = bpy.context.object
    f.name = "Floor"
    m = bpy.data.materials.new("Floor")
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = rough
    f.data.materials.append(m)
    return f


def studio_neon(center=(0, 0, 1.0)):
    world()
    floor()
    cx, cy, cz = center
    area("Key", (cx - 2.2, cy - 3.0, cz + 2.2), center, 900, (1.0, 0.95, 0.9), 2.0)
    area("RimCyan", (cx + 2.6, cy + 2.2, cz + 1.2), center, 1400, (0.2, 0.7, 1.0), 1.2)
    area("RimMagenta", (cx - 2.8, cy + 2.0, cz + 0.8), center, 1200, (1.0, 0.15, 0.6), 1.2)
    area("Fill", (cx + 3.0, cy - 2.0, cz + 0.2), center, 160, (0.6, 0.7, 1.0), 3.0)
