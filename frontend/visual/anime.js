// Personagens anime-ciborgue: carrega o GLB do Blender (art/blender/build_anime.py)
// e desenha com sombreamento de anime (cel shading) + contorno.
//
// O personagem é UMA malha com esqueleto. Cada vértice traz o atributo _cfd
// (material, parâmetro, brilho, contorno) e o shader troca o material por uma
// cor da paleta: time, pele, cabelo e metal são uniforms. Um desenho serve para
// qualquer time e qualquer personalização.
//
// A interface devolvida é a MESMA do createAthlete / createHumanoidCria do jogo
// (root, hips, torsoGroup, arms[], legs[] ...): as animações do jogo e do
// visual/moves.js funcionam sem conversão.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
import { TEAMS, col3, fresnelAdditive } from "./common.js";
import { BONE_ORDER, rebindSkeleton } from "./athlete.js";

const BASE = new URL("../assets/visual/anime/", import.meta.url).href;

export const MAT = { SKIN: 0, FACE: 1, JERSEY: 2, TRIM: 3, SHORTS: 4, SOCKS: 5, BOOT: 6, SOLE: 7, METAL: 8,
  GUNMETAL: 9, CORE: 10, GLOW: 11, HAIR: 12, VISOR: 13, ACCENT: 14, INNER: 15 };

export async function loadRoster() {
  const r = await fetch(BASE + "chars.json", { cache: "no-cache" });
  return (await r.json()).chars;
}

export async function loadAnimeAsset(id, manager) {
  const [gltf, face] = await Promise.all([
    new GLTFLoader(manager).loadAsync(`${BASE}${id}.glb`),
    new THREE.TextureLoader(manager).loadAsync(`${BASE}${id}_face.png`),
  ]);
  face.flipY = false;                       // UV do glTF: v = 0 é o topo da imagem
  face.colorSpace = THREE.SRGBColorSpace;
  face.anisotropy = 4;
  face.needsUpdate = true;
  gltf.scene.traverse((o) => {
    if (o.isSkinnedMesh) {
      const g = o.geometry;
      const a = g.getAttribute("_cfd");
      if (a) { g.setAttribute("cfData", a); g.deleteAttribute("_cfd"); }
    }
  });
  return { id, gltf, face };
}

const VERT = /* glsl */`
#include <common>
#include <skinning_pars_vertex>
#include <fog_pars_vertex>
attribute vec4 cfData;
uniform float uOutlineW;
varying vec3 vWN;
varying vec3 vWP;
varying vec2 vUv;
flat varying float vId;
varying vec3 vP;
void main(){
  vUv = uv;
  vId = cfData.r;
  vP = cfData.gba;
  #include <beginnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <begin_vertex>
  #include <skinning_vertex>
  vec4 wp = modelMatrix * vec4(transformed, 1.0);
  vec3 wn = normalize(mat3(modelMatrix) * objectNormal);
  if (uOutlineW > 0.0) {
    // largura constante na tela (uOutlineW já vem em "metros por metro de distância")
    float dist = length(cameraPosition - wp.xyz);
    wp.xyz += wn * clamp(uOutlineW * dist, 0.0012, 0.02) * cfData.a;
  }
  vWP = wp.xyz;
  vWN = wn;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const FRAG = /* glsl */`
#include <common>
#include <fog_pars_fragment>
uniform vec3 uPal[16];
uniform sampler2D uFace;
uniform vec3 uKeyDir, uKeyCol, uAmbTop, uAmbBot, uRimCol, uEnergy, uAccent, uHair2;
uniform float uTime, uGlow, uFlash, uPower, uOutlineW;
varying vec3 vWN;
varying vec3 vWP;
varying vec2 vUv;
flat varying float vId;
varying vec3 vP;
uniform float uToneComp, uExposure;

// ── Cor de desenho através do AgX ──
// O AgX (tone mapping do jogo) é ótimo para a arena realista, mas lava a cor
// chapada do anime: a pele #f2c9a6 sai #c6b4a5 (acinzentada) e o azul do time
// vira azul-bebê. Aqui o shader calcula a cor que quer VER na tela e devolve a
// entrada que o AgX do three.js (r179) transforma exatamente nela: a inversa
// passo a passo (matrizes invertidas, Newton no polinômio de contraste). Um teto
// de luminância mantém tudo abaixo do limiar do bloom (camisa branca não brilha).
const mat3 CF_INV_R2S = mat3(vec3(0.6274094, 0.0691248, 0.0164234), vec3(0.3292603, 0.9195486, 0.0880478), vec3(0.0432719, 0.0113208, 0.8956167));
const mat3 CF_INV_OUTSET = mat3(vec3(0.8997970, 0.1114210, 0.1114210), vec3(0.0871996, 0.8755756, 0.0871996), vec3(0.0130034, 0.0130034, 0.8013794));
const mat3 CF_INV_INSET = mat3(vec3(1.1974411, -0.1964746, -0.1465574), vec3(-0.1442615, 1.3540951, -0.1082841), vec3(-0.0531796, -0.1576205, 1.2548415));
const mat3 CF_INV_S2R = mat3(vec3(1.6605123, -0.1245635, -0.0181675), vec3(-0.5877047, 1.1329491, -0.1005596), vec3(-0.0728664, -0.0082724, 1.1187170));
vec3 cfContrast(vec3 x) {
  vec3 x2 = x * x; vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 cfContrastD(vec3 x) {
  vec3 x2 = x * x; vec3 x4 = x2 * x2;
  return 93.0 * x4 * x - 200.7 * x4 + 127.84 * x2 * x - 20.604 * x2 + 0.8596 * x + 0.1191;
}
vec3 toneTarget(vec3 d) {
  if (uToneComp < 0.5) return d;
  float l = dot(d, vec3(0.2126, 0.7152, 0.0722));
  if (l > 0.64) d *= 0.64 / l;
  vec3 v = pow(max(CF_INV_R2S * max(d, vec3(0.0)), vec3(1e-6)), vec3(1.0 / 2.2));
  v = clamp(CF_INV_OUTSET * v, 0.001, 0.999);
  vec3 x = 0.15 + 0.7 * v;
  for (int i = 0; i < 6; i++) x -= (cfContrast(x) - v) / max(cfContrastD(x), vec3(0.05));
  v = exp2(clamp(x, 0.0, 1.0) * 16.499999 - 12.47393);
  vec3 r = CF_INV_S2R * (CF_INV_INSET * v) / uExposure;
  // cor muito saturada (o limão do VOLT) pede entrada acima do limiar do bloom
  // (1,35) e a camisa inteira brilharia: segura em 1,25 (a cor na tela quase não muda)
  float lr = dot(r, vec3(0.2126, 0.7152, 0.0722));
  return lr > 1.25 ? r * (1.25 / lr) : r;
}

// Recortes por campo (barra, painel, filete): a borda é suavizada pelo tamanho
// do pixel, então sai reta e sem serrilhado em qualquer distância.
float above(float x, float a) {
  float w = fwidth(x) * 0.75 + 1e-5;
  return smoothstep(a - w, a + w, x);
}
float inside(float x, float a, float b) { return above(x, a) * (1.0 - above(x, b)); }

void main(){
  int id = int(vId + 0.5);
  vec3 base = uPal[id];
  float skin = id <= 1 ? 1.0 : 0.0;
  float line = 0.0;                              // filete de energia
  vec3 lineCol = uEnergy;
  float metalK = id == 8 ? 1.0 : 0.0;            // 1 = metal claro (brilho mais duro)

  if (id == 0) {                                 // pele; G = campo do meião
    float sock = above(vP.x, 0.5);
    base = mix(base, uPal[5], sock);
    base = mix(base, uPal[3], inside(vP.x, 0.5, 0.70));
    skin = 1.0 - sock;
  } else if (id == 2 || id == 4) {               // camisa / calção: G = barra, B = painel
    float e = vP.x * 0.05;
    float hem = 1.0 - above(e, 0.015);
    base = mix(base, uPal[3], max(above(vP.y, 0.5), hem));
    line = max(inside(e, 0.015, 0.020), (1.0 - hem) * (1.0 - above(abs(vP.y - 0.5), 0.12)));
  } else if (id == 6) {                          // chuteira: G = altura (sola + filete)
    float h = vP.x * 0.05;
    base = mix(base, uPal[7], 1.0 - above(h, 0.013));
    line = inside(h, 0.013, 0.019);
  } else if (id == 8 || id == 9) {               // placas: filete perto da borda
    line = inside(vP.x * 0.05, 0.005, 0.009);
    lineCol = vP.y > 0.5 ? uAccent : uEnergy;
  } else if (id == 10) {                         // miolo do braço mecânico; G = mão de metal
    metalK = above(vP.x, 0.5);
    base = mix(base, uPal[8], metalK);
  } else if (id == 12) {
    base = mix(base, uHair2, smoothstep(0.45, 1.0, vP.x) * 0.85);
  }

  if (uOutlineW > 0.0) {                         // passada do contorno
    if (vP.z < 0.5) discard;
    vec3 lc = mix(vec3(0.025, 0.02, 0.04), base, 0.20);
    if (skin > 0.5) lc = vec3(0.24, 0.11, 0.10);
    if (id == 11) lc = uAccent * 0.4;
    gl_FragColor = vec4(toneTarget(lc), 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
    return;
  }

  vec3 N = normalize(vWN);
  vec3 V = normalize(cameraPosition - vWP);
  if (dot(N, V) < -0.25) N = -N;                 // lado de dentro de manga, calção
  vec3 L = normalize(uKeyDir);
  vec3 emit = vec3(0.0);
  float pulse = 0.82 + 0.18 * sin(uTime * 3.2 + vWP.y * 7.0);

  if (id == 1) {                                 // rosto: traços pintados por cima da pele; G = máscara da frente
    vec4 fc = texture2D(uFace, vec2(vUv.x * 0.5, vUv.y));
    float m = fc.a * vP.x;
    base = mix(base, fc.rgb, m);
    float fg = texture2D(uFace, vec2(0.5 + vUv.x * 0.5, vUv.y)).r * vP.x;
    emit += fc.rgb * fg * 3.2;
  }
  // pele: sombra quente e curta; o resto: sombra fria
  float band = mix(0.50, id == 1 ? 0.27 : 0.36, skin);          // rosto: sombra só na beirada
  vec3 tint = mix(vec3(0.56, 0.58, 0.80), vec3(0.95, 0.70, 0.68), skin);
  if (id == 12) tint = vec3(0.50, 0.52, 0.84);
  if (id == 11) {                                // energia: G 1 = cor do personagem, 0 = do time
    vec3 gc = vP.x > 0.5 ? uAccent : uEnergy;
    emit += gc * (2.4 * pulse + uFlash * 2.0 + uPower * 2.5) * uGlow;
    base = gc * 0.5;
  }

  float ndl = dot(N, L) * 0.5 + 0.5;
  float lit = smoothstep(band - 0.03, band + 0.03, ndl);
  vec3 amb = mix(uAmbBot, uAmbTop, N.y * 0.5 + 0.5);
  // cor de TELA: no claro, a cor do desenho; na sombra, o tom da sombra
  vec3 col = base * (mix(tint * 0.78, vec3(1.0), lit) * uKeyCol + amb * 0.14);

  if (id == 8 || id == 9 || id == 10 || id == 6 || id == 7) {      // metal / chuteira: brilho duro e faixas de reflexo
    vec3 H = normalize(L + V);
    float s = pow(max(dot(N, H), 0.0), mix(26.0, 56.0, metalK));
    col += uKeyCol * step(0.5, s) * mix(0.35, 0.75, metalK);
    vec3 R = reflect(-V, N);
    float stripe = smoothstep(0.02, 0.07, R.y) * smoothstep(0.34, 0.26, R.y);
    col += (base * 0.5 + vec3(0.04, 0.05, 0.07)) * stripe * mix(0.4, 0.7, metalK);
  }
  if (id == 12) {                                // "anel de anjo": reflexo da luz de cima, faixa fina na curva do cabelo
    vec3 Rr = reflect(-V, N);
    float ring = inside(Rr.y, 0.74, 0.86) * smoothstep(0.2, 0.6, dot(N, V))
               * smoothstep(0.06, 0.16, vP.x) * (1.0 - smoothstep(0.55, 0.85, vP.x));   // nem no redemoinho, nem nas pontas
    col += mix(uHair2, vec3(1.0), 0.35) * ring * (0.10 + 0.22 * lit);
  }
  if (id == 2 || id == 4) {                      // tecido técnico: trama fina
    float weave = 0.5 + 0.5 * sin(vWP.y * 420.0) * sin((vWP.x + vWP.z) * 420.0);
    col *= 0.97 + 0.05 * weave;
  }
  if (line > 0.0) {                              // filete de energia (barra, costura, placa)
    col = mix(col, lineCol * 0.55, line);
    // mesma força de brilho em qualquer time: o limão do VOLT é bem mais luminoso que o azul do NEON
    float eq = min(1.0, 0.65 / max(dot(lineCol, vec3(0.2126, 0.7152, 0.0722)), 0.05));
    emit += lineCol * line * eq * (2.2 * pulse + uFlash * 2.0 + uPower * 2.0) * uGlow;
  }

  float fr = 1.0 - max(dot(N, V), 0.0);
  float rim = smoothstep(0.66, 0.72, fr);
  col += uRimCol * rim * (0.10 + 0.26 * lit);
  col = toneTarget(col);                         // a cor do desenho chega igual na tela
  col += emit + uEnergy * uFlash * 0.35;         // energia por cima, em HDR (essa brilha no bloom)
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

// Uniforms de luz compartilhados por todos os personagens da cena.
export const ANIME_LIGHT = {
  uKeyDir: { value: new THREE.Vector3(-0.45, 0.8, 0.55).normalize() },
  uKeyCol: { value: new THREE.Color(1.0, 0.97, 0.94) },
  uAmbTop: { value: new THREE.Color(0.34, 0.38, 0.52) },
  uAmbBot: { value: new THREE.Color(0.12, 0.10, 0.16) },
  uRimCol: { value: new THREE.Color(0.55, 0.75, 1.0) },
  uTime: { value: 0 },
  uOutlineW: { value: 0 },          // da passada de cor: sempre 0
  // 1 = a cena passa pelo AgX (composer com OutputPass): o shader pré-compensa a cor.
  // Com outro tone mapping, ou sem pós-processamento, use 0.
  uToneComp: { value: 1 },
  uExposure: { value: 1 },
};
const OUTLINE = { uOutlineW: { value: 0.0016 } };

// Contorno de ~px pixels em qualquer distância: chamar quando a câmera ou a tela mudam.
export function setOutlinePixels(camera, heightPx, px = 1.6) {
  OUTLINE.uOutlineW.value = px * 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) / Math.max(1, heightPx);
}

function makeMaterials(U) {
  const color = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog]),
    vertexShader: VERT, fragmentShader: FRAG, fog: true,
  });
  Object.assign(color.uniforms, ANIME_LIGHT, U);
  const line = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog]),
    vertexShader: VERT, fragmentShader: FRAG, fog: true, side: THREE.BackSide,
  });
  Object.assign(line.uniforms, ANIME_LIGHT, U, OUTLINE);
  return { color, line };
}

const C = (hex) => new THREE.Color(hex);

export function createAnime(asset, entry, teamKey, { number = 10, foot = 1 } = {}) {
  const scene = SkeletonUtils.clone(asset.gltf.scene);
  const r = rebindSkeleton(scene, ["Char"]);
  const B = r.bones;
  const mesh = r.meshes[0];
  const root = new THREE.Group();
  root.rotation.order = "YXZ";
  root.scale.setScalar(1.22);                  // mesma escala do jogo
  root.add(scene);

  const pal = Array.from({ length: 16 }, () => new THREE.Color());
  const U = {
    uPal: { value: pal }, uFace: { value: asset.face },
    uEnergy: { value: new THREE.Color() }, uAccent: { value: new THREE.Color() }, uHair2: { value: new THREE.Color() },
    uGlow: { value: 1 }, uFlash: { value: 0 }, uPower: { value: 0 },
  };
  const { color, line } = makeMaterials(U);
  mesh.material = color;
  mesh.castShadow = true;
  mesh.frustumCulled = false;
  const outline = new THREE.SkinnedMesh(mesh.geometry, line);
  outline.bind(r.skeleton, mesh.bindMatrix);
  outline.frustumCulled = false;
  mesh.parent.add(outline);

  const arm = (s, side) => ({ shoulder: B[s + "UpperArm"], elbow: B[s + "LowerArm"], handGroup: B[s + "Hand"], side });
  const leg = (s, side) => ({ hipJoint: B[s + "UpperLeg"], kneeJoint: B[s + "LowerLeg"], footGroup: B[s + "Foot"], side });
  const c = {
    root, hips: B.Hips, spine: B.Spine, chest: B.Chest, neck: B.Neck, head: B.Head,
    torsoGroup: B.Chest, headGroup: B.Head,
    leftShoulder: B.LeftShoulder, leftUpperArm: B.LeftUpperArm, leftLowerArm: B.LeftLowerArm, leftHand: B.LeftHand,
    rightShoulder: B.RightShoulder, rightUpperArm: B.RightUpperArm, rightLowerArm: B.RightLowerArm, rightHand: B.RightHand,
    leftUpperLeg: B.LeftUpperLeg, leftLowerLeg: B.LeftLowerLeg, leftFoot: B.LeftFoot,
    rightUpperLeg: B.RightUpperLeg, rightLowerLeg: B.RightLowerLeg, rightFoot: B.RightFoot,
    arms: [arm("Left", -1), arm("Right", 1)],
    legs: [leg("Left", -1), leg("Right", 1)],
    foot, number, entry,
    bones: BONE_ORDER.map((n) => B[n]),
    meshes: [mesh], outline, skeleton: r.skeleton, uniforms: U,
    vel: new THREE.Vector3(), yaw: 0, yawOffset: 0, runPhase: Math.random() * 6.28, speed: 0,
    anim: { state: "idle", t: 0, dur: 1, opt: {} },
    aura: null, teamKey,
  };

  c.setColors = (cols) => {
    const k = cols || entry.colors;
    pal[MAT.SKIN].copy(C(k.skin)); pal[MAT.FACE].copy(C(k.skin));
    pal[MAT.METAL].copy(C(k.metal)); pal[MAT.GUNMETAL].copy(C(k.gunmetal)); pal[MAT.CORE].copy(C(k.core));
    pal[MAT.HAIR].copy(C(k.hair)); U.uHair2.value.copy(C(k.hair2));
    pal[MAT.ACCENT].copy(C(k.accent)); pal[MAT.VISOR].copy(C(k.accent)); U.uAccent.value.copy(C(k.accent));
    pal[MAT.SOLE].setRGB(0.025, 0.025, 0.03); pal[MAT.INNER].setRGB(0.02, 0.02, 0.025);
  };
  c.setTeam = (key) => {
    const t = TEAMS[key];
    c.teamKey = key;
    pal[MAT.JERSEY].copy(col3(t.primary)); pal[MAT.TRIM].copy(col3(t.secondary));
    pal[MAT.SHORTS].copy(col3(t.shorts)); pal[MAT.SOCKS].copy(col3(t.socks)); pal[MAT.BOOT].copy(col3(t.cleat));
    U.uEnergy.value.copy(col3(t.energy));
    if (c.aura) c.aura.forEach((a) => a.material.userData.u.uColor.value.copy(col3(t.energy)).multiplyScalar(1.6));
  };
  c.setColors();
  c.setTeam(teamKey);

  // Aura do super chute: a mesma malha, inflada e aditiva, no mesmo esqueleto.
  const auraMat = fresnelAdditive({ color: TEAMS[teamKey].energy, power: 2.6, inflate: 0.022, base: 0.015 });
  c.aura = [mesh].map((m) => {
    const a = new THREE.SkinnedMesh(m.geometry, auraMat);
    a.bind(m.skeleton, m.bindMatrix);
    a.frustumCulled = false;
    a.visible = false;
    a.renderOrder = 5;
    m.parent.add(a);
    return a;
  });
  c.setTeam(teamKey);

  c.footWorld = (i, out = new THREE.Vector3()) => c.legs[i].footGroup.localToWorld(out.set(0, -0.07, 0.13));
  c.handWorld = (i, out = new THREE.Vector3()) => c.arms[i].handGroup.localToWorld(out.set(0, -0.06, 0));
  c.chestWorld = (out = new THREE.Vector3()) => c.chest.localToWorld(out.set(0, 0.12, 0.05));
  c.headWorld = (out = new THREE.Vector3()) => c.head.localToWorld(out.set(0, 0.1, 0));
  c.forward = (out = new THREE.Vector3()) => out.set(Math.sin(c.yaw), 0, Math.cos(c.yaw));
  c.sideDir = (out = new THREE.Vector3()) => out.set(Math.cos(c.yaw), 0, -Math.sin(c.yaw));
  return c;
}
