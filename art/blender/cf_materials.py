"""Materiais de render (Blender) que reproduzem o shader do jogo.

O navegador tinge o uniforme com as cores do time a partir das máscaras; aqui
é a mesma conta em nós, para os renders de apresentação baterem com o jogo:

    cor = albedo × mistura(branco → camisa → detalhe → calção/chuteira → meião, pelas máscaras)
    emissão = emit × cor_de_energia × intensidade
"""
import os

import bpy

TEAMS = {
    # camisa, detalhe, calção (corpo) / chuteira (equipamento), meião, energia
    "neon": dict(primary=(0.02, 0.30, 0.95), secondary=(0.95, 0.95, 1.0), shorts=(0.02, 0.03, 0.06),
                 cleat=(0.95, 0.95, 1.0), socks=(0.02, 0.30, 0.95), energy=(0.10, 0.75, 1.0)),
    "magma": dict(primary=(0.85, 0.06, 0.04), secondary=(0.02, 0.02, 0.025), shorts=(0.85, 0.06, 0.04),
                  cleat=(0.02, 0.02, 0.025), socks=(0.02, 0.02, 0.025), energy=(1.0, 0.35, 0.05)),
    "volt": dict(primary=(0.72, 0.95, 0.06), secondary=(0.02, 0.02, 0.03), shorts=(0.02, 0.02, 0.03),
                 cleat=(0.72, 0.95, 0.06), socks=(0.72, 0.95, 0.06), energy=(0.75, 1.0, 0.10)),
}


def _img(nt, path, non_color):
    n = nt.nodes.new("ShaderNodeTexImage")
    n.image = bpy.data.images.load(path, check_existing=True)
    if non_color:
        n.image.colorspace_settings.name = "Non-Color"
    return n


def team_material(name, tex_dir, part, team, glow=6.0, coat=False):
    """part: 'body' ou 'gear'. Usa os PNG mestres de art/build/athlete_tex."""
    t = TEAMS[team] if isinstance(team, str) else team
    mat = bpy.data.materials.new(f"{part}_{name}")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    L = nt.links.new
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    L(bsdf.outputs[0], out.inputs["Surface"])
    p = lambda k: os.path.join(tex_dir, f"{part}_{k}.png")

    alb = _img(nt, p("albedo"), False)
    msk = _img(nt, p("mask"), True)
    sep = nt.nodes.new("ShaderNodeSeparateColor")
    L(msk.outputs["Color"], sep.inputs["Color"])
    canais = [(sep.outputs["Red"], t["primary"]), (sep.outputs["Green"], t["secondary"]),
              (sep.outputs["Blue"], t["shorts"] if part == "body" else t["cleat"]),
              (msk.outputs["Alpha"], t["socks"])]
    cor = None
    for fac, c in canais:
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.blend_type = "MIX"
        if cor is None:
            mix.inputs["A"].default_value = (1, 1, 1, 1)
        else:
            L(cor, mix.inputs["A"])
        mix.inputs["B"].default_value = (*c, 1)
        L(fac, mix.inputs["Factor"])
        cor = mix.outputs["Result"]
    mul = nt.nodes.new("ShaderNodeMix")
    mul.data_type = "RGBA"
    mul.blend_type = "MULTIPLY"
    mul.inputs["Factor"].default_value = 1.0
    L(alb.outputs["Color"], mul.inputs["A"])
    L(cor, mul.inputs["B"])
    L(mul.outputs["Result"], bsdf.inputs["Base Color"])

    orm = _img(nt, p("orm"), True)
    so = nt.nodes.new("ShaderNodeSeparateColor")
    L(orm.outputs["Color"], so.inputs["Color"])
    L(so.outputs["Green"], bsdf.inputs["Roughness"])
    L(so.outputs["Blue"], bsdf.inputs["Metallic"])

    nrm = _img(nt, p("normal"), True)
    nm = nt.nodes.new("ShaderNodeNormalMap")
    L(nrm.outputs["Color"], nm.inputs["Color"])
    L(nm.outputs["Normal"], bsdf.inputs["Normal"])

    em = _img(nt, p("emit"), True)
    emul = nt.nodes.new("ShaderNodeMath")
    emul.operation = "MULTIPLY"
    emul.inputs[1].default_value = glow
    sep_e = nt.nodes.new("ShaderNodeSeparateColor")
    L(em.outputs["Color"], sep_e.inputs["Color"])
    L(sep_e.outputs["Red"], emul.inputs[0])
    L(emul.outputs[0], bsdf.inputs["Emission Strength"])
    bsdf.inputs["Emission Color"].default_value = (*t["energy"], 1)
    if coat:
        bsdf.inputs["Coat Weight"].default_value = 0.6
        bsdf.inputs["Coat Roughness"].default_value = 0.08
    if part == "body":
        # sheen fraco: tecido de compressão tem brilho de borda, mas o grafite
        # tem que continuar escuro
        bsdf.inputs["Sheen Weight"].default_value = 0.12
        bsdf.inputs["Sheen Roughness"].default_value = 0.35
        bsdf.inputs["Sheen Tint"].default_value = (0.55, 0.6, 0.7, 1)
    return mat


def apply_team(body, gear, tex_dir, team, glow=6.0):
    body.data.materials.clear()
    body.data.materials.append(team_material(team if isinstance(team, str) else "custom", tex_dir, "body", team, glow))
    gear.data.materials.clear()
    gear.data.materials.append(team_material(team if isinstance(team, str) else "custom", tex_dir, "gear", team, glow, coat=True))
