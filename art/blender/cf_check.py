"""Renders rápidos de conferência (não são arte final)."""
import math
import os

import bpy
from mathutils import Vector

from cf_common import log


def _cam(name, loc, look_at, ortho=None, lens=50):
    cam_data = bpy.data.cameras.new(name)
    if ortho:
        cam_data.type = "ORTHO"
        cam_data.ortho_scale = ortho
    else:
        cam_data.lens = lens
    cam = bpy.data.objects.new(name, cam_data)
    bpy.context.scene.collection.objects.link(cam)
    cam.location = loc
    d = Vector(look_at) - Vector(loc)
    cam.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()
    return cam


def quick_views(out_dir, prefix, center=(0, 0, 1.0), ortho=2.4, size=(640, 720), engine="BLENDER_WORKBENCH",
                views=("front", "side", "back")):
    """Vistas ortográficas para conferir proporção e pose."""
    s = bpy.context.scene
    s.render.engine = engine
    s.render.resolution_x, s.render.resolution_y = size
    s.render.resolution_percentage = 100
    s.render.film_transparent = False
    if engine == "BLENDER_WORKBENCH":
        sh = s.display.shading
        sh.light = "STUDIO"
        sh.color_type = "MATERIAL"
        sh.show_cavity = True
        sh.show_shadows = True
    if s.world is None:
        s.world = bpy.data.worlds.new("W")
    cx, cy, cz = center
    k = ortho / 2.4                      # aproxima a câmera em perspectiva junto com o enquadramento
    pos = {
        "front": (cx, cy - 6, cz),
        "side": (cx + 6, cy, cz),
        "back": (cx, cy + 6, cz),
        "34": (cx + 2.6 * k, cy - 3.2 * k, cz + 0.45 * k),
        "34b": (cx - 2.6 * k, cy + 3.2 * k, cz + 0.45 * k),
    }
    outs = []
    for v in views:
        cam = _cam("chk_" + v, pos[v], center, ortho=None if v.startswith("34") else ortho, lens=60)
        s.camera = cam
        p = os.path.join(out_dir, f"{prefix}_{v}.png")
        s.render.filepath = p
        bpy.ops.render.render(write_still=True)
        outs.append(p)
        bpy.data.objects.remove(cam)
    log("conferência:", ", ".join(os.path.basename(o) for o in outs))
    return outs
