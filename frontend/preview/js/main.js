// CREATIVE FOOTBALL — prévia visual (Arena 2077 + atletas futuristas).
// Tudo aqui é só apresentação: a jogabilidade continua no frontend/index.html.
import * as THREE from "three";
import { RGBELoader } from "three/addons/loaders/RGBELoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
// Os módulos de visual ficam em frontend/visual/: o jogo usa os mesmos.
import { TEAMS, rivalOf, FIELD, col3, clamp, lerp, damp, rand, easeOut, easeInOut, angleLerp } from "../../visual/common.js";
import { loadArena } from "../../visual/arena.js";
import { loadAthleteAsset, createAthlete, GhostPool } from "../../visual/athlete.js";
import { play, updateAnim } from "../../visual/moves.js";
import { createBall } from "../../visual/ball.js";
import { Particles, Rings, Trail, makeRune, Lightning, FlashLights } from "../../visual/vfx.js";
import { createPost } from "../../visual/post.js";

const $ = (s) => document.querySelector(s);
const qs = new URLSearchParams(location.search);
const V3 = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const smoothK = (l, dt) => 1 - Math.exp(-l * dt);

// ───────────────────────── renderer / cena ─────────────────────────
const canvas = $("#gl");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance", stencil: false });
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.info.autoReset = false;          // o composer faz várias passadas; zeramos por quadro
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x070b18, 0.0019);
const camera = new THREE.PerspectiveCamera(54, innerWidth / innerHeight, 0.1, 3000);
camera.position.set(0, 4, 18);

const U = {
  uTime: { value: 0 }, uGoal: { value: 0 },
  uEnergy: { value: new THREE.Color() }, uRival: { value: new THREE.Color() },
  uBall: { value: V3() }, uPlayer: { value: V3() },
  uRip: { value: Array.from({ length: 8 }, () => new THREE.Vector4(0, 0, 0, -99)) },
  uHits: { value: Array.from({ length: 4 }, () => new THREE.Vector4(0, 0, 0, -99)) },
};
let ripK = 0, hitK = 0;
const ripple = (x, z, str = 1) => { U.uRip.value[ripK].set(x, str, z, U.uTime.value); ripK = (ripK + 1) % 8; };
const cageHit = (p) => { U.uHits.value[hitK].set(p.x, p.y, p.z, U.uTime.value); hitK = (hitK + 1) % 4; };

// Luzes: um "somatório" dos refletores com sombra, dois contraluzes e IBL noturno.
const hemi = new THREE.HemisphereLight(0x4a64a0, 0x0b0d12, 0.35);
const key = new THREE.DirectionalLight(0xfff0de, 2.7);
key.position.set(26, 62, 20);
key.castShadow = true;
Object.assign(key.shadow.camera, { left: -42, right: 42, top: 54, bottom: -54, near: 10, far: 150 });
key.shadow.bias = -0.0003; key.shadow.normalBias = 0.035;
key.shadow.mapSize.set(4096, 4096);
const rim = new THREE.DirectionalLight(0xa8ccff, 1.35); rim.position.set(-34, 40, -42);
const rim2 = new THREE.DirectionalLight(0xffdcc0, 0.75); rim2.position.set(-22, 34, 46);
scene.add(hemi, key, key.target, rim, rim2);

const post = createPost(renderer, scene, camera);

// ───────────────────────── carga ─────────────────────────
const manager = new THREE.LoadingManager();
manager.onProgress = (url, a, b) => {
  $("#ldbar").style.width = `${Math.round((a / b) * 100)}%`;
  $("#ldmsg").textContent = `carregando ${url.split("/").pop()} (${a}/${b})`;
};
const envUrl = new URL("../../assets/visual/env/night_1k.hdr", import.meta.url).href;

let arena, asset, ball, P, M, D1, D2, GK, chars, ghosts, fx;

async function boot() {
  const [ar, at, hdr] = await Promise.all([
    loadArena(manager, U), loadAthleteAsset(manager), new RGBELoader(manager).loadAsync(envUrl),
  ]);
  arena = ar; asset = at;
  scene.add(arena.group);
  arena.assar(renderer);                   // chão e poeira dos feixes numa textura (arena.js)
  arena.sky.userData.noAO = true;
  arena.crowd.userData.noAO = true;        // 14 mil torcedores não precisam de AO (e custam 800 mil triângulos)

  const pm = new THREE.PMREMGenerator(renderer);
  scene.environment = pm.fromEquirectangular(hdr).texture;
  scene.environmentIntensity = 0.5;
  hdr.dispose(); pm.dispose();

  P = createAthlete(asset, "neon", { number: 10 });
  M = createAthlete(asset, "neon", { number: 7 });
  D1 = createAthlete(asset, "magma", { number: 4 });
  D2 = createAthlete(asset, "magma", { number: 5 });
  GK = createAthlete(asset, "keeper", { number: 1 });
  GK.idleState = "keeper";
  chars = [P, M, D1, D2, GK];
  for (const c of chars) { c.idleState ??= "idle"; scene.add(c.root); play(c, c.idleState); }

  ball = createBall(scene);
  ball.onGoal = (p) => onGoal(p);
  ball.onBounce = (p, vy) => {
    if (vy < 2) return;
    ripple(p.x, p.z, Math.min(1, vy / 8));
    fx.parts.burst(V3(p.x, 0.05, p.z), 10, energy().multiplyScalar(1.6), { speed: 2.5, up: 0.5, size: 0.1, life: 0.4 });
  };
  ghosts = new GhostPool(asset, scene, 10);
  fx = {
    parts: new Particles(scene, 5000), rings: new Rings(scene, 18),
    ballTrail: new Trail(scene, { n: 56, width: 0.32 }),
    footTrail: [new Trail(scene, { n: 28, width: 0.14 }), new Trail(scene, { n: 28, width: 0.14 })],
    rune: makeRune(scene), bolts: new Lightning(scene), lights: new FlashLights(scene, 2),
  };

  setTeam(qs.get("team") || "neon");
  applyQuality(Number(qs.get("q") ?? defaultQuality()));
  setCam(cam.mode);
  // compila os shaders antes do primeiro quadro (sem engasgo na primeira jogada)
  renderer.compile(scene, camera);
  $("#loader").classList.add("done");
  startPlay(qs.get("play") || "demo");
  requestAnimationFrame(frame);
}

function defaultQuality() {
  const mobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  return mobile ? 0 : 2;
}

// ───────────────────────── time / cores ─────────────────────────
let team = "neon";
function setTeam(t) {
  team = t;
  const rv = rivalOf(t);
  P.setTeam(t); M.setTeam(t); D1.setTeam(rv); D2.setTeam(rv);
  U.uEnergy.value.copy(col3(TEAMS[t].energy));
  U.uRival.value.copy(col3(TEAMS[rv].energy));
  arena.M.FX_EmitTeam.color.copy(col3(TEAMS[t].energy)).multiplyScalar(6);
  arena.crowd.setTeams(TEAMS[t].primary, TEAMS[rv].primary);
  ball.U.uEnergy.value.copy(col3(TEAMS[t].energy));
  const e = col3(TEAMS[t].energy);
  fx.ballTrail.setColor(e, 3.2); fx.footTrail.forEach((f) => f.setColor(e, 2.6));
  fx.rune.material.uniforms.uColor.value.copy(e).multiplyScalar(2.5);
  fx.bolts.setColor(e, 5);
  document.documentElement.style.setProperty("--team", TEAMS[t].css);
  $("#tA span").textContent = TEAMS[t].name; $("#tB span").textContent = TEAMS[rv].name;
  $("#tA i").style.background = TEAMS[t].css; $("#tB i").style.background = TEAMS[rv].css;
  document.querySelectorAll("#teams button").forEach((b) => b.classList.toggle("on", b.dataset.team === t));
}
const energy = () => col3(TEAMS[team].energy);

// ───────────────────────── diretor (jogadas como geradores) ─────────────────────────
const D = {
  dt: 0, realDt: 0, time: 0, clock: 0, timeScale: 1, tsTarget: 1, tasks: [], owner: null, phase: "idle",
  score: [0, 0], celebrating: false, camTarget: null, orbit: 0, shake: 0, demo: true, demoIdx: 0, playName: "", banner: "",
  excite: 0.15, goalFlash: 0, punch: 0, aberr: 0, flash: 0, charge: 0, focusChar: null, shooter: null,
};
const spawn = (g) => { D.tasks.push(g); return g; };
function stepTasks() {
  // tarefas criadas durante o passo (spawn) entram na lista nova, não se perdem
  const list = D.tasks, keep = [];
  D.tasks = [];
  for (const g of list) if (!g.next().done) keep.push(g);
  D.tasks = keep.concat(D.tasks);
}
function* wait(s) { let t = 0; while (t < s) { t += D.dt; yield; } }
function* waitReal(s) { let t = 0; while (t < s) { t += D.realDt; yield; } }

function place(c, x, z, yaw) {
  c.root.position.set(x, 0, z);
  c.yaw = c.desYaw = yaw; c.yawOffset = 0; c.speed = 0; c.target = null; c.busy = false; c.faceTarget = null;
  c.root.rotation.set(0, yaw, 0);
  play(c, c.idleState, { blend: 0.01 });
}

function caption(t, s) {
  $("#capT").textContent = t; $("#capS").textContent = s;
  const el = $("#caption"); el.classList.add("show");
  clearTimeout(caption._t); caption._t = setTimeout(() => el.classList.remove("show"), 2600);
}

// Locomoção comum (quem não está numa jogada roteirizada).
const tmpA = V3(), tmpB = V3(), tmpC = V3(), fwdV = V3(), sideV = V3();
function locomote(c, dt) {
  if (c.busy) return;
  let desired = 0, dirx = 0, dirz = 0;
  if (c.target) {
    const dx = c.target.x - c.root.position.x, dz = c.target.z - c.root.position.z, d = Math.hypot(dx, dz);
    if (d > (c.arrive ?? 0.3)) { desired = Math.min(c.maxSpeed ?? 6, d * 2.4); dirx = dx / d; dirz = dz / d; if (!c.strafe) c.desYaw = Math.atan2(dx, dz); }
    else c.target = null;
  }
  if (c.faceTarget) c.desYaw = Math.atan2(c.faceTarget.x - c.root.position.x, c.faceTarget.z - c.root.position.z);
  c.speed = damp(c.speed, desired, desired > c.speed ? 4.0 : 8.0, dt);
  if (desired > 0) { c.mdx = dirx; c.mdz = dirz; }
  if (c.speed > 0.01 && c.mdx !== undefined) { c.root.position.x += c.mdx * c.speed * dt; c.root.position.z += c.mdz * c.speed * dt; }
  c.yaw = angleLerp(c.yaw, c.desYaw ?? c.yaw, smoothK(9, dt));
  const st = c.anim.state;
  if (!c.noRun) {
    if (c.speed > 0.5 && (st === "idle" || st === "keeper")) play(c, "run", c.runOpt || {});
    else if (c.speed < 0.3 && st === "run") play(c, c.idleState);
  }
}

// Condução: a bola corre à frente e é tocada a cada duas passadas.
let lastTouch = 0;
function dribbleBall(c, dt) {
  c.forward(fwdV); c.sideDir(sideV);
  const moving = c.speed > 1.0;
  const cyc = 0.5 + 0.5 * Math.sin(c.runPhase * 0.5);           // 0..1, um toque por ciclo
  const ahead = moving ? 0.72 + cyc * (0.25 + c.speed * 0.06) : 0.62;
  tmpA.copy(c.root.position).addScaledVector(fwdV, ahead).addScaledVector(sideV, 0.12);
  const px = ball.pos.x, pz = ball.pos.z;
  ball.pos.x = damp(ball.pos.x, tmpA.x, 14, dt); ball.pos.z = damp(ball.pos.z, tmpA.z, 14, dt); ball.pos.y = ball.R;
  ball.roll(ball.pos.x - px, ball.pos.z - pz);
  if (moving && cyc < 0.04 && D.time - lastTouch > 0.3) {     // toque: faísca de energia
    lastTouch = D.time;
    fx.parts.burst(ball.pos, 6, energy().multiplyScalar(2.2), { speed: 2.2, up: 0.4, size: 0.1, life: 0.35, grav: -2 });
  }
}

function placeBallAtFeet(c, ahead = 0.62, side = 0.12, soft = 0) {
  c.forward(fwdV); c.sideDir(sideV);
  ball.mode = "held"; ball.inNet = false; ball.vel.set(0, 0, 0);
  tmpA.copy(c.root.position).addScaledVector(fwdV, ahead).addScaledVector(sideV, side); tmpA.y = ball.R;
  const px = ball.pos.x, pz = ball.pos.z;
  if (soft > 0) ball.pos.lerp(tmpA, smoothK(soft, D.dt)); else ball.pos.copy(tmpA);
  ball.roll(ball.pos.x - px, ball.pos.z - pz);
}

function setupScene({ p, m = [-14, -2], d1 = [8, -16], d2 = [-9, -22], pYaw = Math.PI }) {
  D.celebrating = false; D.camTarget = null; D.phase = "approach"; D.banner = ""; D.charge = 0;
  D.tsTarget = 1; D.timeScale = 1;
  place(P, p[0], p[1], pYaw);
  place(M, m[0], m[1], Math.PI);
  place(D1, d1[0], d1[1], 0); D1.faceTarget = P.root.position;
  place(D2, d2[0], d2[1], 0); D2.faceTarget = P.root.position;
  place(GK, 0, -(FIELD.HH - 1.4), 0);
  GK.noRun = true; GK.strafe = true; GK.faceTarget = null;
  for (const c of chars) { c.aura.forEach((a) => (a.visible = false)); c.uniforms.uPower.value = 0; c.runOpt = null; }
  D.owner = P; placeBallAtFeet(P); ball.U.uCharge.value = 0;
  fx.ballTrail.stop(); fx.footTrail.forEach((t) => t.stop());
  fx.rune.visible = false;
  D.shooter = P;
}

function* dribble(c, x, z, speed, arrive = 1.2) {
  D.owner = c; ball.mode = "held";
  c.target = V3(x, 0, z); c.maxSpeed = speed; c.arrive = arrive;
  let t = 0;
  while (c.target && t < 12) { t += D.dt; yield; }
}

// Goleiro acompanha a bola na linha.
function keeperTrack(dt) {
  if (GK.busy) return;
  const tx = clamp(ball.pos.x * 0.45, -4.5, 4.5);
  GK.target = V3(tx, 0, -(FIELD.HH - 1.4)); GK.maxSpeed = 3.2; GK.arrive = 0.15;
  GK.desYaw = 0;
}

function* keeperDive(tx, ty, delay) {
  yield* wait(delay);
  GK.busy = true;
  const dir = Math.sign(tx - GK.root.position.x) || 1;
  play(GK, "dive", { dir, dur: 1.3, blend: 0.08 });
  const x0 = GK.root.position.x, reach = Math.min(Math.abs(tx - x0) * 0.7, 4.0);
  let t = 0;
  while (t < 1.3) {
    t += D.dt; const p = t / 1.3;
    GK.root.position.x = x0 + dir * reach * easeOut(Math.min(1, p * 1.7));
    GK.root.position.y = Math.max(0, Math.sin(Math.min(1, p * 1.6) * Math.PI)) * (0.35 + Math.min(ty, 2.5) * 0.2);
    if (Math.abs(t - 0.75) < D.dt) fx.parts.burst(V3(GK.root.position.x, 0.1, GK.root.position.z), 26, col3(TEAMS.keeper.energy).multiplyScalar(1.5), { speed: 3, up: 0.6, size: 0.12, life: 0.6 });
    yield;
  }
  yield* wait(0.9);
  GK.root.position.y = 0;
  play(GK, "keeper", { blend: 0.35 });
  GK.busy = false;
}

function* defenderSlide(d, dir, dist = 3.4) {
  d.busy = true; d.faceTarget = null;
  d.yaw = d.desYaw = Math.atan2(dir.x, dir.z);
  play(d, "slide", { blend: 0.08 });
  const st = d.root.position.clone();
  const rc = col3(TEAMS[d.teamKey].energy);
  let t = 0;
  while (t < 1.7) {
    t += D.dt; const p = t / 1.7;
    d.root.position.copy(st).addScaledVector(dir, dist * easeOut(Math.min(1, p / 0.55)));
    if (p > 0.08 && p < 0.55 && Math.random() < 0.6) {
      d.footWorld(1, tmpC);
      fx.parts.emit(tmpC, V3(rand(-1, 1), rand(0.5, 1.6), rand(-1, 1)), rc.clone().multiplyScalar(1.5), 0.12, 0.5, 2, -4);
    }
    yield;
  }
  d.busy = false; d.faceTarget = P.root.position;
}

// ── chute: anima, solta a bola no contato com o efeito certo ──
function* shoot(c, { kind = "kick", tx = 0, ty = 1, tz = -(FIELD.HH + 0.9), T = 0.8, keeperDelay = 0.16 } = {}) {
  c.busy = true; D.phase = "shot"; D.shooter = c;
  const state = kind === "super" ? "superKick" : kind === "pass" ? "pass" : "kick";
  const desYaw = Math.atan2(tx - c.root.position.x, tz - c.root.position.z);
  let fired = false;
  const target = V3(tx, ty, tz);
  play(c, state, { blend: 0.07, on: { contact: () => {
    fired = true; D.owner = null;
    c.footWorld(c.foot === 1 ? 1 : 0, tmpB);
    ball.launch(target, T, kind === "super" ? 34 : 20);
    onKick(kind, tmpB.clone(), c);
    if (kind !== "pass") spawn(keeperDive(tx, ty, keeperDelay));
  } } });
  c.forward(fwdV);
  const dir = fwdV.clone();
  while (c.anim.state === state) {
    c.yaw = angleLerp(c.yaw, desYaw, smoothK(10, D.dt));
    c.speed = damp(c.speed, 0, 3.5, D.dt);
    c.root.position.addScaledVector(dir, c.speed * D.dt);
    if (!fired) placeBallAtFeet(c, 0.78, 0.2, 22);
    yield;
  }
  c.busy = false;
}

// ───────────────────────── efeitos por evento ─────────────────────────
function onKick(kind, foot, c) {
  const e = col3(TEAMS[c.teamKey].energy);
  c.forward(fwdV);
  if (kind === "super") {
    D.punch = 1; D.aberr = 0.45; D.flash = 0.14; D.shake = 0.45;
    D.timeScale = 0.05; D.tsTarget = 0.05; spawn((function* () { yield* waitReal(0.22); D.tsTarget = 1; })());
    fx.rings.spawn(foot, { camera, color: e, r0: 0.3, r1: 7, life: 0.7, thick: 0.035, ticks: 24, intensity: 2.2 });
    fx.rings.spawn(foot, { camera, color: new THREE.Color(1, 1, 1), r0: 0.2, r1: 3.2, life: 0.3, thick: 0.05, intensity: 1.5 });
    fx.rings.spawn(V3(foot.x, 0.05, foot.z), { normal: V3(0, 1, 0), color: e, r0: 0.5, r1: 11, life: 1.1, thick: 0.03, ticks: 36, intensity: 3.5 });
    fx.parts.burst(foot, 220, e.clone().multiplyScalar(2.6), { speed: 14, up: 0.2, size: 0.18, life: 0.9, drag: 2.2, grav: -3 });
    fx.parts.burst(foot, 60, new THREE.Color(2, 2, 2), { speed: 9, size: 0.11, life: 0.5, dir: fwdV.clone() });
    fx.lights.flash(foot, e, 90, 0.5);
    ripple(foot.x, foot.z, 2.2);
    fx.ballTrail.width = 0.6; fx.ballTrail.setColor(e, 6); fx.ballTrail.start(ball.pos);
    c.aura.forEach((a) => (a.visible = false)); fx.rune.visible = false; c.uniforms.uPower.value = 0.4;
    ball.U.uCharge.value = 1;
  } else if (kind === "pass") {
    fx.rings.spawn(foot, { camera, color: e, r0: 0.1, r1: 1.4, life: 0.35, thick: 0.08, intensity: 3 });
    fx.parts.burst(foot, 30, e.clone().multiplyScalar(2), { speed: 4, size: 0.1, life: 0.4, dir: fwdV.clone() });
    fx.ballTrail.width = 0.22; fx.ballTrail.setColor(e, 3); fx.ballTrail.start(ball.pos);
  } else {
    D.shake = 0.12; D.punch = 0.25; D.aberr = 0.25;
    fx.rings.spawn(foot, { camera, color: e, r0: 0.2, r1: 3.2, life: 0.45, thick: 0.06, ticks: 16, intensity: 4 });
    fx.parts.burst(foot, 70, e.clone().multiplyScalar(2.5), { speed: 7, size: 0.14, life: 0.55, dir: fwdV.clone() });
    fx.lights.flash(foot, e, 70, 0.3);
    ripple(foot.x, foot.z, 1);
    fx.ballTrail.width = 0.34; fx.ballTrail.setColor(e, 3.5); fx.ballTrail.start(ball.pos);
  }
}

function onGoal(p) {
  const e = energy();
  D.score[0]++;
  $("#nA").textContent = D.score[0];
  D.goalFlash = 1; D.excite = 1; D.shake = Math.max(D.shake, 0.35); D.flash = Math.max(D.flash, 0.25);
  D.banner = "GOL!";
  caption("GOOOOL!", "Supernova no barbante");
  fx.parts.burst(p, 420, e.clone().multiplyScalar(3), { speed: 13, up: 0.8, size: 0.2, life: 1.3, drag: 1.4, grav: -5 });
  fx.parts.burst(p, 140, new THREE.Color(3, 3, 3), { speed: 8, up: 1, size: 0.12, life: 0.9 });
  fx.rings.spawn(V3(p.x, 2, -FIELD.HH), { normal: V3(0, 0, 1), color: e, r0: 0.5, r1: 14, life: 1.2, thick: 0.03, ticks: 40, intensity: 5 });
  fx.rings.spawn(V3(p.x, 0.05, -FIELD.HH + 1), { normal: V3(0, 1, 0), color: e, r0: 0.5, r1: 22, life: 1.6, thick: 0.02, intensity: 4 });
  arena.M.FX_Net.uniforms.uNetHit.value.set(p.x, p.y, p.z, U.uTime.value);
  cageHit(V3(p.x, p.y + 1, -FIELD.HH));
  ripple(p.x, -FIELD.HH + 0.5, 3);
  fx.lights.flash(p, e, 160, 1.2);
  fx.ballTrail.stop();
  // fogos sobre a arquibancada
  spawn((function* () {
    for (let k = 0; k < 9; k++) {
      yield* wait(0.22 + Math.random() * 0.2);
      const a = Math.random() * Math.PI * 2, r = 60 + Math.random() * 15;
      const fp = V3(Math.cos(a) * r, 34 + Math.random() * 12, Math.sin(a) * r * 1.25);
      const c = Math.random() < 0.7 ? e.clone() : new THREE.Color(1, 0.85, 0.4);
      fx.parts.burst(fp, 120, c.multiplyScalar(4), { speed: 11, up: 0, size: 0.9, life: 1.6, drag: 1.2, grav: -3 });
    }
  })());
}

function* celebrate(c) {
  D.celebrating = true; D.camTarget = c; D.orbit = c.yaw + Math.PI * 0.6; D.phase = "celebrate";
  c.busy = false;
  const sx = c.root.position.x >= 0 ? 1 : -1;
  c.runOpt = { airplane: true, lean: sx };
  c.target = V3(sx * 15, 0, -26); c.maxSpeed = 7.5; c.arrive = 0.8;
  play(c, "run", c.runOpt);
  let t = 0;
  while (c.target && t < 3.2) { t += D.dt; yield; }
  c.target = null; c.runOpt = null; c.busy = true;
  c.yaw = c.desYaw = Math.atan2(-c.root.position.x, 10 - c.root.position.z);
  play(c, "cheer", { blend: 0.25 });
  yield* wait(2.4);
  c.busy = false;
}

// ── jogadas ──
const PLAYS = {
  *shot() {
    setupScene({ p: [2, 4], d1: [9, -14], d2: [-9, -20] });
    caption("CHUTE", "Impacto · onda de choque");
    yield* dribble(P, 2.5, -14, 8.2);
    yield* shoot(P, { kind: "kick", tx: -5.6, ty: 1.2, T: 0.85 });
    yield* afterShot();
  },
  *pass() {
    setupScene({ p: [6, 2], m: [-9, -6], d1: [1, -10], d2: [10, -22] });
    caption("PASSE", "Rastro de energia");
    M.target = V3(-6, 0, -17); M.maxSpeed = 6.5;
    yield* dribble(P, 6, -6, 7.2);
    // passe rasteiro roteirizado até a frente do companheiro
    P.busy = true; D.phase = "pass";
    const recv = V3(-6.5, 0, -21);
    const desYaw = Math.atan2(recv.x - P.root.position.x, recv.z - P.root.position.z);
    let go = false;
    play(P, "pass", { blend: 0.07, on: { contact: (c) => { go = true; D.owner = null; c.footWorld(1, tmpB); onKick("pass", tmpB.clone(), c); } } });
    M.target = V3(-6.5, 0, -19.7); M.maxSpeed = 7;
    while (!go) { P.yaw = angleLerp(P.yaw, desYaw, smoothK(10, D.dt)); P.speed = damp(P.speed, 0, 4, D.dt); placeBallAtFeet(P, 0.75, 0.2); yield; }
    const from = ball.pos.clone(), T = 0.95;
    let t = 0;
    while (t < T) {
      t += D.dt; const k = easeOut(Math.min(1, t / T));
      const px = ball.pos.x, pz = ball.pos.z;
      ball.pos.set(lerp(from.x, recv.x, k), ball.R, lerp(from.z, recv.z, k));
      ball.roll(ball.pos.x - px, ball.pos.z - pz);
      if (P.anim.state !== "pass") P.busy = false;
      yield;
    }
    P.busy = false;
    M.target = null; M.speed = 5;
    M.yaw = M.desYaw = Math.atan2(4 - M.root.position.x, -FIELD.HH - M.root.position.z);
    fx.ballTrail.stop();
    D.focusChar = M;
    yield* shoot(M, { kind: "kick", tx: 5.2, ty: 2.1, T: 0.8 });
    yield* afterShot(M);
  },
  *elastico() {
    setupScene({ p: [0, 4], d1: [0.4, -8.5], d2: [-10, -22] });
    caption("ELÁSTICO", "Fase · pós-imagem");
    D1.target = V3(0.4, 0, -4.8); D1.maxSpeed = 2.5;
    yield* dribble(P, 0, -1.6, 6.4, 0.9);
    P.busy = true; D.phase = "move";
    const e = energy(), side = P.sideDir(V3()), fwd = P.forward(V3());
    const st = P.root.position.clone(), dur = 0.85;
    play(P, "elastico", { blend: 0.08, on: {
      out: () => { ghosts.spawn(P, TEAMS[team].energy, 0.5); fx.rings.spawn(ball.pos.clone(), { camera, color: e, r0: 0.1, r1: 1.2, life: 0.3, intensity: 3 }); },
      snap: () => { fx.rings.spawn(ball.pos.clone(), { camera, color: e, r0: 0.1, r1: 2.2, life: 0.4, thick: 0.07, ticks: 12, intensity: 4 });
        fx.parts.burst(ball.pos, 50, e.clone().multiplyScalar(2.5), { speed: 5, size: 0.12, life: 0.45 }); D.shake = 0.08; },
    } });
    fx.footTrail[1].start(P.footWorld(1, V3()));
    let t = 0, lastG = 0, defGo = false;
    while (t < dur) {
      t += D.dt; const p = Math.min(1, t / dur);
      const lat = p < 0.55 ? 0.25 * easeInOut(p / 0.55) : 0.25 - 2.45 * easeOut((p - 0.55) / 0.45);
      P.root.position.copy(st).addScaledVector(fwd, 0.6 * p).addScaledVector(side, lat);
      const bs = p < 0.25 ? lerp(0.1, 0.6, p / 0.25) : p < 0.45 ? 0.62 : p < 0.62 ? lerp(0.62, -0.95, easeOut((p - 0.45) / 0.17)) : lerp(-0.95, -0.2, (p - 0.62) / 0.38);
      const bf = p < 0.45 ? lerp(0.72, 0.6, p / 0.45) : lerp(0.6, 1.0, (p - 0.45) / 0.55);
      const px = ball.pos.x, pz = ball.pos.z;
      ball.pos.copy(P.root.position).addScaledVector(fwd, bf).addScaledVector(side, bs); ball.pos.y = ball.R;
      ball.roll(ball.pos.x - px, ball.pos.z - pz);
      if (p > 0.45 && p < 0.75 && t - lastG > 0.045) { lastG = t; ghosts.spawn(P, TEAMS[team].energy, 0.45, 0.7); }
      if (!defGo && p > 0.32) { defGo = true; spawn(defenderSlide(D1, side.clone().multiplyScalar(0.8).add(fwd.clone().multiplyScalar(-0.6)).normalize(), 3.2)); }
      yield;
    }
    fx.footTrail[1].stop();
    P.busy = false;
    yield* dribble(P, -3.5, -20, 8.6);
    yield* shoot(P, { kind: "kick", tx: 5.3, ty: 1.4, T: 0.8 });
    yield* afterShot();
  },
  *chapeu() {
    setupScene({ p: [-2, 3], d1: [-2.2, -9.2], d2: [9, -24] });
    caption("CHAPÉU", "Órbita · a bola vira cometa");
    D1.target = V3(-2.2, 0, -6.4); D1.maxSpeed = 2.4;
    yield* dribble(P, -2, -1.4, 6.0, 0.9);
    P.busy = true; D.phase = "move";
    const e = energy(), fwd = P.forward(V3()), side = P.sideDir(V3());
    let flicked = false;
    play(P, "chapeu", { blend: 0.08, on: { flick: () => {
      flicked = true; D.owner = null;
      const land = P.root.position.clone().addScaledVector(fwd, 9.2); land.y = ball.R;
      ball.launch(land, 1.45, 9);
      fx.rings.spawn(ball.pos.clone(), { camera, color: e, r0: 0.1, r1: 2.0, life: 0.45, ticks: 10, intensity: 4 });
      fx.parts.burst(ball.pos, 40, e.clone().multiplyScalar(2.5), { speed: 4, up: 1.5, size: 0.12, life: 0.5 });
      fx.ballTrail.width = 0.28; fx.ballTrail.setColor(e, 3.5); fx.ballTrail.start(ball.pos);
      spawn((function* () { yield* wait(0.25); play(D1, "jump", { blend: 0.1 }); D1.busy = true; yield* wait(0.9); D1.busy = false; })());
    } } });
    let t = 0;
    const st = P.root.position.clone();
    while (P.anim.state === "chapeu") {
      t += D.dt; const p = Math.min(1, t / 1.0);
      P.speed = damp(P.speed, 0, 6, D.dt);
      if (!flicked) {
        const bf = p < 0.35 ? lerp(0.7, 0.05, p / 0.35) : lerp(0.05, -0.2, (p - 0.35) / 0.15);
        const by = p < 0.35 ? ball.R : ball.R + (p - 0.35) / 0.15 * 0.25;
        const px = ball.pos.x, pz = ball.pos.z;
        ball.pos.copy(st).addScaledVector(fwd, bf).addScaledVector(side, 0.08); ball.pos.y = by;
        ball.roll(ball.pos.x - px, ball.pos.z - pz);
      }
      yield;
    }
    P.busy = false;
    // corre por fora do zagueiro e domina a bola na queda
    P.target = V3(-0.2, 0, -8.4); P.maxSpeed = 8.5; P.arrive = 0.8;
    while (P.target) yield;
    P.target = V3(-1.8, 0, -12.2); P.maxSpeed = 8.5; P.arrive = 0.6;
    let tt = 0;
    while (tt < 2.5) {
      tt += D.dt;
      const close = ball.pos.distanceTo(P.root.position) < 2.4 && ball.pos.y < 0.8 && ball.vel.y <= 0.5;
      if (close) break;
      // órbita: três faíscas girando em volta da bola
      if (ball.mode === "free") for (let k = 0; k < 3; k++) {
        const a = U.uTime.value * 9 + k * 2.094;
        tmpC.set(ball.pos.x + Math.cos(a) * 0.55, ball.pos.y + Math.sin(a * 0.7) * 0.25, ball.pos.z + Math.sin(a) * 0.55);
        fx.parts.emit(tmpC, V3(), e.clone().multiplyScalar(2.6), 0.13, 0.3, 4, 0);
      }
      yield;
    }
    fx.ballTrail.stop();
    D.owner = P; ball.mode = "held";
    yield* dribble(P, -1, -21, 8.4);
    yield* shoot(P, { kind: "kick", tx: -5.6, ty: 2.5, T: 0.8 });
    yield* afterShot();
  },
  *roleta() {
    setupScene({ p: [3, 3], d1: [2.6, -7.5], d2: [-10, -24] });
    caption("ROLETA", "Vórtice · giro de 360°");
    D1.target = V3(2.6, 0, -4.9); D1.maxSpeed = 2.4;
    yield* dribble(P, 3, -1.2, 6.2, 0.9);
    P.busy = true; D.phase = "move";
    const e = energy(), fwd = P.forward(V3()), side = P.sideDir(V3());
    const st = P.root.position.clone(), yaw0 = P.yaw, dur = 1.05;
    play(P, "roleta", { blend: 0.08 });
    fx.rune.visible = true; fx.rune.position.set(st.x, 0.03, st.z); fx.rune.material.uniforms.uSpin.value = 4;
    let t = 0, lastG = 0, defGo = false;
    while (t < dur) {
      t += D.dt; const p = Math.min(1, t / dur), k = easeInOut(p);
      P.yawOffset = -Math.PI * 2 * k;
      P.root.position.copy(st).addScaledVector(fwd, 1.5 * k).addScaledVector(side, -2.6 * Math.sin(k * Math.PI * 0.5));
      const a = yaw0 + P.yawOffset;
      const px = ball.pos.x, pz = ball.pos.z;
      ball.pos.set(P.root.position.x + Math.sin(a) * 0.42, ball.R, P.root.position.z + Math.cos(a) * 0.42);
      ball.roll(ball.pos.x - px, ball.pos.z - pz);
      fx.rune.position.set(P.root.position.x, 0.03, P.root.position.z);
      fx.rune.scale.setScalar(2 + 4.5 * Math.sin(p * Math.PI));
      fx.rune.material.uniforms.uI.value = Math.sin(p * Math.PI) * 1.4;
      if (t - lastG > 0.07) { lastG = t; ghosts.spawn(P, TEAMS[team].energy, 0.4, 0.55); }
      // espiral de faíscas
      for (let j = 0; j < 2; j++) {
        const aa = a * 2 + j * Math.PI, rr = 1.4;
        tmpC.set(P.root.position.x + Math.cos(aa) * rr, 0.2 + Math.random() * 1.6, P.root.position.z + Math.sin(aa) * rr);
        fx.parts.emit(tmpC, V3(-Math.sin(aa) * 4, 1.2, Math.cos(aa) * 4), e.clone().multiplyScalar(2.4), 0.11, 0.5, 2.5, 0.5);
      }
      if (!defGo && p > 0.3) { defGo = true; D1.busy = true; play(D1, "stumble", { blend: 0.1 }); spawn((function* () { yield* wait(0.9); D1.busy = false; })()); }
      yield;
    }
    P.yaw = P.desYaw = yaw0; P.yawOffset = 0;
    fx.rune.visible = false;
    P.busy = false;
    yield* dribble(P, 1, -20, 8.6);
    yield* shoot(P, { kind: "kick", tx: 4.6, ty: 0.9, T: 0.78 });
    yield* afterShot();
  },
  *super() {
    setupScene({ p: [0, 2], d1: [6, -15], d2: [-6, -17] });
    caption("SUPER CHUTE", "Supernova · o único com efeito no jogo");
    yield* dribble(P, 0.4, -11, 8.4, 1.4);
    // concentra
    P.busy = true; D.phase = "charge";
    const e = energy();
    play(P, "charge", { level: 0, blend: 0.2 });
    P.aura.forEach((a) => (a.visible = true));
    fx.rune.visible = true; fx.rune.material.uniforms.uSpin.value = 1;
    $("#charge").classList.add("show");
    D.tsTarget = 0.6;
    const CH = 1.7;
    let t = 0, lastRip = 0;
    while (t < CH) {
      t += D.realDt * 0.85; const lv = Math.min(1, t / CH);
      D.charge = lv;
      P.anim.opt.level = lv;
      P.speed = damp(P.speed, 0, 6, D.dt);
      placeBallAtFeet(P, 0.78, 0.2);
      ball.U.uCharge.value = lv;
      P.uniforms.uPower.value = lv;
      P.aura[0].material.userData.u.uOpacity.value = 0.2 + lv * 0.55;
      P.aura[0].material.userData.u.uTime.value = U.uTime.value;
      fx.rune.position.set(P.root.position.x, 0.03, P.root.position.z);
      fx.rune.scale.setScalar(1.5 + lv * 6);
      fx.rune.material.uniforms.uI.value = 0.4 + lv * 1.6;
      $("#chargeBar").style.width = `${lv * 100}%`;
      // partículas convergindo para a bola
      for (let k = 0; k < 3 + lv * 6; k++) {
        const a = Math.random() * Math.PI * 2, r = 2.2 + Math.random() * 2.2, h = Math.random() * 3;
        tmpC.set(ball.pos.x + Math.cos(a) * r, h, ball.pos.z + Math.sin(a) * r);
        const v = ball.pos.clone().sub(tmpC).multiplyScalar(2.4);
        fx.parts.emit(tmpC, v, e.clone().multiplyScalar(2 + lv * 2), 0.1 + lv * 0.08, 0.42, 0, 0);
      }
      if (t - lastRip > 0.45) { lastRip = t; ripple(P.root.position.x, P.root.position.z, 0.7 + lv); }
      fx.lights.hold(1, tmpC.copy(ball.pos).setY(0.6), e, lv * 40);
      D.shake = Math.max(D.shake, lv * 0.04);
      yield;
    }
    $("#charge").classList.remove("show");
    fx.lights.hold(1, ball.pos, e, 0);
    D.tsTarget = 1;
    P.aura.forEach((a) => (a.visible = false));
    D.charge = 0;
    yield* shoot(P, { kind: "super", tx: -6.4, ty: 1.35, T: 0.6, keeperDelay: 0.24 });
    yield* afterShot();
  },
};

function* afterShot(scorer = P) {
  D.phase = "flight";
  let t = 0;
  while (!ball.inNet && t < 2.5) {
    t += D.dt;
    if (ball.mode === "free") {
      fx.ballTrail.push(ball.pos);
      if (ball.U.uCharge.value > 0.5) {         // cometa: faíscas e luz seguindo a bola
        fx.parts.burst(ball.pos, 4, energy().multiplyScalar(3), { speed: 2, size: 0.16, life: 0.4, drag: 3, grav: 0 });
        fx.lights.hold(1, ball.pos, energy(), 60);
        if (Math.random() < 0.35) ripple(ball.pos.x, ball.pos.z, 0.5);
      }
    }
    yield;
  }
  fx.lights.hold(1, ball.pos, energy(), 0);
  D.phase = "goal";
  scorer.uniforms.uPower.value = 0;
  yield* wait(0.5);
  ball.U.uCharge.value = 0;
  yield* celebrate(scorer);
  D.celebrating = false; D.camTarget = null; D.banner = "";
}

const DEMO = ["shot", "elastico", "chapeu", "pass", "roleta", "super"];
let current = null;
function startPlay(name) {
  D.demo = name === "demo";
  if (D.demo) name = DEMO[D.demoIdx++ % DEMO.length];
  D.playName = name;
  document.querySelectorAll("#actions button").forEach((b) => b.classList.toggle("on", b.dataset.play === (D.demo ? "demo" : name)));
  D.focusChar = null;
  current = PLAYS[name]();
  D.tasks = [current];
}

// ───────────────────────── câmeras ─────────────────────────
const cam = { mode: qs.get("cam") || "game", yaw: Math.PI, pitch: Number(qs.get("pitch") ?? 0.12), dist: 8.5, focus: V3(0, 1.65, 4), look: V3(), fov: 54 };
const controls = new OrbitControls(camera, canvas);
controls.enabled = false; controls.enableDamping = true; controls.maxPolarAngle = Math.PI * 0.495;
const aim = V3(), tA = V3(), tB = V3(), tCam = V3();

function setCam(m) {
  cam.mode = m;
  controls.enabled = m === "free";
  if (m === "free" && P) controls.target.copy(P.root.position).setY(1.4);
  document.querySelectorAll("#cams button").forEach((b) => b.classList.toggle("on", b.dataset.cam === m));
}

function updateCamera(dt) {
  const focusC = D.camTarget || D.focusChar || P;
  const fp = focusC.root.position;
  let fov = 54;
  if (cam.mode === "game") {
    // A mesma conta do updateCamera do jogo (foco a 1,65 m, distância 8,5, órbita no gol).
    tA.set(fp.x, fp.y + 1.65, fp.z);
    cam.focus.lerp(tA, smoothK(D.celebrating ? 8 : 24, dt));
    if (!D.celebrating) cam.yaw = angleLerp(cam.yaw, focusC.yaw, smoothK(2.2, dt));
    let useYaw = cam.yaw, usePitch = cam.pitch;
    if (D.celebrating) { D.orbit += dt * 0.55; useYaw = D.orbit; usePitch = 0.16; }
    aim.set(Math.sin(useYaw) * Math.cos(usePitch), Math.sin(usePitch), Math.cos(useYaw) * Math.cos(usePitch)).normalize();
    let dyn = cam.dist * (1 + Math.min(1, focusC.speed / 13) * 0.07);
    if (D.celebrating) dyn = 5.2;
    tB.copy(cam.focus).addScaledVector(aim, -dyn);
    if (tB.y < 0.45) tB.y = 0.45;
    camera.position.lerp(tB, smoothK(28, dt));
    tCam.copy(cam.focus).addScaledVector(aim, 20);
    camera.lookAt(tCam);
  } else if (cam.mode === "tv") {
    // dentro da gaiola, alta na lateral (como a câmera principal de transmissão): nenhum poste na frente
    fov = 46;
    tA.set(-22.2, 13.2, clamp(ball.pos.z * 0.8, -28, 28));
    camera.position.lerp(tA, smoothK(2.2, dt));
    tB.copy(ball.pos).lerp(fp, 0.35); tB.y = 1.2;
    cam.look.lerp(tB, smoothK(4, dt));
    camera.lookAt(cam.look);
  } else if (cam.mode === "cine") {
    fov = 40;
    const f = focusC.forward(fwdV), s = focusC.sideDir(sideV);
    if (D.phase === "charge") {
      fov = 34 - D.charge * 6;
      tA.copy(fp).addScaledVector(f, 4.2).addScaledVector(s, 2.4); tA.y = 0.7;
      tB.copy(fp); tB.y = 1.5;
    } else if (D.phase === "flight" && ball.mode === "free") {
      fov = 46;
      tA.copy(ball.pos).addScaledVector(ball.vel.clone().setY(0).normalize(), -5.5); tA.y = Math.max(1.2, ball.pos.y + 1.1);
      tB.copy(ball.pos);
    } else if (D.phase === "goal" || D.phase === "celebrate") {
      D.orbit += dt * 0.5;
      tA.set(fp.x + Math.sin(D.orbit) * 6, 1.4, fp.z + Math.cos(D.orbit) * 6);
      tB.copy(fp); tB.y = 1.5;
    } else if (D.phase === "move") {
      tA.copy(fp).addScaledVector(f, 3.5).addScaledVector(s, -3.2); tA.y = 1.1;
      tB.copy(ball.pos).lerp(fp, 0.5); tB.y = 1.0;
    } else {
      tA.copy(fp).addScaledVector(f, -2.5).addScaledVector(s, 5.5); tA.y = 1.6;
      tB.copy(fp).addScaledVector(f, 3); tB.y = 1.3;
    }
    camera.position.lerp(tA, smoothK(D.phase === "flight" ? 9 : 3.2, dt));
    // o jogador corre na direção da câmera: nunca deixar ela ficar dentro dele
    const dx = camera.position.x - fp.x, dz = camera.position.z - fp.z, dh = Math.hypot(dx, dz), MIN = 3.4;
    if (dh < MIN && D.phase !== "flight") {
      const k = dh > 1e-3 ? MIN / dh : 0;
      if (k) { camera.position.x = fp.x + dx * k; camera.position.z = fp.z + dz * k; } else camera.position.addScaledVector(s, MIN);
    }
    cam.look.lerp(tB, smoothK(7, dt));
    camera.lookAt(cam.look);
  } else {
    fov = 50;
    controls.target.lerp(tA.copy(fp).setY(1.4), smoothK(3, dt));
    controls.update();
  }
  if (D.shake > 0) {
    camera.position.x += (Math.random() - 0.5) * D.shake;
    camera.position.y += (Math.random() - 0.5) * D.shake;
    D.shake = Math.max(0, D.shake - dt * 1.9);
  }
  cam.fov = damp(cam.fov, fov, 6, dt);
  if (Math.abs(camera.fov - cam.fov) > 0.01) { camera.fov = cam.fov; camera.updateProjectionMatrix(); }
}

// arrastar para girar a câmera de jogo (igual ao mouse do jogo)
let drag = null;
canvas.addEventListener("pointerdown", (e) => { if (cam.mode === "game") drag = { x: e.clientX, y: e.clientY }; });
addEventListener("pointerup", () => (drag = null));
addEventListener("pointermove", (e) => {
  if (!drag) return;
  cam.pitch = clamp(cam.pitch - (e.clientY - drag.y) * 0.004, -0.45, 1.35);
  drag = { x: e.clientX, y: e.clientY };
});

// ───────────────────────── loop ─────────────────────────
let last = performance.now(), fpsAcc = 0, fpsN = 0, fpsShown = 0, autoQ = { t: 0, n: 0, done: !!qs.get("q") };
function frame(now) {
  const realDt = Math.min(0.05, (now - last) / 1000);
  last = now;
  D.timeScale = damp(D.timeScale, D.tsTarget, D.tsTarget < D.timeScale ? 40 : 5, realDt);
  const dt = realDt * D.timeScale;
  D.dt = dt; D.realDt = realDt; D.time += dt; D.clock += dt;
  U.uTime.value = D.time;

  stepTasks();
  if (!D.tasks.length) startPlay(D.demo ? "demo" : D.playName);
  keeperTrack(dt);
  for (const c of chars) {
    locomote(c, dt);
    c.root.rotation.y = c.yaw + c.yawOffset;
    updateAnim(c, dt, D.time);
    c.uniforms.uTime.value = D.time;
    c.root.updateMatrixWorld(true);
  }
  if (D.owner && ball.mode === "held" && !D.owner.busy) dribbleBall(D.owner, dt);
  ball.update(dt);
  ball.U.uTime.value = D.time;
  U.uBall.value.copy(ball.pos); U.uPlayer.value.copy(P.root.position);

  // rastros nos pés durante dribles
  for (let i = 0; i < 2; i++) if (fx.footTrail[i].active) fx.footTrail[i].push(P.footWorld(i, tmpC));
  // energia nos pés na arrancada
  if (P.speed > 6.5 && Math.random() < 0.35) {
    P.footWorld(Math.random() < 0.5 ? 0 : 1, tmpC);
    fx.parts.emit(tmpC, V3(rand(-0.4, 0.4), rand(0.2, 0.8), rand(-0.4, 0.4)), energy().multiplyScalar(1.6), 0.09, 0.35, 2, -1);
  }
  fx.parts.update(dt); fx.rings.update(dt);
  fx.ballTrail.update(dt, camera, D.time); fx.footTrail.forEach((t) => t.update(dt, camera, D.time));
  ghosts.update(dt, D.time); fx.lights.update(dt);
  fx.bolts.update(dt, D.phase === "charge" && D.charge > 0.25, P.chestWorld(tmpC), 2.6);
  fx.rune.material.uniforms.uTime.value = D.time;

  // estado do estádio
  D.goalFlash = Math.max(0, D.goalFlash - realDt * 0.28);
  D.excite = damp(D.excite, 0.15, 0.35, realDt);
  U.uGoal.value = D.goalFlash;
  arena.crowd.userData.u.uExcite.value = D.excite;
  arena.crowd.userData.u.uWave.value = D.playName === "pass" ? 0.8 : 0.0;
  arena.phones.material.uniforms.uExcite.value = D.excite;
  const mm = Math.floor(D.clock / 60), ss = Math.floor(D.clock % 60);
  const clock = `1T ${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  $("#clk").textContent = clock;
  arena.board.draw({ a: TEAMS[team].name, b: TEAMS[rivalOf(team)].name, ca: TEAMS[team].css, cb: TEAMS[rivalOf(team)].css,
    sa: D.score[0], sb: D.score[1], clock: clock.slice(3), banner: D.banner });

  updateCamera(realDt);
  // quem fica colado na lente some (como nos jogos de terceira pessoa); o jogador focado nunca
  const foc = D.focusChar || P;
  for (const c of chars) {
    if (c === foc) { c.root.visible = true; continue; }
    c.chestWorld(tmpC);
    const d = tmpC.distanceTo(camera.position);
    c.root.visible = c.root.visible ? d > 1.7 : d > 2.2;      // histerese para não piscar
  }
  // pós: decaimento dos efeitos de tela
  D.punch = Math.max(0, D.punch - realDt * 2.2); D.aberr = Math.max(0, D.aberr - realDt * 1.6); D.flash = Math.max(0, D.flash - realDt * 2.5);
  post.U.uPunch.value = D.punch; post.U.uAberr.value = D.aberr + D.charge * 0.2; post.U.uFlash.value = D.flash; post.U.uTime.value = now / 1000;
  post.U.uFlashColor.value.copy(energy()).lerp(new THREE.Color(1, 1, 1), 0.6);
  const px = renderer.domElement.height / (2 * Math.tan((camera.fov * Math.PI) / 360));
  fx.parts.mat.uniforms.uPx.value = px; arena.phones.material.uniforms.uPx.value = px;

  renderer.info.reset();
  post.render();

  // estatísticas e qualidade automática
  fpsAcc += realDt; fpsN++;
  if (fpsAcc > 0.5) {
    fpsShown = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0;
    const inf = renderer.info.render;
    $("#stats").textContent = `${fpsShown.toFixed(0)} fps · ${inf.calls} draws · ${(inf.triangles / 1000).toFixed(0)}k tris · ${["Baixo", "Médio", "Alto", "Ultra"][post.quality]}`;
    if (!autoQ.done) {
      autoQ.t += 0.5; autoQ.n += fpsShown;
      if (autoQ.t >= 4) {
        autoQ.done = true;
        const avg = autoQ.n / 8;
        if (avg < 24 && post.quality > 0) applyQuality(Math.max(0, post.quality - 2));
        else if (avg < 38 && post.quality > 0) applyQuality(post.quality - 1);
      }
    }
  }
  requestAnimationFrame(frame);
}

function applyQuality(q) {
  post.setQuality(q);
  const size = [1024, 2048, 4096, 4096][q];
  if (key.shadow.mapSize.x !== size) { key.shadow.mapSize.set(size, size); key.shadow.map?.dispose(); key.shadow.map = null; }
  const n = arena.crowd.userData.positions.length / 5;
  arena.crowd.count = q === 0 ? Math.floor(n * 0.4) : n;
  markQuality();
}
function markQuality() { document.querySelectorAll("#quality button").forEach((b) => b.classList.toggle("on", Number(b.dataset.q) === post.quality)); }

// ───────────────────────── UI ─────────────────────────
document.querySelectorAll("#actions button").forEach((b) => b.addEventListener("click", () => startPlay(b.dataset.play)));
document.querySelectorAll("#cams button").forEach((b) => b.addEventListener("click", () => setCam(b.dataset.cam)));
document.querySelectorAll("#teams button").forEach((b) => b.addEventListener("click", () => setTeam(b.dataset.team)));
document.querySelectorAll("#quality button").forEach((b) => b.addEventListener("click", () => { autoQ.done = true; applyQuality(Number(b.dataset.q)); }));
const PLAY_KEYS = { 1: "shot", 2: "pass", 3: "elastico", 4: "chapeu", 5: "roleta", 6: "super" };
addEventListener("keydown", (e) => {
  if (PLAY_KEYS[e.key]) startPlay(PLAY_KEYS[e.key]);
  else if (e.code === "Space") { e.preventDefault(); startPlay("super"); }
  else if (e.key === "d" || e.key === "D") startPlay("demo");
  else if (e.key === "c" || e.key === "C") { const L = ["game", "tv", "cine", "free"]; setCam(L[(L.indexOf(cam.mode) + 1) % 4]); }
  else if (e.key === "t" || e.key === "T") { const L = ["neon", "magma", "volt"]; setTeam(L[(L.indexOf(team) + 1) % 3]); }
  else if (e.key === "q" || e.key === "Q") { autoQ.done = true; applyQuality((post.quality + 1) % 4); }
  else if (e.key === "h" || e.key === "H") document.querySelectorAll(".hud").forEach((el) => (el.style.visibility = el.style.visibility === "hidden" ? "" : "hidden"));
});
addEventListener("resize", () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); post.resize(); });

// gancho para testes automatizados (Chrome headless)
window.CF = { D, cam, setCam, startPlay, setTeam, applyQuality, get P() { return P; }, get ball() { return ball; }, camera, renderer };

boot().catch((err) => {
  console.error(err);
  $("#ldmsg").textContent = "erro ao carregar: " + err.message;
});
