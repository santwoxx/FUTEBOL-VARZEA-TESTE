// Arena 2077: carrega o GLB do Blender e troca cada material FX_* pelo
// shader vivo correspondente. Também monta torcida, céu e luzes do estádio.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { GLSL_NOISE, FIELD } from "./common.js";

const BASE = new URL("../assets/visual/arena/", import.meta.url).href;
const FOG_V = "#include <fog_pars_vertex>";
const FOG_F = "#include <fog_pars_fragment>";

// Vértice padrão: uv, posição de mundo, normal de mundo, vetor de visão, névoa.
const VS = /* glsl */`
  varying vec2 vUv; varying vec3 vWP; varying vec3 vWN; varying vec3 vView;
  ${FOG_V}
  void main(){
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWP = wp.xyz; vWN = normalize(mat3(modelMatrix) * normal); vView = cameraPosition - wp.xyz;
    vec4 mvPosition = viewMatrix * wp;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }`;
const FS_HEAD = /* glsl */`
  varying vec2 vUv; varying vec3 vWP; varying vec3 vWN; varying vec3 vView;
  uniform float uTime, uGoal; uniform vec3 uEnergy, uRival;
  ${GLSL_NOISE}
  ${FOG_F}
`;

// ───────────────────────── canvas: anúncios e placar ─────────────────────────
function adsCanvas() {
  const W = 4096, RH = 128, rows = 5;
  const c = document.createElement("canvas"); c.width = W; c.height = RH * rows;
  const g = c.getContext("2d");
  const row = (i, bg, draw) => { g.save(); g.translate(0, i * RH); g.fillStyle = bg; g.fillRect(0, 0, W, RH); draw(); g.restore(); };
  const txt = (s, x, size, fill, glow, font = "900 italic") => {
    g.font = `${font} ${size}px "Segoe UI", Arial, sans-serif`; g.textBaseline = "middle";
    g.shadowColor = glow; g.shadowBlur = 24; g.fillStyle = fill; g.fillText(s, x, RH / 2 + 4); g.shadowBlur = 0;
  };
  // 0: marca
  row(0, "#020611", () => {
    const gr = g.createLinearGradient(0, 0, W, 0); gr.addColorStop(0, "#04122e"); gr.addColorStop(0.5, "#0a3a8c"); gr.addColorStop(1, "#04122e");
    g.fillStyle = gr; g.fillRect(0, 10, W, RH - 20);
    for (let x = 0; x < W; x += 2048) { txt("CREATIVE FOOTBALL", x + 120, 92, "#ffffff", "#3fb6ff"); for (let k = 0; k < 6; k++) txt("›", x + 1500 + k * 70, 110, "#7fd3ff", "#3fb6ff", "900"); }
  });
  // 1: arena
  row(1, "#00070a", () => {
    g.strokeStyle = "rgba(0,255,220,.25)"; g.lineWidth = 3;
    for (let x = 0; x < W; x += 60) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 40, RH); g.stroke(); }
    for (let x = 0; x < W; x += 2048) txt("ARENA 2077", x + 200, 86, "#9ffff0", "#00ffd5");
  });
  // 2: torneio
  row(2, "#14000c", () => {
    const gr = g.createLinearGradient(0, 0, 0, RH); gr.addColorStop(0, "#ff2d95"); gr.addColorStop(1, "#ff7a00");
    for (let x = 0; x < W; x += 2048) { txt("COPA 2077", x + 80, 96, gr, "#ff2d95"); txt("FUTEBOL DO FUTURO", x + 1000, 64, "#ffd9ef", "#ff2d95", "800"); }
  });
  // 3: super chute
  row(3, "#0b0b00", () => {
    for (let x = 0; x < W; x += 2048) { txt("SUPER CHUTE", x + 100, 90, "#f6ff3a", "#e1ff00"); txt("SEGURA · CARREGA · SOLTA", x + 1050, 56, "#fffbd0", "#e1ff00", "700"); }
  });
  // 4: GOL
  row(4, "#ffffff", () => {
    g.fillStyle = "#000"; g.fillRect(0, 8, W, RH - 16);
    for (let x = 0; x < W; x += 1024) txt("GOOOOOL!", x + 80, 104, "#ffffff", "#ffffff");
  });
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.wrapS = THREE.RepeatWrapping; t.anisotropy = 8;
  return t;
}

function glassCanvas() {
  const c = document.createElement("canvas"); c.width = 256; c.height = 256;
  const g = c.getContext("2d");
  const gr = g.createLinearGradient(0, 0, 0, 256); gr.addColorStop(0, "#3a2414"); gr.addColorStop(0.6, "#ffb36b"); gr.addColorStop(1, "#5a3218");
  g.fillStyle = gr; g.fillRect(0, 0, 256, 256);
  g.fillStyle = "rgba(0,0,0,.55)";
  for (let i = 0; i < 5; i++) { const x = 20 + Math.random() * 200, h = 60 + Math.random() * 50; g.beginPath(); g.ellipse(x, 256 - h, 14, 16, 0, 0, Math.PI * 2); g.fill(); g.fillRect(x - 20, 256 - h + 12, 40, h); }
  g.fillStyle = "#0a0a0c"; g.fillRect(0, 0, 256, 10); g.fillRect(0, 246, 256, 10); g.fillRect(0, 0, 8, 256); g.fillRect(124, 0, 8, 256);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

export class Scoreboard {
  constructor() {
    this.c = document.createElement("canvas"); this.c.width = 1024; this.c.height = 512;
    this.g = this.c.getContext("2d");
    this.tex = new THREE.CanvasTexture(this.c); this.tex.colorSpace = THREE.SRGBColorSpace; this.tex.anisotropy = 4;
    this.key = "";
  }
  draw({ a = "NEON", b = "MAGMA", ca = "#1a8cff", cb = "#ff3b1f", sa = 0, sb = 0, clock = "00:00", banner = "" }) {
    const key = [a, b, sa, sb, clock, banner, ca, cb].join("|");
    if (key === this.key) return; this.key = key;
    const g = this.g, W = 1024, H = 512;
    g.fillStyle = "#01040b"; g.fillRect(0, 0, W, H);
    g.strokeStyle = "rgba(120,200,255,.35)"; g.lineWidth = 6; g.strokeRect(10, 10, W - 20, H - 20);
    g.font = '800 34px "Segoe UI", Arial'; g.fillStyle = "#8fd8ff"; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText("CREATIVE FOOTBALL · ARENA 2077", W / 2, 54);
    if (banner) {
      g.font = '900 italic 200px "Segoe UI", Arial'; g.fillStyle = "#fff"; g.shadowColor = ca; g.shadowBlur = 40;
      g.fillText(banner, W / 2, 285); g.shadowBlur = 0;
    } else {
      const blk = (x, col, name) => { g.fillStyle = col; g.fillRect(x - 170, 120, 340, 16); g.font = '900 60px "Segoe UI", Arial'; g.fillStyle = "#fff"; g.fillText(name, x, 180); };
      blk(250, ca, a); blk(W - 250, cb, b);
      g.font = '900 190px "Segoe UI", Arial'; g.fillStyle = "#fff";
      g.fillText(String(sa), 250, 330); g.fillText(String(sb), W - 250, 330);
      g.font = '700 70px "Segoe UI", Arial'; g.fillStyle = "#9fb4d8"; g.fillText(":", W / 2, 320);
    }
    g.font = '700 46px ui-monospace, Consolas, monospace'; g.fillStyle = "#e7f3ff"; g.fillText(clock, W / 2, 450);
    this.tex.needsUpdate = true;
  }
}

// ───────────────────────── torcida ─────────────────────────
function personGeometry() {
  const parts = [];
  const box = (w, h, d, x, y, z, part) => {
    const b = new THREE.BoxGeometry(w, h, d); b.translate(x, y, z);
    const n = b.attributes.position.count; b.setAttribute("part", new THREE.BufferAttribute(new Float32Array(n).fill(part), 1));
    parts.push(b);
  };
  box(0.44, 0.92, 0.3, 0, 0.46, 0, 4);         // pernas
  box(0.56, 0.7, 0.32, 0, 1.27, 0, 0);         // tronco (cor da camisa)
  box(0.26, 0.3, 0.28, 0, 1.8, 0.01, 1);       // cabeça
  box(0.15, 0.66, 0.15, -0.36, 1.25, 0, 2);    // braço esq.
  box(0.15, 0.66, 0.15, 0.36, 1.25, 0, 3);     // braço dir.
  // mescla manual (sem depender de BufferGeometryUtils)
  const g = new THREE.BufferGeometry();
  const P = [], N = [], A = [], I = []; let off = 0;
  for (const p of parts) {
    P.push(...p.attributes.position.array); N.push(...p.attributes.normal.array); A.push(...p.attributes.part.array);
    for (const k of p.index.array) I.push(k + off); off += p.attributes.position.count;
  }
  g.setAttribute("position", new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute("normal", new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute("part", new THREE.Float32BufferAttribute(A, 1));
  g.setIndex(I);
  return g;
}

// A torcida é dividida em fatias do estádio (em ângulo, a partir do centro do
// campo). Cada fatia é um InstancedMesh com a própria esfera envolvente, e o
// three.js deixa de desenhar as que estão fora da câmera — a que fica atrás do
// jogador, por exemplo. Inteira num objeto só, eram ~500 mil triângulos por
// quadro, metade deles de costas para a câmera. O desenho é o mesmo.
const SETORES_TORCIDA = 12;
// Folga da esfera envolvente: o pulo e os braços levantados saem da pose parada.
const FOLGA_ANIMACAO = 2.0;

function buildCrowd(buf, U) {
  const data = new Float32Array(buf);
  const n = data.length / 5;
  const base = personGeometry();
  const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const cu = { uTime: U.uTime, uExcite: { value: 0.15 }, uWave: { value: 0 } };
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, cu);
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", `#include <common>
        attribute float part; attribute vec4 aData; uniform float uTime, uExcite, uWave; varying float vPart; varying float vSkin;`)
      .replace("#include <begin_vertex>", `#include <begin_vertex>
        vPart = part; vSkin = aData.y;
        vec3 ip = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
        float ang = atan(ip.z, ip.x);
        float wave = uWave * smoothstep(0.75, 1.0, sin(ang * 1.0 - uTime * 2.2) * 0.5 + 0.5);
        float ex = clamp(uExcite + aData.z * 0.35 + wave, 0.0, 1.0);
        float ph = aData.x * 6.2831;
        float jump = max(0.0, sin(uTime * (7.0 + aData.x * 3.0) + ph)) * ex * 0.42 + sin(uTime * 1.3 + ph) * 0.02;
        if (part > 1.5 && part < 3.5) {
          float sd = part < 2.5 ? -1.0 : 1.0;
          float raise = ex * (0.55 + 0.45 * sin(uTime * 9.0 + ph * 3.0)) + wave;
          float a = mix(0.1, 2.85, clamp(raise, 0.0, 1.0)) * sd;
          vec3 piv = vec3(0.36 * sd, 1.58, 0.0);
          vec3 q = transformed - piv;
          float ca = cos(a), sa = sin(a);
          transformed = piv + vec3(q.x * ca - q.y * sa, q.x * sa + q.y * ca, q.z);
        }
        transformed.y += jump;`);
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vPart; varying float vSkin;")
      .replace("#include <color_fragment>", `#include <color_fragment>
        vec3 skin = mix(vec3(0.09, 0.045, 0.025), vec3(0.62, 0.40, 0.28), vSkin);
        if (vPart > 0.5 && vPart < 1.5) diffuseColor.rgb = skin;
        else if (vPart > 1.5 && vPart < 3.5) diffuseColor.rgb = mix(diffuseColor.rgb, skin, 0.35);
        else if (vPart > 3.5) diffuseColor.rgb = vec3(0.03, 0.035, 0.05);`);
  };
  // Separa os torcedores por fatia. Dentro de cada fatia a ordem é embaralhada:
  // qualquer começo da lista cobre a fatia inteira, então baixar o count
  // (qualidade baixa) afina a torcida por igual, sem esvaziar um pedaço.
  const porSetor = Array.from({ length: SETORES_TORCIDA }, () => []);
  for (let i = 0; i < n; i++) {
    const a = Math.atan2(data[i * 5 + 2], data[i * 5]);
    porSetor[Math.min(SETORES_TORCIDA - 1, Math.floor(((a + Math.PI) / (2 * Math.PI)) * SETORES_TORCIDA))].push(i);
  }
  const grupo = new THREE.Group();
  grupo.name = "Torcida";
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  const setores = [];
  for (const lista of porSetor) {
    if (!lista.length) continue;
    const src = Uint32Array.from(lista);
    for (let i = src.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; const t = src[i]; src[i] = src[j]; src[j] = t; }
    // Mesma malha de pessoa em todas as fatias (os buffers sobem uma vez só);
    // só o atributo por instância é de cada uma.
    const geo = new THREE.BufferGeometry();
    for (const k of ["position", "normal", "part"]) geo.setAttribute(k, base.attributes[k]);
    geo.setIndex(base.index);
    geo.boundingBox = base.boundingBox || (base.computeBoundingBox(), base.boundingBox);
    geo.boundingSphere = base.boundingSphere || (base.computeBoundingSphere(), base.boundingSphere);
    const aData = new Float32Array(src.length * 4);
    const mesh = new THREE.InstancedMesh(geo, mat, src.length);
    for (let i = 0; i < src.length; i++) {
      const k5 = src[i] * 5;
      const x = data[k5], y = data[k5 + 1], z = data[k5 + 2], nx = data[k5 + 3], nz = data[k5 + 4];
      q.setFromAxisAngle(up, Math.atan2(nx, nz) + (Math.random() - 0.5) * 0.4);
      const k = 0.9 + Math.random() * 0.18;
      s.set(k, k * (0.92 + Math.random() * 0.14), k);
      m4.compose(p.set(x, y, z), q, s);
      mesh.setMatrixAt(i, m4);
      aData.set([Math.random(), Math.random(), Math.random(), 0], i * 4);
    }
    geo.setAttribute("aData", new THREE.InstancedBufferAttribute(aData, 4));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.boundingSphere.radius += FOLGA_ANIMACAO;
    mesh.userData.noAO = true;
    setores.push({ mesh, src });
    grupo.add(mesh);
  }
  grupo.userData.u = cu;
  grupo.userData.positions = data;
  grupo.userData.setores = setores.map((st) => st.mesh);
  grupo.setTeams = (home, away) => {
    const c = new THREE.Color(), H = new THREE.Color(...home), A = new THREE.Color(...away);
    const extra = [new THREE.Color(0.85, 0.85, 0.85), new THREE.Color(0.02, 0.02, 0.025), new THREE.Color(0.9, 0.75, 0.05)];
    for (const { mesh, src } of setores) {
      for (let i = 0; i < src.length; i++) {
        const z = data[src[i] * 5 + 2], r = Math.random();
        const homeSide = z > 0 ? 0.72 : 0.38;               // a torcida da casa fica atrás do gol +Z
        if (r < homeSide) c.copy(H); else if (r < 0.9) c.copy(A); else c.copy(extra[(Math.random() * 3) | 0]);
        c.multiplyScalar(0.3 + Math.random() * 0.35);        // à noite a torcida fica mais escura que o gramado
        mesh.setColorAt(i, c);
      }
      mesh.instanceColor.needsUpdate = true;
    }
  };
  grupo.setDensity = (f) => {
    const k = Math.min(1, Math.max(0, f));
    for (const { mesh, src } of setores) mesh.count = Math.max(1, Math.round(src.length * k));
  };
  // Total desenhável (para inspeção e para a prévia, que lia mesh.count)
  Object.defineProperty(grupo, "count", {
    get: () => setores.reduce((a, st) => a + st.mesh.count, 0),
    set: (v) => grupo.setDensity(v / n),
  });
  grupo.userData.total = n;
  return grupo;
}

function phoneLights(data, U) {
  const n = data.length / 5, pick = [];
  for (let i = 0; i < n; i++) if (Math.random() < 0.09) pick.push(i);
  const pos = new Float32Array(pick.length * 3), ph = new Float32Array(pick.length);
  pick.forEach((i, k) => { pos.set([data[i * 5] + data[i * 5 + 3] * 0.25, data[i * 5 + 1] + 2.05, data[i * 5 + 2] + data[i * 5 + 4] * 0.25], k * 3); ph[k] = Math.random(); });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3)); g.setAttribute("aPh", new THREE.BufferAttribute(ph, 1));
  const m = new THREE.ShaderMaterial({
    uniforms: { uTime: U.uTime, uPx: { value: 800 }, uExcite: { value: 0.15 } },
    vertexShader: /* glsl */`attribute float aPh; uniform float uTime, uPx, uExcite; varying float vA;
      void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;
        float tw = step(0.55 - uExcite * 0.4, fract(aPh * 13.7 + uTime * (0.08 + aPh * 0.1)));
        float fl = step(0.985 - uExcite * 0.05, fract(aPh * 91.3 + uTime * 0.9));
        vA = tw * 0.7 + fl * 6.0;
        // apagado (vA = 0, cerca de metade) não soma nada na mistura aditiva:
        // tamanho 0 tira o ponto do rasterizador
        gl_PointSize = vA > 0.0 ? clamp(0.16 * uPx / -mv.z, 1.0, 8.0) * (1.0 + fl) : 0.0; }`,
    fragmentShader: /* glsl */`varying float vA; void main(){ vec2 q = gl_PointCoord*2.-1.; float r = dot(q,q); if(r>1.) discard;
      gl_FragColor = vec4(vec3(1.0, 0.97, 0.9) * vA * exp(-r*4.0), 1.0); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  const pts = new THREE.Points(g, m); pts.frustumCulled = false;
  return pts;
}

// ───────────────────────── céu ─────────────────────────
function makeSky(U) {
  const m = new THREE.ShaderMaterial({
    uniforms: { uTime: U.uTime, uEnergy: U.uEnergy, uGoal: U.uGoal },
    vertexShader: /* glsl */`varying vec3 vDir; void main(){ vDir = normalize((modelMatrix * vec4(position, 0.0)).xyz);
      vec4 p = projectionMatrix * viewMatrix * vec4(cameraPosition + vDir * 1400.0, 1.0); gl_Position = vec4(p.xy, p.w * 0.99999, p.w); }`,
    fragmentShader: /* glsl */`
      varying vec3 vDir; uniform float uTime, uGoal; uniform vec3 uEnergy;
      ${GLSL_NOISE}
      void main(){
        vec3 d = normalize(vDir); float h = d.y;
        vec3 zen = vec3(0.003, 0.006, 0.016), hor = vec3(0.028, 0.035, 0.07);
        vec3 col = mix(hor, zen, smoothstep(-0.02, 0.55, h));
        col += vec3(0.20, 0.08, 0.16) * exp(-max(h, 0.0) * 10.0) * 0.55;    // brilho da cidade (poluição luminosa)
        col += vec3(0.25, 0.12, 0.04) * exp(-max(h, 0.0) * 24.0) * 0.35;
        // nuvens iluminadas por baixo
        vec2 cp = d.xz / (h + 0.18) * 1.6 + vec2(uTime * 0.004, 0.0);
        float cl = smoothstep(0.45, 0.85, fbm(cp)) * smoothstep(0.0, 0.25, h);
        col = mix(col, vec3(0.06, 0.05, 0.08) + vec3(0.12, 0.05, 0.08) * (1.0 - h), cl * 0.75);
        // estrelas
        vec3 sp = floor(d * 420.0); float s = hash13(sp);
        float star = step(0.9965, s) * smoothstep(0.08, 0.3, h) * (0.6 + 0.4 * sin(uTime * 2.0 + s * 80.0)) * (1.0 - cl);
        col += vec3(0.9, 0.95, 1.0) * star * 1.2;
        // lua
        vec3 md = normalize(vec3(-0.45, 0.42, -0.78));
        float mdot = dot(d, md);
        col += vec3(1.0, 0.97, 0.9) * smoothstep(0.99955, 0.9997, mdot) * 3.0;
        col += vec3(0.35, 0.42, 0.6) * pow(max(mdot, 0.0), 300.0) * 0.6 + vec3(0.1, 0.12, 0.2) * pow(max(mdot, 0.0), 12.0) * 0.12;
        col += uEnergy * uGoal * 0.05 * exp(-max(h, 0.0) * 4.0);
        gl_FragColor = vec4(col, 1.0);
      }`,
    side: THREE.BackSide, depthWrite: false, fog: false,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), m);
  sky.frustumCulled = false; sky.renderOrder = -10;
  return sky;
}

// ───────────────────────── chão assado ─────────────────────────
// Boa parte do desenho do gramado é FIXA no chão: as manchas grandes, o
// desgaste no círculo central e nas áreas, onde passam as linhas do campo e a
// borda dos hexágonos de dentro do campo. Calcular isso a cada pixel de cada
// quadro era metade do custo do gramado (duas fbm de 5 oitavas, nove distâncias
// com fwidth, dois hexágonos) — e o gramado cobre a maior parte da tela. Aqui
// sai uma vez numa textura, na largada (arena.assar), com as MESMAS funções do
// shader; o gramado só a lê.
//   r = manchas (fbm), g = desgaste × 2, b = distância à linha mais próxima ÷ 4
//   (em metros, até 4), a = borda dos hexágonos de dentro do campo.
// O que tem borda fina NÃO sai da textura: uma textura de 6 cm por texel deixa
// linha e hexágono moles de perto e falhados de longe (fwidth de uma distância
// sem sinal some bem em cima da linha). A distância assada só diz ONDE fazer a
// conta: perto de alguma linha, o gramado calcula a linha exata de antes; longe,
// pula. A borda dos hexágonos é a mesma coisa: exata onde acende (bola, onda,
// gol); a assada só no brilho de fundo, quase apagado.
const ASSADO = { x0: -(FIELD.HW + 0.5), z0: -(FIELD.HH + 0.5), w: FIELD.W + 1, h: FIELD.H + 1, pxm: 16 };

const GLSL_CHAO = /* glsl */`
  float sdBox(vec2 p, vec2 b){ vec2 d = abs(p) - b; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0); }
  // sdBox com o gradiente (x = distância, yz = direção de crescimento)
  vec3 sdgBox(vec2 p, vec2 b){
    vec2 w = abs(p) - b;
    vec2 s = vec2(p.x < 0.0 ? -1.0 : 1.0, p.y < 0.0 ? -1.0 : 1.0);
    float g = max(w.x, w.y);
    vec2 q = max(w, 0.0);
    float l = length(q);
    return vec3(g > 0.0 ? l : g, s * (g > 0.0 ? q / max(l, 1e-6) : (w.x > w.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0))));
  }
  // A linha de antes (lineM), com o fwidth(d) escrito por extenso: |∇d·∂p/∂x| +
  // |∇d·∂p/∂y|. Dá o mesmo valor e pode ficar dentro de um if (derivada de tela
  // dentro de if que muda de pixel para pixel é indefinida no GLSL).
  float lineG(float d, vec2 g, vec2 dx, vec2 dy, float w){
    float fw = (abs(dot(g, dx)) + abs(dot(g, dy))) * 1.2 + 1e-4;
    return 1.0 - smoothstep(w * 0.5 - fw, w * 0.5 + fw, abs(d));
  }
  // As linhas do campo, idênticas às de antes. dx/dy = dFdx/dFdy de p.
  float linhasCampo(vec2 p, vec2 dx, vec2 dy){
    const float w = 0.22;
    vec3 b = sdgBox(p, vec2(${FIELD.HW.toFixed(1)}, ${FIELD.HH.toFixed(1)}));
    float L = lineG(b.x, b.yz, dx, dy, w);
    L = max(L, lineG(p.y, vec2(0.0, 1.0), dx, dy, w) * step(abs(p.x), ${FIELD.HW.toFixed(1)}));
    float r = length(p);
    L = max(L, lineG(r - 8.0, p / max(r, 1e-6), dx, dy, w));
    L = max(L, 1.0 - smoothstep(0.36, 0.42, r));
    vec2 q = vec2(p.x, abs(p.y));
    float sy = p.y < 0.0 ? -1.0 : 1.0;                 // q.y = |p.y|: a derivada vira junto
    vec2 qx = vec2(dx.x, dx.y * sy), qy = vec2(dy.x, dy.y * sy);
    b = sdgBox(q - vec2(0.0, ${(FIELD.HH - 5.75).toFixed(2)}), vec2(13.0, 5.75));
    L = max(L, lineG(b.x, b.yz, qx, qy, w));
    b = sdgBox(q - vec2(0.0, ${(FIELD.HH - 2.3).toFixed(2)}), vec2(9.0, 2.3));
    L = max(L, lineG(b.x, b.yz, qx, qy, w));
    vec2 c = q - vec2(0.0, ${(FIELD.HH - 8.5).toFixed(2)});
    float rc = length(c);
    L = max(L, 1.0 - smoothstep(0.34, 0.40, rc));
    L = max(L, lineG(rc - 7.2, c / max(rc, 1e-6), qx, qy, w) * step(q.y, ${(FIELD.HH - 8.5).toFixed(2)}));
    return L;
  }
  float desgasteChao(vec2 fp){
    float wear = smoothstep(7.5, 0.0, length(fp)) * 0.35 + smoothstep(9.0, 0.0, length(vec2(fp.x, abs(fp.y) - 33.0))) * 0.45;
    return wear * smoothstep(0.35, 0.75, fbm(fp * 0.9));
  }
  // Distância (m) à linha mais próxima, só para saber onde há linha. As marcas
  // do centro e do pênalti são discos: dentro deles a distância é 0.
  float distLinhas(vec2 p){
    const float mw = 0.11;
    float d = abs(sdBox(p, vec2(${FIELD.HW.toFixed(1)}, ${FIELD.HH.toFixed(1)})));
    d = min(d, abs(p.y) + (abs(p.x) > ${FIELD.HW.toFixed(1)} ? 1e3 : 0.0));
    d = min(d, abs(length(p) - 8.0));
    d = min(d, max(length(p) - 0.39 + mw, 0.0));
    vec2 q = vec2(p.x, abs(p.y));
    d = min(d, abs(sdBox(q - vec2(0.0, ${(FIELD.HH - 5.75).toFixed(2)}), vec2(13.0, 5.75))));
    d = min(d, abs(sdBox(q - vec2(0.0, ${(FIELD.HH - 2.3).toFixed(2)}), vec2(9.0, 2.3))));
    float dp = length(q - vec2(0.0, ${(FIELD.HH - 8.5).toFixed(2)}));
    d = min(d, max(dp - 0.37 + mw, 0.0));
    d = min(d, abs(dp - 7.2) + (q.y > ${(FIELD.HH - 8.5).toFixed(2)} ? 1e3 : 0.0));
    return d;
  }
  vec4 dadosChao(vec2 fp){
    return vec4(fbm(fp * 0.07), desgasteChao(fp) * 2.0, clamp(distLinhas(fp) * 0.25, 0.0, 1.0), smoothstep(0.45, 0.5, hexCell(fp * 0.55).x));
  }`;

// Poeira dos feixes de luz: a mesma fbm de 5 oitavas, só que periódica (cabe
// numa textura que se repete). Cada pixel de feixe lia 20 hashes; agora lê um
// texel. Período de 16 unidades de ruído = 64 m de estádio.
const POEIRA_PERIODO = 16;
const GLSL_FBM_PERIODICA = /* glsl */`
  float vnoiseP(vec2 p, float per){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f);
    return mix(mix(hash12(mod(i, per)), hash12(mod(i + vec2(1,0), per)), f.x), mix(hash12(mod(i + vec2(0,1), per)), hash12(mod(i + vec2(1,1), per)), f.x), f.y); }
  float fbmP(vec2 p, float per){ float v = 0., a = .5; for(int i=0;i<5;i++){ v += a*vnoiseP(p, per); p = p*2.0 + 17.0; per *= 2.0; a *= .5; } return v; }`;

// Desenha uma vez, na GPU, numa textura: um quadrado de tela cheia com o shader dado.
function assarTextura(renderer, largura, altura, fragmento, uniforms, opcoes = {}) {
  const rt = new THREE.WebGLRenderTarget(largura, altura, Object.assign({
    depthBuffer: false, stencilBuffer: false, type: THREE.UnsignedByteType, format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
  }, opcoes));
  const mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: fragmento, depthTest: false, depthWrite: false,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  const cena = new THREE.Scene();
  cena.add(quad);
  const alvoAntes = renderer.getRenderTarget();
  renderer.setRenderTarget(rt);
  renderer.render(cena, new THREE.Camera());
  renderer.setRenderTarget(alvoAntes);
  mat.dispose(); quad.geometry.dispose();
  return rt;
}

function assarChao(renderer, M) {
  const W = Math.round(ASSADO.w * ASSADO.pxm), H = Math.round(ASSADO.h * ASSADO.pxm);
  const rt = assarTextura(renderer, W, H, /* glsl */`
    varying vec2 vUv; uniform vec4 uR;
    ${GLSL_NOISE}
    ${GLSL_CHAO}
    void main(){ gl_FragColor = dadosChao(uR.xy + vUv * uR.zw); }`,
    { uR: { value: new THREE.Vector4(ASSADO.x0, ASSADO.z0, ASSADO.w, ASSADO.h) } });
  M._chao.uAssado.value = rt.texture;
  M._chao.uAssadoOk.value = 1;
  return rt;
}

function assarPoeira(renderer, M) {
  const rt = assarTextura(renderer, 512, 512, /* glsl */`
    varying vec2 vUv;
    ${GLSL_NOISE}
    ${GLSL_FBM_PERIODICA}
    void main(){ gl_FragColor = vec4(vec3(fbmP(vUv * ${POEIRA_PERIODO.toFixed(1)}, ${POEIRA_PERIODO.toFixed(1)})), 1.0); }`,
    {}, { wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
  M.FX_Beam.uniforms.uPoeira.value = rt.texture;
  M.FX_Beam.uniforms.uPoeiraOk.value = 1;
  return rt;
}

// ───────────────────────── materiais FX ─────────────────────────
function fxMaterials(U, T) {
  const mk = (u, fs, opts = {}) => {
    const m = new THREE.ShaderMaterial({
      uniforms: Object.assign(THREE.UniformsUtils.clone(THREE.UniformsLib.fog), U, u),
      vertexShader: VS, fragmentShader: FS_HEAD + fs, fog: opts.fog ?? true,
      transparent: !!opts.additive, depthWrite: !opts.additive,
      blending: opts.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      side: opts.side ?? THREE.FrontSide,
    });
    return m;
  };
  const M = {};

  // Gramado: PBR de verdade + linhas, faixas de corte e grade de energia por baixo.
  // O que é fixo no chão vem assado (ver GLSL_CHAO); sem o assado (arena.assar
  // não chamado ou falhou) o mesmo cálculo roda aqui, como era antes.
  const turf = new THREE.MeshStandardMaterial({ map: T.albedo, normalMap: T.normal, roughnessMap: T.rough, roughness: 1, metalness: 0, envMapIntensity: 0.55 });
  turf.normalScale.set(0.8, 0.8);
  const chao = {
    uAssado: { value: null }, uAssadoOk: { value: 0 },
    uAssadoR: { value: new THREE.Vector4(ASSADO.x0, ASSADO.z0, 1 / ASSADO.w, 1 / ASSADO.h) },
  };
  turf.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U, chao);
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vWP;")
      .replace("#include <worldpos_vertex>", "#include <worldpos_vertex>\nvWP = (modelMatrix * vec4(transformed, 1.0)).xyz;");
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", `#include <common>
        varying vec3 vWP; uniform float uTime, uGoal, uRipVivas, uAssadoOk; uniform vec3 uEnergy, uBall; uniform vec4 uRip[8];
        uniform sampler2D uAssado; uniform vec4 uAssadoR;
        ${GLSL_NOISE}
        ${GLSL_CHAO}
        float lineM(float d, float w){ float fw = fwidth(d) * 1.2 + 1e-4; return 1.0 - smoothstep(w * 0.5 - fw, w * 0.5 + fw, abs(d)); }`)
      .replace("#include <map_fragment>", `#include <map_fragment>
        vec2 fp = vWP.xz;
        vec2 dpx = dFdx(fp), dpy = dFdy(fp);            // fora de qualquer if (ver lineG)
        float inF = 1.0 - step(0.0, sdBox(fp, vec2(${FIELD.HW.toFixed(1)}, ${FIELD.HH.toFixed(1)})));
        // if, não ?: — o ?: pode sair compilado com os dois lados calculados.
        // Sem o assado: b = 0 (linha calculada em todo pixel) e a < 0 (hexágono também).
        vec4 asd;
        if (uAssadoOk > 0.5) asd = texture2D(uAssado, (fp - uAssadoR.xy) * uAssadoR.zw);
        else asd = vec4(fbm(fp * 0.07), desgasteChao(fp) * 2.0, 0.0, -1.0);
        float stripe = mod(floor((fp.y + ${FIELD.HH.toFixed(1)}) / 4.75), 2.0);
        vec3 grass = diffuseColor.rgb * mix(0.86, 1.1, stripe) * (0.82 + 0.36 * asd.r);
        grass = mix(grass, grass * vec3(1.25, 1.1, 0.75), asd.g * 0.5);
        // Fora do campo (piso técnico): os hexágonos só são calculados onde aparecem
        vec3 tech = vec3(0.0), hgFora = vec3(0.0);
        if (inF < 0.5) {
          vec3 hx = hexCell(fp * 0.85);
          tech = vec3(0.028, 0.031, 0.038) * (0.75 + 0.5 * hash12(hx.yz));
          tech *= 1.0 - 0.6 * smoothstep(0.43, 0.5, hx.x);
          hgFora = hexCell(fp * 0.55);
        }
        // A linha encosta em quem está a menos de meia largura + 1,2 pegadas de
        // pixel dela (lineG); a folga cobre o arredondamento da textura.
        float lines = 0.0;
        if (asd.b * 4.0 < 0.19 + 1.2 * (length(dpx) + length(dpy))) lines = linhasCampo(fp, dpx, dpy);
        vec3 fcol = mix(tech, grass, inF);
        fcol = mix(fcol, vec3(0.86, 0.9, 0.92), lines);
        diffuseColor.rgb = fcol;`)
      .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>
        roughnessFactor = mix(0.42, roughnessFactor, inF);
        roughnessFactor = mix(roughnessFactor, 0.6, lines);`)
      .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>
        totalEmissiveRadiance += vec3(0.5, 0.78, 1.0) * lines * (0.1 + uGoal * 0.8);
        vec3 hg = hgFora;
        vec2 db = fp - uBall.xz;
        float prox = exp(-dot(db, db) / 4.5) * 0.7 * smoothstep(4.0, 0.3, uBall.y);
        float rip = 0.0;
        // uRipVivas: quantas ondas ainda correm (o jogo conta a cada quadro). Sem
        // nenhuma, o laço inteiro fica de fora — é o caso na maior parte do tempo.
        if (uRipVivas > 0.5) {
          for (int i = 0; i < 8; i++){
            vec4 r = uRip[i]; float age = uTime - r.w;
            if (age < 0.0 || age > 3.5) continue;
            float d = length(fp - r.xz), t = (d - age * 15.0) / 1.8;   // t*t, não pow(t, 2.0): pow de base negativa é indefinido no GLSL
            rip += exp(-t * t) * exp(-age * 1.2) * r.y;
          }
        }
        // Borda dos hexágonos: exata onde acende (perto da bola, na onda, no gol);
        // no resto do campo só o brilho de fundo (0,012), que pode vir assado.
        float realce = prox + rip * 2.0 + uGoal * 0.45;
        float hedge;
        if (inF < 0.5) hedge = smoothstep(0.45, 0.5, hg.x);
        else if (asd.a < 0.0 || realce > 0.003) hedge = smoothstep(0.45, 0.5, hexCell(fp * 0.55).x);
        else hedge = asd.a;
        float cell = 0.6 + 0.4 * sin(uTime * 1.6 + hg.y * 0.8 + hg.z * 1.7);
        float grid = hedge * (0.012 * inF + prox + rip * 2.0 + uGoal * 0.45 * inF) + (1.0 - inF) * hedge * 0.07 * cell;
        totalEmissiveRadiance += uEnergy * grid;
        float gline = lineM(abs(fp.y) - ${FIELD.HH.toFixed(1)}, 0.32) * step(abs(fp.x), ${FIELD.GHW.toFixed(1)});
        totalEmissiveRadiance += uEnergy * gline * (1.2 + uGoal * 6.0);
        totalEmissiveRadiance += uEnergy * lineM(length(fp) - 8.0, 0.5) * (0.12 + 0.12 * sin(uTime * 2.0));`);
  };
  turf.customProgramCacheKey = () => "cfTurf";
  M.FX_Pitch = turf;

  // Gaiola de campo de força: hexágonos que acendem perto da bola/jogador e com impactos.
  M.FX_Field = mk({ uI: { value: 1 } }, /* glsl */`
    uniform vec3 uBall, uPlayer; uniform vec4 uHits[4]; uniform float uI, uHitsVivos;
    void main(){
      float dB = distance(vWP, uBall), dP = distance(vWP, uPlayer);
      float prox = exp(-dB * dB / 9.0) * 1.6 + exp(-dP * dP / 12.0) * 0.45;
      float hit = 0.0;
      // uHitsVivos: impactos ainda acesos (contados pelo jogo); sem nenhum, sem laço
      if (uHitsVivos > 0.5) {
        for (int i = 0; i < 4; i++){ vec4 r = uHits[i]; float age = uTime - r.w; if (age < 0.0 || age > 2.5) continue;
          float d = distance(vWP, r.xyz), t = (d - age * 11.0) / 1.4; hit += exp(-t * t) * exp(-age * 1.6) + exp(-d * d / 6.0) * exp(-age * 5.0) * 2.0; }
      }
      float aceso = prox + hit * 2.4 + uGoal * 0.5;
      float scan = smoothstep(0.985, 1.0, sin(vWP.y * 1.2 - uTime * 2.0)) * 0.25;
      float edge = 0.0, flick = 0.0;
    #ifdef CF_LEVE
      // Celular: a gaiola cobre a tela quase toda e, longe da bola, do jogador e
      // dos impactos, a grade soma ~1% de brilho. Lá ela nem é calculada.
      if (aceso + scan > 0.004) {
    #endif
        vec3 h = hexCell(vUv * 4.0 * 1.15);
        edge = smoothstep(0.41, 0.49, h.x);
        flick = 0.7 + 0.3 * hash12(h.yz + floor(uTime * 3.0));
    #ifdef CF_LEVE
      }
    #endif
      float wall = 1.0 - abs(normalize(vWN).y);
      float fres = pow(max(1.0 - abs(dot(normalize(vWN), normalize(vView))), 0.0), 3.0);   // max(): pow de base negativa é NaN
      float rims = wall * (exp(-vWP.y * 4.0) * 0.9 + exp(-(${FIELD.CEIL.toFixed(1)} - vWP.y) * 5.0) * 0.4);
      float v = 0.003 + fres * 0.012 + edge * (0.012 * flick + aceso) + scan * edge * 0.5 + rims * 0.55;
      gl_FragColor = vec4(uEnergy * v * uI, 1.0);
    }`, { additive: true, side: THREE.DoubleSide, fog: false });

  // Rede holográfica.
  M.FX_Net = mk({ uNetHit: { value: new THREE.Vector4(0, 0, 0, -99) } }, /* glsl */`
    uniform vec4 uNetHit;
    void main(){
      vec2 g = vUv * 4.5;
      vec2 r = vec2(g.x + g.y, g.x - g.y);
      vec2 f = abs(fract(r) - 0.5);
      float dl = 0.5 - max(f.x, f.y);
      float fw = fwidth(dl) * 1.5 + 1e-3;
      float line = 1.0 - smoothstep(0.0, 0.03 + fw, dl);
      float age = uTime - uNetHit.w; float d = distance(vWP, uNetHit.xyz), tw = (d - age * 6.0) / 0.6;
      float wave = age > 0.0 && age < 3.0 ? exp(-tw * tw) * exp(-age * 1.2) * 5.0 + exp(-d * d) * exp(-age * 3.0) * 6.0 : 0.0;
      float shim = 0.65 + 0.35 * sin(uTime * 2.5 + vWP.y * 2.5 + vWP.x * 0.6);
      vec3 c = mix(vec3(0.85, 0.95, 1.0), uEnergy, 0.55);
      // Câmera atrás da linha de fundo (o goleiro, visto de trás): a rede perto
      // dela some, senão cobre a tela inteira. Dentro do campo nada muda.
      float atras = smoothstep(${(FIELD.HH - 1.0).toFixed(1)}, ${(FIELD.HH + 1.0).toFixed(1)}, abs(cameraPosition.z));
      float some = 1.0 - atras * (1.0 - smoothstep(8.0, 17.0, distance(vWP, cameraPosition)));
      gl_FragColor = vec4(c * (line * (0.55 * shim + wave) + 0.015 + wave * 0.05) * some, 1.0);
    }`, { additive: true, side: THREE.DoubleSide, fog: false });

  const ads = adsCanvas();
  M.FX_LEDBoard = mk({ uAds: { value: ads } }, /* glsl */`
    uniform sampler2D uAds;
    void main(){
      float u = -vUv.x, v = 1.0 - vUv.y;
      float seg = 32.0, sc = uTime * 1.6;
      float k = floor((u + sc) / seg) + floor(uTime / 9.0);
      float idx = mod(k, 4.0);
      vec2 st = vec2(fract((u + sc) / seg), v);
      vec3 c = texture2D(uAds, vec2(st.x, (st.y + 4.0 - idx) / 5.0)).rgb;
      if (uGoal > 0.01){
        vec3 gc = texture2D(uAds, vec2(fract((u + uTime * 14.0) / 16.0), v / 5.0)).rgb;
        float strobe = step(0.5, fract(uTime * 6.0));
        gc = mix(gc * uEnergy * 2.5, gc, strobe);
        c = mix(c, gc, clamp(uGoal * 2.0, 0.0, 1.0));
      }
      vec2 px = fract(vec2(u * 14.0, v * 14.0));
      float dots = smoothstep(0.62, 0.28, length(px - 0.5));
      c *= 0.3 + 0.7 * dots;
      gl_FragColor = vec4(c * 2.0, 1.0);
      #include <fog_fragment>
    }`);

  M.FX_LEDRibbon = mk({ uAds: { value: ads } }, /* glsl */`
    uniform sampler2D uAds;
    void main(){
      float u = -vUv.x, v = 1.0 - vUv.y;
      float mixT = smoothstep(0.2, 0.8, sin(u * 0.018 + uTime * 0.3) * 0.5 + 0.5);
      vec3 base = mix(uEnergy, uRival, mixT);
      float chev = step(0.5, fract(u * 0.35 + abs(v - 0.5) * 0.7 - uTime * 1.2));
      float band = smoothstep(0.0, 0.08, v) * smoothstep(1.0, 0.92, v);
      vec3 c = base * (0.18 + 0.5 * chev) * band;
      float showTxt = step(0.5, fract(u / 96.0 + uTime * 0.02));
      vec3 t = texture2D(uAds, vec2(fract(u / 32.0), (v + 4.0) / 5.0)).rgb;
      c = mix(c, t, showTxt * 0.9);
      if (uGoal > 0.01) c = mix(c, mix(uEnergy * 2.0, vec3(1.0), step(0.5, fract(uTime * 8.0 + u * 0.05))), clamp(uGoal * 2.0, 0.0, 1.0));
      vec2 px = fract(vec2(u * 10.0, v * 10.0));
      c *= 0.35 + 0.65 * smoothstep(0.62, 0.3, length(px - 0.5));
      gl_FragColor = vec4(c * 1.6, 1.0);
      #include <fog_fragment>
    }`);

  M.FX_Holo = mk({ uBoard: { value: null } }, /* glsl */`
    uniform sampler2D uBoard;
    void main(){
      vec2 st = vec2(fract(vUv.x), 1.0 - vUv.y);
      vec3 c = texture2D(uBoard, st).rgb;
      float scan = 0.82 + 0.18 * sin(st.y * 520.0 - uTime * 6.0);
      float flick = 0.94 + 0.06 * hash12(vec2(floor(uTime * 24.0), 1.0));
      float edge = smoothstep(0.05, 0.0, min(min(st.x, 1.0 - st.x), min(st.y, 1.0 - st.y)));
      c = c * scan * flick + uEnergy * edge * 0.6 + uEnergy * uGoal * 0.25;
      gl_FragColor = vec4(c * 2.2, 1.0);
      #include <fog_fragment>
    }`);

  // Poeira: textura assada da fbm periódica (assarPoeira); sem ela, a fbm aqui mesmo.
  M.FX_Beam = mk({ uI: { value: 1 }, uPoeira: { value: null }, uPoeiraOk: { value: 0 } }, /* glsl */`
    uniform float uI, uPoeiraOk; uniform sampler2D uPoeira;
    void main(){
      float along = clamp(vUv.y, 0.0, 1.0);
      float facing = abs(dot(normalize(vWN), normalize(vView)));
      vec2 pp = vWP.xz * 0.25 + vec2(vWP.y * 0.3, uTime * 0.05);
      float n;
      if (uPoeiraOk > 0.5) n = texture2D(uPoeira, pp * ${(1 / POEIRA_PERIODO).toFixed(6)}).r;
      else n = fbm(pp);
      float dust = 0.55 + 0.9 * n;
      float a = pow(facing, 2.2) * pow(1.0 - along, 1.8) * 0.022 * dust;
      gl_FragColor = vec4(vec3(0.85, 0.92, 1.0) * a * uI, 1.0);
    }`, { additive: true, side: THREE.DoubleSide, fog: false });

  M.FX_Ground = mk({}, /* glsl */`
    void main(){
      vec2 p = vUv * 100.0;
      float r = length(p);
      vec2 blk = p / 62.0; vec2 cid = floor(blk), f = fract(blk);
      float road = step(min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y)), 0.085);
      vec3 c = vec3(0.012, 0.013, 0.017) * (0.8 + 0.4 * hash12(cid));
      c = mix(c, vec3(0.02, 0.02, 0.022), road);
      // luzes de rua e carros
      vec2 lp = fract(p / 9.0);
      float lamp = road * smoothstep(0.12, 0.0, length(lp - 0.5)) * step(0.5, hash12(floor(p / 9.0)));
      float carX = smoothstep(0.03, 0.0, abs(fract(f.x * 3.0 - uTime * 0.08 * (0.5 + hash12(cid))) - 0.5) - 0.47) * step(abs(f.y - 0.04), 0.02);
      float carY = smoothstep(0.03, 0.0, abs(fract(f.y * 3.0 + uTime * 0.07 * (0.5 + hash12(cid + 3.1))) - 0.5) - 0.47) * step(abs(f.x - 0.04), 0.02);
      vec3 light = vec3(1.0, 0.55, 0.2) * lamp * 2.5 + (vec3(1.0, 0.9, 0.8) * carX + vec3(1.0, 0.1, 0.05) * carY) * 2.0;
      // casas: pontinhos acesos nos quarteirões
      vec2 hp = floor(p / 3.0);
      float win = (1.0 - road) * step(0.93, hash12(hp)) * smoothstep(0.6, 0.0, length(fract(p / 3.0) - 0.5));
      light += vec3(1.0, 0.75, 0.45) * win * 1.4;
      // praça do estádio com hexágonos
      vec3 h = hexCell(p * 0.18);
      float plaza = smoothstep(150.0, 110.0, r);
      c = mix(c, vec3(0.03, 0.033, 0.04) * (0.7 + 0.3 * hash12(h.yz)), plaza);
      light = mix(light, uEnergy * smoothstep(0.45, 0.5, h.x) * 0.35 * (0.6 + 0.4 * sin(uTime + h.y)), plaza);
      gl_FragColor = vec4(c + light, 1.0);
      #include <fog_fragment>
    }`);

  M.FX_Mountain = mk({}, /* glsl */`
    void main(){
      vec3 n = normalize(vWN);
      vec3 moon = normalize(vec3(-0.45, 0.42, -0.78));
      float rock = fbm(vWP.xz * 0.02 + vWP.y * 0.01);
      vec3 c = vec3(0.010, 0.012, 0.013) * (0.6 + 0.8 * rock);
      c += vec3(0.05, 0.065, 0.09) * pow(max(dot(n, moon), 0.0), 2.0) * 0.6;
      // curvas de nível em neon, como um mapa holográfico do relevo; um pulso
      // sobe a encosta devagar e cada setor alterna entre ciano e magenta
      float ang = atan(vWP.z, vWP.x);
      float hgt = vWP.y * 0.11 + rock * 0.7;
      float fw = fwidth(hgt) * 1.2 + 1e-4;
      float lin = 1.0 - smoothstep(0.0, fw, 0.5 - abs(fract(hgt) - 0.5));
      float faixa = smoothstep(-1.0, 8.0, vWP.y) * smoothstep(150.0, 50.0, vWP.y);
      float pulso = 0.45 + 0.55 * pow(0.5 + 0.5 * sin(vWP.y * 0.06 - uTime * 0.9 + ang * 2.0), 3.0);
      vec3 lc = mix(vec3(0.10, 0.75, 1.0), vec3(1.0, 0.22, 0.62), step(0.72, hash12(vec2(floor(ang * 5.0), 3.0))));
      c += lc * lin * faixa * pulso * 1.25;
      // luz de topo piscando nas cristas
      vec2 bid = floor(vec2(ang * 40.0, vWP.y * 0.05));
      float topo = step(0.985, hash12(bid)) * step(40.0, vWP.y) * smoothstep(0.25, 0.0, length(fract(vec2(ang * 40.0, vWP.y * 0.05)) - 0.5));
      c += vec3(1.0, 0.18, 0.25) * topo * step(0.5, fract(uTime * 0.6 + hash12(bid + 1.7))) * 2.2;
      gl_FragColor = vec4(c, 1.0);
      #include <fog_fragment>
    }`);

  M.FX_Windows = mk({}, /* glsl */`
    void main(){
      vec2 p = vUv;                         // metros na fachada
      vec2 cell = vec2(p.x / 2.4, p.y / 3.3);
      vec2 id = floor(cell), f = fract(cell);
      float bld = hash12(floor(vWP.xz / 30.0));
      float win = step(0.18, f.x) * step(f.x, 0.82) * step(0.22, f.y) * step(f.y, 0.78);
      float lit = step(0.52 + bld * 0.3, hash12(id + bld * 31.0));
      vec3 warm = vec3(1.0, 0.68, 0.38), cool = vec3(0.55, 0.78, 1.0), mag = vec3(1.0, 0.25, 0.7);
      vec3 wc = hash12(id * 1.7 + 3.0) < 0.7 ? warm : (hash12(id + 9.0) < 0.6 ? cool : mag);
      vec3 c = vec3(0.012, 0.014, 0.02) + vec3(0.03, 0.04, 0.06) * pow(max(1.0 - abs(dot(normalize(vWN), normalize(vView))), 0.0), 4.0);
      c += wc * win * lit * (0.9 + 0.5 * hash12(id + 2.0));
      float neon = smoothstep(0.06, 0.0, abs(f.y - 0.05)) * step(0.85, bld) * step(mod(id.y, 7.0), 0.5);
      c += mix(uEnergy, mag, bld) * neon * 2.0;
      gl_FragColor = vec4(c, 1.0);
      #include <fog_fragment>
    }`);

  M.FX_Billboard = mk({ uAds: { value: ads } }, /* glsl */`
    uniform sampler2D uAds;
    void main(){
      float idx = mod(floor(vUv.x), 4.0);
      vec2 st = vec2(fract(vUv.x), 1.0 - vUv.y);
      vec3 c = texture2D(uAds, vec2(st.x * 0.5 + 0.02, (st.y * 0.9 + 0.05 + 4.0 - idx) / 5.0)).rgb;
      float scan = 0.8 + 0.2 * sin(st.y * 260.0 + uTime * 4.0);
      float glitch = step(0.985, hash12(vec2(floor(uTime * 8.0), idx)));
      c = mix(c, c.gbr, glitch);
      gl_FragColor = vec4(c * scan * 2.4, 1.0);
      #include <fog_fragment>
    }`);

  // Simples: emissivos HDR (o bloom faz o resto).
  M.FX_EmitTeam = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.6, 4.5, 6.0) });
  M.FX_EmitWhite = new THREE.MeshBasicMaterial({ color: new THREE.Color(3.2, 3.8, 4.4) });
  M.FX_Lamp = new THREE.MeshBasicMaterial({ color: new THREE.Color(9, 8.7, 8.1) });
  M.FX_Seats = new THREE.MeshStandardMaterial({ color: 0x15181f, roughness: 0.55, metalness: 0.15 });
  M.FX_Glass = new THREE.MeshStandardMaterial({ color: 0x0b0d12, roughness: 0.06, metalness: 0.9, emissive: 0xffffff, emissiveMap: glassCanvas(), emissiveIntensity: 0.9 });
  M.FX_Glass.emissiveMap.repeat.set(1, 1);
  M._ads = ads;
  M._chao = chao;
  return M;
}

// ───────────────────────── carga ─────────────────────────
export async function loadArena(manager, U) {
  // Quantas ondas no chão e impactos na gaiola ainda correm. Quem não conta
  // (a página de prévia) fica com o laço sempre ligado, como era antes.
  if (!U.uRipVivas) U.uRipVivas = { value: 8 };
  if (!U.uHitsVivos) U.uHitsVivos = { value: 4 };
  const tl = new THREE.TextureLoader(manager);
  const tex = async (n, srgb) => {
    const t = await tl.loadAsync(BASE + n);
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(64 / 3.5, 94 / 3.5);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace; t.anisotropy = 12;
    return t;
  };
  const [gltf, crowdBuf, albedo, normal, rough] = await Promise.all([
    new GLTFLoader(manager).loadAsync(BASE + "arena.glb"),
    fetch(BASE + "crowd.bin").then((r) => r.arrayBuffer()),
    tex("turf_albedo.webp", true), tex("turf_normal.webp", false), tex("turf_rough.webp", false),
  ]);
  const M = fxMaterials(U, { albedo, normal, rough });
  const board = new Scoreboard();
  M.FX_Holo.uniforms.uBoard.value = board.tex;

  const root = gltf.scene;
  const shadowCasters = new Set(["Pylons", "Goals", "LEDBarrier"]);
  const shadowReceivers = new Set(["Pitch", "Deck", "LEDBarrier", "Goals", "Pylons"]);
  root.traverse((o) => {
    if (!o.isMesh) return;
    const name = o.name.replace(/_\d+$/, "");
    const swap = (mat) => {
      if (M[mat.name]) return M[mat.name];
      // PBR vindo do Blender: o canal R do ORM é oclusão; ligamos como aoMap.
      if (mat.metalnessMap && !mat.aoMap) { mat.aoMap = mat.metalnessMap; mat.aoMapIntensity = 1; }
      mat.envMapIntensity = 0.9;
      return mat;
    };
    o.material = Array.isArray(o.material) ? o.material.map(swap) : swap(o.material);
    const top = o.parent && o.parent !== root ? o.parent.name : o.name;
    o.castShadow = shadowCasters.has(top) || shadowCasters.has(name);
    o.receiveShadow = shadowReceivers.has(top) || shadowReceivers.has(name);
    if (["Beams", "ForceField"].includes(top) || ["Beams", "ForceField"].includes(name)) o.renderOrder = 6;
    if (top === "Mountains" || top === "Towers" || top === "CityGround") o.matrixAutoUpdate = false;
  });

  const crowd = buildCrowd(crowdBuf, U);
  const phones = phoneLights(crowd.userData.positions, U);
  const sky = makeSky(U);

  const group = new THREE.Group();
  group.add(root, crowd, phones, sky);
  // Assa o chão e a poeira dos feixes (uma vez, antes do primeiro quadro). Se a
  // GPU recusar o alvo de render, os shaders seguem no cálculo por pixel.
  let assado = false;
  const assar = (renderer) => {
    if (assado) return;
    assado = true;
    try { assarChao(renderer, M); } catch (e) { console.warn("[arena] chão não assou, segue calculado por pixel:", e); }
    try { assarPoeira(renderer, M); } catch (e) { console.warn("[arena] poeira não assou, segue calculada por pixel:", e); }
  };
  return { group, root, M, board, crowd, phones, sky, assar };
}
