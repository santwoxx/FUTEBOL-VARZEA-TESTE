"""Utilidades compartilhadas pelos scripts de arte (rodam DENTRO do Blender).

Uso típico (linha de comando, sem abrir a interface):
    blender -b --factory-startup -P art/blender/build_athlete.py

Tudo aqui é determinístico: rodar de novo gera os mesmos arquivos. Nada é
modelado à mão — o que está no .glb sai destes scripts.
"""
import importlib
import math
import os
import sys

import bpy

ART = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))      # .../art
ROOT = os.path.dirname(ART)                                              # raiz do projeto
BUILD = os.path.join(ART, "build")                                       # intermediários (.blend, mapas crus)
PREVIEW_ASSETS = os.path.join(ROOT, "frontend", "assets", "visual")     # o que o navegador carrega (jogo e prévia)
os.makedirs(BUILD, exist_ok=True)
os.makedirs(PREVIEW_ASSETS, exist_ok=True)


def log(*a):
    print("[cf]", *a, flush=True)


# ─────────────────────────────── MPFB ───────────────────────────────
def enable_mpfb():
    """Liga a extensão MPFB (instalada em portable/extensions/user_default/mpfb)."""
    import addon_utils
    mod = "bl_ext.user_default.mpfb"
    addon_utils.enable(mod, default_set=True, persistent=True)
    if mod not in bpy.context.preferences.addons:
        raise RuntimeError("MPFB não carregou — confira portable/extensions/user_default/mpfb")


def mpfb(absolute_package_str, key):
    """O mesmo truque dos exemplos do MPFB: a extensão mora num pacote de nome variável."""
    for amod in list(sys.modules):
        if amod.endswith(absolute_package_str):
            m = importlib.import_module(amod)
            return getattr(m, key)
    raise ValueError(f"módulo {absolute_package_str} não encontrado")


# ─────────────────────────────── CENA ───────────────────────────────
def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def set_active(obj):
    bpy.ops.object.mode_set(mode="OBJECT") if bpy.context.object and bpy.context.object.mode != "OBJECT" else None
    for o in bpy.context.selected_objects:
        o.select_set(False)
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj


def apply_all_modifiers(obj, keep=()):
    set_active(obj)
    for m in list(obj.modifiers):
        if m.type in keep:
            continue
        bpy.ops.object.modifier_apply(modifier=m.name)


def new_image(name, size, alpha=False, float_buffer=False, color=(0, 0, 0, 1)):
    if name in bpy.data.images:
        bpy.data.images.remove(bpy.data.images[name])
    img = bpy.data.images.new(name, size, size, alpha=alpha, float_buffer=float_buffer)
    img.generated_color = color
    return img


def save_image(img, path, fmt="PNG", depth="8", color_mode="RGB"):
    s = bpy.context.scene
    s.render.image_settings.file_format = fmt
    s.render.image_settings.color_depth = depth
    s.render.image_settings.color_mode = color_mode
    img.save_render(path, scene=s)
    log("salvo", os.path.relpath(path, ROOT))


def use_cycles(samples=8, device="CPU"):
    s = bpy.context.scene
    s.render.engine = "CYCLES"
    s.cycles.device = device
    s.cycles.samples = samples
    s.cycles.use_denoising = False
    return s


def deg(a):
    return math.radians(a)
