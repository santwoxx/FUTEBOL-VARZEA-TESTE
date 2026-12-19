// Prévia dos atletas anime-ciborgue: uma "tela de seleção" para aprovar o visual
// antes de os personagens entrarem no jogo. Usa os mesmos módulos que o jogo vai
// usar: visual/anime.js (personagem e shader), visual/moves.js (jogadas) e
// visual/post.js (pós-processamento AgX + bloom do visual futurista).
import * as THREE from "three";
import { GLSL_NOISE, TEAMS, clamp, damp } from "../../visual/common.js";
import { ANIME_LIGHT, createAnime, loadAnimeAsset, loadRoster, setOutlinePixels } from "../../visual/anime.js";
import { play, updateAnim } from "../../visual/moves.js";
import { createPost } from "../../visual/post.js";

const Q = new URLSearchParams(location.search);
const $ = (s) => document.querySelector(s);

const TRAITS = {
  kaito: [["Cabelo", "Liso, franja varrida"], ["Cibernética", "Braço direito e ombreira"], ["Olhos", "Âmbar"], ["Energia", "Ciano"]],
  yuna: [["Cabelo", "Liso, rabo de cavalo alto"], ["Cibernética", "Pernas biônicas"], ["Olhos", "Magenta"], ["Energia", "Rosa"]],
  ryo: [["Cabelo", "Liso, repartido no meio"], ["Cibernética", "Meia máscara, olho óptico, braço esquerdo"], ["Olhos", "Dourado / óptico"], ["Energia", "Vermelho"]],
  mika: [["Cabelo", "Chanel reto"], ["Cibernética", "Androide: antebraços e linhas no rosto"], ["Olhos", "Ciano luminoso"], ["Energia", "Ciano"]],
};

// ───────────────────────── render ─────────────────────────
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance" });
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.5));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 1.0;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x04050a);
scene.fog = new THREE.FogExp2(0x060812, 0.022);
const camera = new THREE.PerspectiveCamera(30, innerWidth / innerHeight, 0.1, 200);
camera.position.set(0, 2.4, 12);
const post = createPost(renderer, scene, camera, { gtao: false });
post.configure({ gtao: false, aa: "smaa", bloom: 0.62 });
post.U.uVig.value = 0.62;
post.U.uGrain.value = 0.018;
post.syncSize();

// ───────────────────────── palco ─────────────────────────
const STAGE = { uTime: { value: 0 }, uSel: { value: new THREE.Vector3(0, 0, 99) }, uAc: { value: new THREE.Color(0x2ad4ff) } };
const fogU = () => THREE.UniformsUtils.merge([THREE.UniformsLib.fog]);
const VWP = /* glsl */`
  #include <fog_pars_vertex>
  varying vec3 vWP; varying vec3 vLP;
  void main(){ vLP = position; vec4 wp = modelMatrix * vec4(position, 1.0); vWP = wp.xyz;
    vec4 mvPosition = viewMatrix * wp; gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }`;
function stageMat(frag, extra = {}, opts = {}) {
  const m = new THREE.ShaderMaterial({
    uniforms: { ...fogU(), ...extra }, vertexShader: VWP, fog: true, ...opts,
    fragmentShader: `#include <common>\n#include <fog_pars_fragment>\nuniform float uTime; uniform vec3 uSel, uAc;\nvarying vec3 vWP; varying vec3 vLP;\n${GLSL_NOISE}\n${frag}`,
  });
  Object.assign(m.uniforms, STAGE, extra);
  return m;
}
const FOG_END = "#include <tonemapping_fragment>\n#include <colorspace_fragment>\n#include <fog_fragment>";

const floor = new THREE.Mesh(new THREE.CircleGeometry(44, 120), stageMat(/* glsl */`
  void main(){
    vec2 p = vWP.xz;
    float r = length(p - vec2(0.0, -0.6));
    vec3 h = hexCell(p * 0.85);
    float edge = smoothstep(0.455, 0.5, h.x);
    float fade = smoothstep(18.0, 1.5, r);
    float wave = 0.5 + 0.5 * sin(uTime * 1.1 - r * 0.75);
    float spark = step(0.985, hash12(h.yz + floor(uTime * 0.7)));
    vec3 c = vec3(0.008, 0.010, 0.018) + vec3(0.025, 0.035, 0.07) * smoothstep(9.0, 0.0, r);
    c += vec3(0.08, 0.28, 0.75) * edge * fade * (0.08 + 0.22 * wave + spark * 0.8);
    float ds = length(p - uSel.xz);
    c += uAc * smoothstep(2.6, 0.2, ds) * 0.16 + uAc * edge * smoothstep(3.0, 0.8, ds) * 0.5;
    gl_FragColor = vec4(c, 1.0);
    ${FOG_END}
  }`));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);

const sky = new THREE.Mesh(new THREE.CylinderGeometry(36, 36, 60, 96, 1, true), stageMat(/* glsl */`
  void main(){
    vec3 d = normalize(vWP - vec3(0.0, 2.0, 0.0));
    float y = d.y;
    vec3 c = mix(vec3(0.016, 0.020, 0.045), vec3(0.002, 0.002, 0.006), smoothstep(-0.05, 0.55, y));
    float a = atan(d.x, d.z);
    float bars = smoothstep(0.992, 1.0, sin(a * 22.0 + 0.3)) * smoothstep(0.42, 0.02, y) * smoothstep(-0.12, 0.02, y);
    float pulse = 0.6 + 0.4 * sin(uTime * 0.8 + a * 3.0);
    c += vec3(0.10, 0.36, 1.0) * bars * 0.55 * pulse;
    c += vec3(0.05, 0.09, 0.24) * smoothstep(0.22, 0.0, abs(y - 0.02));
    float grid = smoothstep(0.96, 1.0, sin(y * 120.0)) * smoothstep(0.5, 0.1, y) * 0.04;
    c += vec3(0.2, 0.4, 1.0) * grid;
    gl_FragColor = vec4(c, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`, {}, { side: THREE.BackSide, fog: false }));
sky.position.y = 14;
scene.add(sky);

// partículas subindo devagar
{
  const N = 420, pos = new Float32Array(N * 3), sd = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    pos[i * 3] = (Math.random() - 0.5) * 26; pos[i * 3 + 1] = Math.random() * 9; pos[i * 3 + 2] = -14 + Math.random() * 16;
    sd[i] = Math.random();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("aSeed", new THREE.BufferAttribute(sd, 1));
  const m = new THREE.ShaderMaterial({
    uniforms: { uTime: STAGE.uTime }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */`attribute float aSeed; uniform float uTime; varying float vA;
      void main(){ vec3 p = position; p.y = mod(p.y + uTime * (0.15 + aSeed * 0.25), 9.0);
        p.x += sin(uTime * 0.3 + aSeed * 30.0) * 0.4;
        vec4 mv = modelViewMatrix * vec4(p, 1.0); gl_Position = projectionMatrix * mv;
        gl_PointSize = (2.0 + aSeed * 3.0) * 18.0 / max(1.0, -mv.z);
        vA = smoothstep(0.0, 1.5, p.y) * smoothstep(9.0, 6.5, p.y) * (0.25 + 0.5 * aSeed); }`,
    fragmentShader: /* glsl */`varying float vA; void main(){ float d = length(gl_PointCoord - 0.5);
      gl_FragColor = vec4(vec3(0.45, 0.75, 1.0) * smoothstep(0.5, 0.0, d) * vA, 1.0); }`,
  });
  scene.add(new THREE.Points(g, m));
}

function pedestal(color) {
  const grp = new THREE.Group();
  const U = { uCol: { value: new THREE.Color(color) }, uOn: { value: 0 } };
  const m = stageMat(/* glsl */`
    uniform vec3 uCol; uniform float uOn;
    void main(){
      float a = atan(vLP.x, vLP.z);
      float sec = mod(a + 0.5235988, 1.0471976) - 0.5235988;
      float hd = length(vLP.xz) * cos(sec);
      vec3 c;
      if (vLP.y > 0.11) {
        vec3 h = hexCell(vLP.xz * 5.0);
        c = vec3(0.020, 0.024, 0.034) + vec3(0.03) * smoothstep(0.46, 0.5, h.x);
        float ring = smoothstep(0.015, 0.0, abs(hd - 0.80)) ;
        float rim = smoothstep(0.80, 0.86, hd);
        c += uCol * (ring * (1.2 + 2.0 * uOn) + rim * 0.25);
        c += uCol * smoothstep(0.7, 0.0, hd) * 0.05 * (1.0 + uOn);
      } else {
        float t = (vLP.y + 0.12) / 0.24;
        c = mix(vec3(0.006, 0.007, 0.012), vec3(0.03, 0.035, 0.05), t);
        c += uCol * smoothstep(0.012, 0.0, abs(t - 0.78)) * (1.0 + 2.5 * uOn);
        c += uCol * smoothstep(0.35, 0.0, t) * 0.08;
      }
      gl_FragColor = vec4(c, 1.0);
      ${FOG_END}
    }`, U);
  const top = new THREE.Mesh(new THREE.CylinderGeometry(0.92, 1.0, 0.24, 6, 1), m);
  top.position.y = 0.12;
  grp.add(top);
  // anel holográfico girando em volta dos pés
  const ringMat = new THREE.ShaderMaterial({
    uniforms: { uTime: STAGE.uTime, uCol: U.uCol, uOn: U.uOn }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }",
    fragmentShader: /* glsl */`uniform float uTime, uOn; uniform vec3 uCol; varying vec2 vUv;
      void main(){ vec2 p = vUv - 0.5; float r = length(p) * 2.0; float a = atan(p.y, p.x);
        float band = smoothstep(0.03, 0.0, abs(r - 0.78)) + smoothstep(0.015, 0.0, abs(r - 0.92)) * 0.6;
        float dash = step(0.5, fract(a * 6.0 / 6.2831 * 4.0 + uTime * 0.25));
        float k = band * mix(1.0, dash, 0.6) * (0.15 + 0.85 * uOn);
        gl_FragColor = vec4(uCol * k * 1.6, 1.0); }`,
  });
  const ring = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 2.6), ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.245;
  grp.add(ring);
  grp.userData = { U, ring };
  return grp;
}

// ───────────────────────── estado ─────────────────────────
const S = {
  chars: [], roster: [], sel: 0, view: Q.get("cam") === "todos" ? "todos" : "foco", team: Q.get("time") || "neon",
  spin: false, T: 0, camPos: new THREE.Vector3(0, 2.4, 12), camTgt: new THREE.Vector3(0, 1.4, 0),
  tgtPos: new THREE.Vector3(), tgtTgt: new THREE.Vector3(), drag: null, superT: -1, timers: [],
};
const SLOTS = [-2.95, -0.98, 0.98, 2.95].map((x) => new THREE.Vector3(x, 0.24, -0.22 * x * x));

function setCamTargets() {
  if (S.view === "todos") {
    S.tgtPos.set(0, 2.5, 12.4);
    S.tgtTgt.set(0, 1.42, -0.9);
  } else {
    const c = S.chars[S.sel];
    const p = c.root.position;
    S.tgtPos.set(p.x + 1.55, 2.05, p.z + 4.75);
    S.tgtTgt.set(p.x - 0.12, 1.62, p.z);
  }
}

function hexToCss(c) { return "#" + new THREE.Color(c).getHexString(); }

function select(i) {
  S.sel = (i + S.chars.length) % S.chars.length;
  const c = S.chars[S.sel];
  const e = c.entry;
  document.documentElement.style.setProperty("--ac", e.colors.accent);
  $("#iRole").textContent = e.role;
  $("#iName").textContent = e.name;
  $("#iTitle").textContent = e.title;
  $("#iBio").textContent = e.bio;
  $("#iStats").innerHTML = (TRAITS[e.id] || []).map(([k, v]) => `<span>${k}</span><b style="font-weight:600;color:#dfe6f2">${v}</b>`).join("");
  document.querySelectorAll(".card").forEach((el, k) => el.classList.toggle("on", k === S.sel));
  STAGE.uAc.value.set(e.colors.accent);
  STAGE.uSel.value.copy(c.root.position);
  S.chars.forEach((o, k) => { o.ped.userData.U.uOn.value = k === S.sel ? 1 : 0; });
  if (S.view === "todos") S.view = "foco";
  setCamTargets();
  document.body.classList.toggle("close", S.view === "foco");
  marcarBotoes();
}

function marcarBotoes() {
  document.querySelectorAll("[data-team]").forEach((b) => b.classList.toggle("on", b.dataset.team === S.team));
  document.querySelector('[data-cam="todos"]').classList.toggle("on", S.view === "todos");
  document.querySelector('[data-cam="girar"]').classList.toggle("on", S.spin);
}

function alvos() { return S.view === "todos" ? S.chars : [S.chars[S.sel]]; }

function later(ms, fn) { S.timers.push(setTimeout(fn, ms)); }

function act(name) {
  S.timers.forEach(clearTimeout); S.timers = [];
  alvos().forEach((c, k) => later(k * 110, () => {
    c.speed = 0;
    c.aura[0].visible = false;
    c.uniforms.uPower.value = 0;
    if (name === "idle") play(c, "idle");
    else if (name === "run") { c.speed = 9.5; play(c, "run"); }
    else if (name === "cheer") { play(c, "cheer"); later(2600, () => play(c, "idle")); }
    else if (name === "super") superKick(c);
    else play(c, name, { next: "idle" });
  }));
  document.querySelectorAll("[data-act]").forEach((b) => b.classList.toggle("on", b.dataset.act === name));
  later(1800, () => document.querySelectorAll("[data-act]").forEach((b) => b.classList.remove("on")));
}

function superKick(c) {
  play(c, "charge", { level: 0 });
  c.aura[0].visible = true;
  c.superT0 = S.T;
  later(1150, () => {
    play(c, "superKick", { next: "idle", on: { contact: () => {
      post.U.uPunch.value = 1; post.U.uAberr.value = 1; post.U.uFlash.value = 0.18;
      post.U.uFlashColor.value.set(c.entry.colors.accent);
      c.uniforms.uFlash.value = 1;
    } } });
    later(1300, () => { c.aura[0].visible = false; c.uniforms.uPower.value = 0; c.superT0 = null; });
  });
}

function setTeam(t) {
  S.team = t;
  S.chars.forEach((c) => c.setTeam(t));
  marcarBotoes();
}

// ───────────────────────── carga ─────────────────────────
async function init() {
  const mgr = new THREE.LoadingManager();
  mgr.onProgress = (_u, a, b) => { $("#loadBar").style.width = `${Math.round((a / Math.max(1, b)) * 100)}%`; };
  S.roster = await loadRoster();
  const assets = await Promise.all(S.roster.map((e) => loadAnimeAsset(e.id, mgr)));
  assets.forEach((asset, i) => {
    const e = S.roster[i];
    const c = createAnime(asset, e, S.team, { foot: i % 2 ? -1 : 1 });
    c.foot = 1;
    const slot = SLOTS[i] || new THREE.Vector3(i * 2, 0.24, 0);
    c.root.position.copy(slot);
    c.yaw = c.root.rotation.y = -slot.x * 0.06;
    c.phase = i * 1.7;
    scene.add(c.root);
    const ped = pedestal(e.colors.accent);
    ped.position.set(slot.x, 0, slot.z);
    scene.add(ped);
    c.ped = ped;
    play(c, "idle");
    const tag = document.createElement("div");
    tag.className = "tag";
    tag.style.setProperty("--c", e.colors.accent);
    tag.innerHTML = `${e.name}<i></i>`;
    document.body.appendChild(tag);
    c.tag = tag;
    S.chars.push(c);
    const card = document.createElement("div");
    card.className = "card";
    card.style.setProperty("--c", e.colors.accent);
    card.innerHTML = `<em>0${i + 1}</em><b>${e.name}</b><span>${e.role}</span>`;
    card.onclick = () => select(i);
    $("#roster").appendChild(card);
  });
  const ini = S.roster.findIndex((e) => e.id === Q.get("p"));
  select(ini >= 0 ? ini : 0);
  if (Q.get("cam") === "todos") { S.view = "todos"; setCamTargets(); document.body.classList.remove("close"); marcarBotoes(); }
  camera.position.copy(S.tgtPos); S.camTgt.copy(S.tgtTgt);
  try { renderer.compile(scene, camera); } catch (e) { /* segue */ }
  $("#load").classList.add("fora");
  window.cfPrevia = { S, act, select, setTeam, post, scene, camera };
  if (Q.get("act")) setTimeout(() => act(Q.get("act")), 600);
}

// ───────────────────────── entrada ─────────────────────────
document.querySelectorAll("[data-act]").forEach((b) => (b.onclick = () => act(b.dataset.act)));
document.querySelectorAll("[data-team]").forEach((b) => (b.onclick = () => setTeam(b.dataset.team)));
document.querySelector('[data-cam="todos"]').onclick = () => {
  S.view = S.view === "todos" ? "foco" : "todos"; setCamTargets();
  document.body.classList.toggle("close", S.view === "foco"); marcarBotoes();
};
document.querySelector('[data-cam="girar"]').onclick = () => { S.spin = !S.spin; marcarBotoes(); };
addEventListener("keydown", (ev) => {
  const k = ev.key.toLowerCase();
  if (k >= "1" && k <= "9") select(Number(k) - 1);
  else if (k === "arrowright") select(S.sel + 1);
  else if (k === "arrowleft") select(S.sel - 1);
  else if (k === " ") { ev.preventDefault(); act("kick"); }
  else if (k === "q") act("idle");
  else if (k === "w") act("run");
  else if (k === "e") act("elastico");
  else if (k === "r") act("roleta");
  else if (k === "s") act("super");
  else if (k === "c") act("cheer");
  else if (k === "g") { S.spin = !S.spin; marcarBotoes(); }
  else if (k === "t") { const ts = ["neon", "magma", "volt"]; setTeam(ts[(ts.indexOf(S.team) + 1) % ts.length]); }
  else if (k === "h") document.body.classList.toggle("hideui");
});
renderer.domElement.addEventListener("pointerdown", (e) => { S.drag = { x: e.clientX }; renderer.domElement.setPointerCapture(e.pointerId); });
renderer.domElement.addEventListener("pointermove", (e) => {
  if (!S.drag || !S.chars.length) return;
  const dx = e.clientX - S.drag.x; S.drag.x = e.clientX;
  alvos().forEach((c) => { c.yaw += dx * 0.012; });
});
renderer.domElement.addEventListener("pointerup", () => { S.drag = null; });
addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight); post.syncSize();
  setOutlinePixels(camera, innerHeight, 1.6);
});
setOutlinePixels(camera, innerHeight, 1.6);

// ───────────────────────── laço ─────────────────────────
const clock = new THREE.Clock();
const v = new THREE.Vector3();
function loop() {
  requestAnimationFrame(loop);
  const dt = Math.min(0.05, clock.getDelta());
  S.T += dt;
  STAGE.uTime.value = S.T;
  ANIME_LIGHT.uTime.value = S.T;
  for (const c of S.chars) {
    if (S.spin && (S.view === "todos" || c === S.chars[S.sel])) c.yaw += dt * 0.7;
    c.root.rotation.y = c.yaw;
    if (c.superT0 != null) {
      const lv = clamp((S.T - c.superT0) / 1.1, 0, 1);
      if (c.anim.state === "charge") c.anim.opt.level = lv;
      c.uniforms.uPower.value = lv;
      const u = c.aura[0].material.userData.u;
      u.uOpacity.value = 0.35 + lv * 0.65; u.uInflate.value = 0.018 + lv * 0.02; u.uTime.value = S.T;
    }
    c.uniforms.uFlash.value = Math.max(0, c.uniforms.uFlash.value - dt * 2.5);
    updateAnim(c, dt, S.T + c.phase);
    c.ped.userData.ring.rotation.z += dt * 0.25;
    if (c.tag) {
      c.head.getWorldPosition(v); v.y += 0.55; v.project(camera);
      c.tag.style.left = `${(v.x * 0.5 + 0.5) * innerWidth}px`;
      c.tag.style.top = `${(-v.y * 0.5 + 0.5) * innerHeight}px`;
    }
  }
  for (const k of ["uPunch", "uAberr", "uFlash"]) post.U[k].value = Math.max(0, post.U[k].value - dt * (k === "uFlash" ? 1.2 : 2.6));
  post.U.uTime.value = S.T;
  if (S.chars.length) {
    S.camPos.set(damp(camera.position.x, S.tgtPos.x, 3.2, dt), damp(camera.position.y, S.tgtPos.y, 3.2, dt), damp(camera.position.z, S.tgtPos.z, 3.2, dt));
    camera.position.copy(S.camPos);
    S.camTgt.set(damp(S.camTgt.x, S.tgtTgt.x, 3.6, dt), damp(S.camTgt.y, S.tgtTgt.y, 3.6, dt), damp(S.camTgt.z, S.tgtTgt.z, 3.6, dt));
    // respiração de câmera de cinema
    camera.lookAt(S.camTgt.x + Math.sin(S.T * 0.35) * 0.04, S.camTgt.y + Math.sin(S.T * 0.5) * 0.03, S.camTgt.z);
  }
  post.render();
}
init().catch((e) => { console.error(e); $("#load .t").textContent = "Erro ao carregar: " + e.message; });
loop();
