// Atleta: carrega o GLB feito no Blender e o deixa com a MESMA interface do
// createHumanoidCria do jogo (root, hips, torsoGroup, arms[], legs[] ...).
//
// O esqueleto exportado tem os eixos do Blender (Y ao longo do osso). O jogo
// escreve rotações absolutas supondo eixos alinhados ao root e membros
// pendurados em -Y com rotação zero. Então refazemos os ossos: mesmas
// posições de junta, eixos alinhados, e a rotação de "bind" de cada membro é
// exatamente a que leva o eixo -Y até a direção real do osso na malha
// (braço aberto ~12°, perna ~2,5°). Com isso `upperArm.rotation.z = ±0.20`
// (o idle do jogo) deixa o braço praticamente na pose de bind.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
import { TEAMS, col3, fresnelAdditive } from "./common.js";

const BASE = new URL("../assets/visual/athlete/", import.meta.url).href;

const PARENT = {
  Hips: null, Spine: "Hips", Chest: "Spine", Neck: "Chest", Head: "Neck",
  LeftShoulder: "Chest", LeftUpperArm: "LeftShoulder", LeftLowerArm: "LeftUpperArm", LeftHand: "LeftLowerArm",
  RightShoulder: "Chest", RightUpperArm: "RightShoulder", RightLowerArm: "RightUpperArm", RightHand: "RightLowerArm",
  LeftUpperLeg: "Hips", LeftLowerLeg: "LeftUpperLeg", LeftFoot: "LeftLowerLeg",
  RightUpperLeg: "Hips", RightLowerLeg: "RightUpperLeg", RightFoot: "RightLowerLeg",
};
const CHILD = {
  LeftUpperArm: "LeftLowerArm", LeftLowerArm: "LeftHand", RightUpperArm: "RightLowerArm", RightLowerArm: "RightHand",
  LeftUpperLeg: "LeftLowerLeg", LeftLowerLeg: "LeftFoot", RightUpperLeg: "RightLowerLeg", RightLowerLeg: "RightFoot",
};
export const BONE_ORDER = Object.keys(PARENT);    // pais sempre antes dos filhos

function loadBitmap(loader, url, srgb) {
  return new Promise((res, rej) => loader.load(url, (bmp) => {
    const t = new THREE.Texture(bmp);
    t.flipY = false;                                  // UV do glTF
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = 8;
    t.needsUpdate = true;
    res(t);
  }, undefined, rej));
}

export async function loadAthleteAsset(manager) {
  const gltf = await new GLTFLoader(manager).loadAsync(BASE + "athlete.glb");
  // ImageBitmap sem pré-multiplicar e sem conversão de cor: a máscara usa o
  // alfa como canal de dados (meião) e não pode perder o RGB onde alfa = 0.
  const L = new THREE.ImageBitmapLoader(manager);
  L.setOptions({ imageOrientation: "none", premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const tex = { body: {}, gear: {} };
  const jobs = [];
  for (const part of ["body", "gear"])
    for (const k of ["albedo", "orm", "normal", "mask", "emit"])
      // a máscara vai em PNG: usa o alfa como dado e o WebP joga fora o RGB onde alfa = 0
      jobs.push(loadBitmap(L, `${BASE}${part}_${k}.${k === "mask" ? "png" : "webp"}`, k === "albedo").then((t) => (tex[part][k] = t)));
  await Promise.all(jobs);
  return { gltf, tex };
}

function teamMaterial(asset, part, U) {
  const T = asset.tex[part];
  const gear = part === "gear";
  const m = new THREE.MeshPhysicalMaterial({
    map: T.albedo, normalMap: T.normal, roughnessMap: T.orm, metalnessMap: T.orm, aoMap: T.orm,
    roughness: 1, metalness: 1, envMapIntensity: 1.0,
    clearcoat: gear ? 0.55 : 0, clearcoatRoughness: 0.1,
    sheen: gear ? 0 : 0.3, sheenRoughness: 0.45, sheenColor: new THREE.Color(0.5, 0.58, 0.7),
  });
  // Corpo tem tangentes no GLB; o equipamento usa tangente por derivada (convenção glTF -> y invertido).
  m.normalScale.set(1, gear ? -1 : 1);
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U, { uMask: { value: T.mask }, uEmitMap: { value: T.emit } });
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", `#include <common>
        uniform sampler2D uMask, uEmitMap;
        uniform vec3 uPrimary, uSecondary, uThird, uSocks, uEnergy;
        uniform float uGlow, uPower, uTime, uFlash;`)
      .replace("#include <map_fragment>", `#include <map_fragment>
        vec4 tm = texture2D(uMask, vMapUv);
        vec3 tint = vec3(1.0);
        tint = mix(tint, uPrimary, tm.r);
        tint = mix(tint, uSecondary, tm.g);
        tint = mix(tint, uThird, tm.b);
        tint = mix(tint, uSocks, tm.a);
        diffuseColor.rgb *= tint;`)
      .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>
        float emk = texture2D(uEmitMap, vMapUv).r;
        float pulse = 0.88 + 0.12 * sin(uTime * 2.6) + uPower * (0.8 + 0.6 * sin(uTime * 26.0));
        totalEmissiveRadiance += uEnergy * (emk * uGlow * pulse + uFlash * 0.5);`);
  };
  m.customProgramCacheKey = () => "cfTeam_" + part;
  return m;
}

// Também usado pelos personagens anime (visual/anime.js), que têm uma malha só.
export function rebindSkeleton(root, meshNames = ["Body", "Gear"]) {
  root.updateMatrixWorld(true);
  const meshes = meshNames.map((n) => root.getObjectByName(n));
  const [body, gear] = meshes;
  const oldBones = body.skeleton.bones;
  const P = {};
  for (const b of oldBones) P[b.name] = new THREE.Vector3().setFromMatrixPosition(b.matrixWorld);

  const bones = {}, W = {};
  const inv = new THREE.Quaternion();
  for (const name of BONE_ORDER) {
    const bone = new THREE.Bone();
    bone.name = name;
    const par = PARENT[name];
    const Wp = par ? W[par] : new THREE.Quaternion();
    inv.copy(Wp).invert();
    if (CHILD[name]) {
      const d = P[CHILD[name]].clone().sub(P[name]).normalize().applyQuaternion(inv);
      // Euler XYZ: R·(0,-1,0) = (sin z, -cos z cos x, -cos z sin x)
      bone.rotation.set(Math.atan2(-d.z, -d.y), 0, Math.asin(THREE.MathUtils.clamp(d.x, -1, 1)));
    }
    bone.userData.bind = bone.rotation.clone();
    W[name] = Wp.clone().multiply(bone.quaternion);
    bone.position.copy(par ? P[name].clone().sub(P[par]).applyQuaternion(inv) : P[name]);
    if (par) bones[par].add(bone);
    bones[name] = bone;
  }
  const oldHips = oldBones.find((b) => b.name === "Hips");
  const rigParent = oldHips.parent;
  rigParent.remove(oldHips);
  rigParent.add(bones.Hips);
  root.updateMatrixWorld(true);
  const sk = new THREE.Skeleton(oldBones.map((b) => bones[b.name]));   // mesma ordem dos JOINTS_0
  for (const m of meshes) m.bind(sk, m.matrixWorld);
  return { bones, body, gear, meshes, skeleton: sk };
}

function buildRig(asset) {
  const scene = SkeletonUtils.clone(asset.gltf.scene);
  const r = rebindSkeleton(scene);
  const root = new THREE.Group();
  root.rotation.order = "YXZ";
  root.scale.setScalar(1.22);                  // mesma escala do jogo
  root.add(scene);
  for (const m of [r.body, r.gear]) { m.frustumCulled = false; }
  return { root, ...r };
}

export function createAthlete(asset, teamKey, { number = 10, foot = 1 } = {}) {
  const r = buildRig(asset);
  const B = r.bones;
  const shared = {
    uPrimary: { value: new THREE.Color() }, uSecondary: { value: new THREE.Color() }, uSocks: { value: new THREE.Color() },
    uEnergy: { value: new THREE.Color() }, uGlow: { value: 5.0 }, uPower: { value: 0 }, uTime: { value: 0 }, uFlash: { value: 0 },
  };
  const uBody = { ...shared, uThird: { value: new THREE.Color() } };
  const uGear = { ...shared, uThird: { value: new THREE.Color() } };
  r.body.material = teamMaterial(asset, "body", uBody);
  r.gear.material = teamMaterial(asset, "gear", uGear);
  for (const m of [r.body, r.gear]) { m.castShadow = true; m.receiveShadow = true; }

  const arm = (s, side) => ({ shoulder: B[s + "UpperArm"], elbow: B[s + "LowerArm"], handGroup: B[s + "Hand"], side });
  const leg = (s, side) => ({ hipJoint: B[s + "UpperLeg"], kneeJoint: B[s + "LowerLeg"], footGroup: B[s + "Foot"], side });
  const c = {
    root: r.root, hips: B.Hips, spine: B.Spine, chest: B.Chest, neck: B.Neck, head: B.Head,
    torsoGroup: B.Chest, headGroup: B.Head,
    leftShoulder: B.LeftShoulder, leftUpperArm: B.LeftUpperArm, leftLowerArm: B.LeftLowerArm, leftHand: B.LeftHand,
    rightShoulder: B.RightShoulder, rightUpperArm: B.RightUpperArm, rightLowerArm: B.RightLowerArm, rightHand: B.RightHand,
    leftUpperLeg: B.LeftUpperLeg, leftLowerLeg: B.LeftLowerLeg, leftFoot: B.LeftFoot,
    rightUpperLeg: B.RightUpperLeg, rightLowerLeg: B.RightLowerLeg, rightFoot: B.RightFoot,
    arms: [arm("Left", -1), arm("Right", 1)],
    legs: [leg("Left", -1), leg("Right", 1)],
    foot, number,
    bones: BONE_ORDER.map((n) => B[n]),
    meshes: [r.body, r.gear], skeleton: r.skeleton,
    uniforms: shared, uThird: [uBody.uThird, uGear.uThird],
    vel: new THREE.Vector3(), yaw: 0, yawOffset: 0, runPhase: Math.random() * 6.28, speed: 0,
    anim: { state: "idle", t: 0, dur: 1, opt: {} },
    aura: null, teamKey,
  };
  c.setTeam = (key) => {
    const t = TEAMS[key];
    c.teamKey = key;
    shared.uPrimary.value.copy(col3(t.primary));
    shared.uSecondary.value.copy(col3(t.secondary));
    shared.uSocks.value.copy(col3(t.socks));
    shared.uEnergy.value.copy(col3(t.energy));
    uBody.uThird.value.copy(col3(t.shorts));
    uGear.uThird.value.copy(col3(t.cleat));
    if (c.aura) c.aura.forEach((a) => a.material.userData.u.uColor.value.copy(col3(t.energy)).multiplyScalar(1.6));
  };
  c.setTeam(teamKey);

  // Aura do super chute: a mesma malha, inflada, aditiva, no MESMO esqueleto (segue a pose sozinha).
  const auraMat = fresnelAdditive({ color: TEAMS[teamKey].energy, power: 2.6, inflate: 0.022, base: 0.015 });
  c.aura = c.meshes.map((m) => {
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
  // direção do lado +1 do jogo (legs[1]/arms[1], x>0 no espaço local)
  c.sideDir = (out = new THREE.Vector3()) => out.set(Math.cos(c.yaw), 0, -Math.sin(c.yaw));
  return c;
}

// Pós-imagens (dribles): clones com esqueleto próprio, congelados na pose do instante.
export class GhostPool {
  constructor(asset, scene, n = 8) {
    this.items = [];
    for (let i = 0; i < n; i++) {
      const r = buildRig(asset);
      // só a silhueta brilha: vários fantasmas empilhados não podem lavar o corpo do jogador
      const mat = fresnelAdditive({ color: [0.2, 0.7, 1], power: 2.6, inflate: 0.006, base: 0.025 });
      r.body.material = mat;
      r.gear.material = mat;
      r.root.visible = false;
      scene.add(r.root);
      this.items.push({ ...r, mat, life: 0, life0: 1, bonesArr: BONE_ORDER.map((nm) => r.bones[nm]) });
    }
    this.next = 0;
  }
  spawn(c, color, life = 0.42, opacity = 0.85) {
    const g = this.items[this.next];
    this.next = (this.next + 1) % this.items.length;
    g.root.position.copy(c.root.position);
    g.root.quaternion.copy(c.root.quaternion);
    g.root.scale.copy(c.root.scale);
    for (let i = 0; i < g.bonesArr.length; i++) {
      g.bonesArr[i].position.copy(c.bones[i].position);
      g.bonesArr[i].quaternion.copy(c.bones[i].quaternion);
    }
    g.mat.userData.u.uColor.value.setRGB(color[0], color[1], color[2]).multiplyScalar(1.4);
    g.life = g.life0 = life;
    g.op = opacity;
    g.root.visible = true;
  }
  update(dt, time) {
    for (const g of this.items) {
      if (!g.root.visible) continue;
      g.life -= dt;
      if (g.life <= 0) { g.root.visible = false; continue; }
      const k = g.life / g.life0;
      g.mat.userData.u.uOpacity.value = Math.pow(k, 1.4) * g.op;
      g.mat.userData.u.uInflate.value = 0.006 + (1 - k) * 0.03;
      g.mat.userData.u.uTime.value = time;
    }
  }
}
