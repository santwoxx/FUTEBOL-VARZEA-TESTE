// Ponte entre o jogo (frontend/index.html) e o visual futurista da Arena 2077.
//
// O jogo continua dono de tudo que é jogabilidade: física, IA, rede e câmera.
// Este módulo só desenha. Ele troca cenário, luz e pós-processamento, veste a
// bola e põe os "poderes" visuais em cima do que já acontece em campo.
//
// Os lances são descobertos olhando a bola: um salto de velocidade perto de um
// jogador é um chute, uma inversão perto do chão é um quique, uma inversão na
// parede é a gaiola sendo atingida. Por isso funciona igual no single-player e
// no online, sem o servidor mandar nada a mais. Só o super chute e os gols
// chegam como estado explícito, porque o jogo já os tem prontos.
//
// Uso (ver index.html):
//   const kit = await carregarVisual({ aoProgresso });           // só rede, não mexe na cena
//   const api = aplicarVisual(kit, { renderer, scene, camera, luzes, gfx });
//   api.prepararBola(ball); ...; api.quadro(dt, realDt, estado); api.render();
import * as THREE from "three";
import { RGBELoader } from "three/addons/loaders/RGBELoader.js";
import { FIELD, fresnelAdditive, clamp, damp, rand } from "./common.js";
import { loadArena } from "./arena.js";
import { createBallLook } from "./ball.js";
import { Particles, Rings, Trail, makeRune, Lightning, FlashLights } from "./vfx.js";
import { createPost, createPostDireto } from "./post.js";

const ENV_URL = new URL("../assets/visual/env/night_1k.hdr", import.meta.url).href;

// Preset gráfico do jogo -> custo do visual. `luzes` e `particulas` nascem com a
// cena (mudar o número de luzes recompila todos os shaders), o resto troca na hora.
// `aniso` é o filtro das texturas do gramado: o mesmo de cada preset do jogo
// (GFX_PRESETS no index.html). A arena carregava tudo em 12x, inclusive no médio
// do celular, onde três texturas a 12x no chão inteiro pesam na GPU.
export const QUALIDADE = {
  ultra: { gtao: true,  aa: "smaa", bloom: 0.55, torcida: 1.0, particulas: 5000, fantasmas: 6, luzes: 2, fx: 1.0, aniso: 16 },
  alto:  { gtao: false, aa: "smaa", bloom: 0.55, torcida: 1.0, particulas: 4000, fantasmas: 5, luzes: 2, fx: 0.85, aniso: 8 },
  medio: { gtao: false, aa: "fxaa", bloom: 0.50, torcida: 0.6, particulas: 2500, fantasmas: 3, luzes: 1, fx: 0.6, aniso: 4 },
  baixo: { gtao: false, aa: "fxaa", bloom: 0.45, torcida: 0.4, particulas: 1500, fantasmas: 0, luzes: 0, fx: 0.4, aniso: 2 },
};

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const CIMA = V(0, 1, 0);
const FRENTE_Z = V(0, 0, 1);
const BRANCO = new THREE.Color(1, 1, 1);

// ───────────────────────── cor de energia de um time ─────────────────────────
// O uniforme tem primária, secundária e detalhe. A energia é a mais viva delas,
// empurrada para saturada e clara: azul-marinho vira azul elétrico, vinho vira
// vermelho. Preto, branco e cinza não viram energia (o time branco e dourado
// brilha dourado).
const _hsl = { h: 0, s: 0, l: 0 };
const _c = new THREE.Color();
export function corDeEnergia(time, reserva = "#19b8ff") {
  let melhor = null, nota = -1;
  if (time) for (const hex of [time.primary, time.secondary, time.accent]) {
    if (!hex) continue;
    _c.set(hex); _c.getHSL(_hsl, THREE.SRGBColorSpace);
    if (_hsl.l < 0.06 || _hsl.l > 0.95 || _hsl.s < 0.2) continue;
    const n = _hsl.s * (1.15 - Math.abs(_hsl.l - 0.5));
    if (n > nota) { nota = n; melhor = hex; }
  }
  const out = new THREE.Color(melhor || reserva);
  out.getHSL(_hsl, THREE.SRGBColorSpace);
  out.setHSL(_hsl.h, Math.max(0.85, _hsl.s), clamp(_hsl.l, 0.5, 0.6), THREE.SRGBColorSpace);
  return out;
}

// ───────────────────────── carga (só rede) ─────────────────────────
// Separada da aplicação: se a rede demorar demais o jogo desiste e segue no
// visual clássico, e um carregamento que chegue atrasado nunca mexe na cena.
export async function carregarVisual({ aoProgresso } = {}) {
  const manager = new THREE.LoadingManager();
  manager.onProgress = (url, a, b) => aoProgresso?.(a / Math.max(1, b), url.split("/").pop());
  const U = {
    uTime: { value: 0 }, uGoal: { value: 0 },
    uEnergy: { value: new THREE.Color(0.1, 0.75, 1) }, uRival: { value: new THREE.Color(1, 0.35, 0.05) },
    uBall: { value: V(0, 0.28, 0) }, uPlayer: { value: V() },
    uRip: { value: Array.from({ length: 8 }, () => new THREE.Vector4(0, 0, 0, -99)) },
    uHits: { value: Array.from({ length: 4 }, () => new THREE.Vector4(0, 0, 0, -99)) },
    // Quantas ondas/impactos ainda correm: com zero, o gramado e a gaiola pulam o laço
    uRipVivas: { value: 0 }, uHitsVivos: { value: 0 },
  };
  const [arena, hdr] = await Promise.all([loadArena(manager, U), new RGBELoader(manager).loadAsync(ENV_URL)]);
  return { U, arena, hdr };
}

// ───────────────────────── pós-imagens dos dribles ─────────────────────────
// O boneco do jogo é uma hierarquia de ~100 peças rígidas. Clonar a hierarquia
// a cada pós-imagem custaria ~100 draw calls por fantasma; aqui a pose do
// instante é "assada" numa malha só (posição + normal em espaço de mundo), e
// cada fantasma vira um draw call.
const _nm = new THREE.Matrix3();
class Fantasmas {
  constructor(scene, slots = 6) {
    this.itens = [];
    this.limite = slots;
    this.k = 0;
    this._lista = [];
    for (let i = 0; i < slots; i++) {
      const geo = new THREE.BufferGeometry();
      const mat = fresnelAdditive({ color: [0.2, 0.7, 1], power: 2.6, inflate: 0.006, base: 0.03 });
      const m = new THREE.Mesh(geo, mat);
      m.frustumCulled = false; m.visible = false; m.renderOrder = 5; m.matrixAutoUpdate = false;
      m.userData.noAO = true;
      scene.add(m);
      this.itens.push({ m, geo, mat, capV: 0, capI: 0, pos: null, nor: null, idx: null, vida: 0, vida0: 1, op: 1 });
    }
  }
  spawn(c, cor, vida = 0.38, op = 0.8) {
    const n = Math.min(this.limite, this.itens.length);
    if (n <= 0 || !c || !c.root) return;
    const it = this.itens[this.k % n];
    this.k = (this.k + 1) % n;
    c.root.updateMatrixWorld(true);
    const lista = this._lista; lista.length = 0;
    let nV = 0, nI = 0;
    // Personagem anime (visual/elenco.js): a malha tem esqueleto, então quem
    // assa a pose é ele, a partir da versão simplificada.
    const anime = c.anime && c.anime.fantasma ? c.anime.fantasma() : null;
    if (anime) { nV = anime.nV; nI = anime.nI; }
    else c.root.traverseVisible((o) => {
      if (!o.isMesh || o.isSkinnedMesh || o.isInstancedMesh || o.userData.cfOverlay) return;
      const g = o.geometry, mat = o.material;
      if (!g || !g.attributes.position || !g.attributes.normal || Array.isArray(mat)) return;
      if (g.attributes.position.isInterleavedBufferAttribute || g.attributes.normal.isInterleavedBufferAttribute) return;
      if (mat && mat.transparent && mat.opacity < 0.35) return;          // decalques quase invisíveis
      lista.push(o);
      nV += g.attributes.position.count;
      nI += g.index ? g.index.count : g.attributes.position.count;
    });
    if (!nV) return;
    if (it.capV < nV || it.capI < nI) {
      it.capV = Math.ceil(nV * 1.2); it.capI = Math.ceil(nI * 1.2);
      it.pos = new Float32Array(it.capV * 3); it.nor = new Float32Array(it.capV * 3); it.idx = new Uint32Array(it.capI);
      it.geo.dispose();
      it.geo = new THREE.BufferGeometry();
      it.geo.setAttribute("position", new THREE.BufferAttribute(it.pos, 3).setUsage(THREE.DynamicDrawUsage));
      it.geo.setAttribute("normal", new THREE.BufferAttribute(it.nor, 3).setUsage(THREE.DynamicDrawUsage));
      it.geo.setIndex(new THREE.BufferAttribute(it.idx, 1).setUsage(THREE.DynamicDrawUsage));
      it.m.geometry = it.geo;
    }
    const P = it.pos, N = it.nor, I = it.idx;
    let v = 0, ii = 0;
    if (anime) { anime.assar(P, N, I); v = nV; ii = nI; }
    for (const o of lista) {
      const g = o.geometry, pa = g.attributes.position.array, na = g.attributes.normal.array, cnt = g.attributes.position.count;
      const e = o.matrixWorld.elements;
      _nm.getNormalMatrix(o.matrixWorld); const q = _nm.elements;
      for (let i = 0, a = 0, b = v * 3; i < cnt; i++, a += 3, b += 3) {
        const x = pa[a], y = pa[a + 1], z = pa[a + 2];
        P[b] = e[0] * x + e[4] * y + e[8] * z + e[12];
        P[b + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
        P[b + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
        const nx = na[a], ny = na[a + 1], nz = na[a + 2];
        let mx = q[0] * nx + q[3] * ny + q[6] * nz, my = q[1] * nx + q[4] * ny + q[7] * nz, mz = q[2] * nx + q[5] * ny + q[8] * nz;
        const l = Math.hypot(mx, my, mz);
        // normal nula viraria NaN no normalize() do shader do fantasma
        if (l > 1e-8) { N[b] = mx / l; N[b + 1] = my / l; N[b + 2] = mz / l; }
        else { N[b] = 0; N[b + 1] = 1; N[b + 2] = 0; }
      }
      if (g.index) { const ia = g.index.array; for (let i = 0; i < ia.length; i++) I[ii++] = ia[i] + v; }
      else for (let i = 0; i < cnt; i++) I[ii++] = v + i;
      v += cnt;
    }
    const at = it.geo.attributes;
    at.position.clearUpdateRanges(); at.position.addUpdateRange(0, v * 3); at.position.needsUpdate = true;
    at.normal.clearUpdateRanges(); at.normal.addUpdateRange(0, v * 3); at.normal.needsUpdate = true;
    it.geo.index.clearUpdateRanges(); it.geo.index.addUpdateRange(0, ii); it.geo.index.needsUpdate = true;
    it.geo.setDrawRange(0, ii);
    it.mat.userData.u.uColor.value.copy(cor).multiplyScalar(1.4);
    it.vida = it.vida0 = vida; it.op = op;
    it.m.visible = true;
  }
  update(dt, time) {
    for (const it of this.itens) {
      if (!it.m.visible) continue;
      it.vida -= dt;
      if (it.vida <= 0) { it.m.visible = false; continue; }
      const k = it.vida / it.vida0, u = it.mat.userData.u;
      u.uOpacity.value = Math.pow(k, 1.4) * it.op;
      u.uInflate.value = 0.006 + (1 - k) * 0.03;
      u.uTime.value = time;
    }
  }
}

// ───────────────────────── halos dos refletores ─────────────────────────
// No desenho direto (celular) não há bloom, e o refletor vira um retângulo
// branco chapado. Aqui cada lâmpada ganha um brilho macio: um ponto por
// lâmpada, todos num draw call só, testando profundidade (quem passa na frente
// tapa o brilho). O brilho some quando a câmera vê a lâmpada por trás.
//
// As lâmpadas vêm do Blender fundidas numa malha só: os centros saem das peças
// conexas dela (vértices ligados por triângulo ou na mesma posição).
function centrosDasPecas(malha) {
  const g = malha.geometry, pos = g.attributes.position, idx = g.index, n = pos.count;
  const pai = new Int32Array(n);
  for (let i = 0; i < n; i++) pai[i] = i;
  const raiz = (i) => { while (pai[i] !== i) { pai[i] = pai[pai[i]]; i = pai[i]; } return i; };
  const une = (a, b) => { a = raiz(a); b = raiz(b); if (a !== b) pai[a] = b; };
  if (idx) for (let i = 0; i + 2 < idx.count; i += 3) { une(idx.getX(i), idx.getX(i + 1)); une(idx.getX(i), idx.getX(i + 2)); }
  const mesmaPos = new Map();
  for (let i = 0; i < n; i++) {
    const k = `${Math.round(pos.getX(i) * 100)},${Math.round(pos.getY(i) * 100)},${Math.round(pos.getZ(i) * 100)}`;
    const j = mesmaPos.get(k);
    if (j === undefined) mesmaPos.set(k, i); else une(i, j);
  }
  const soma = new Map();
  for (let i = 0; i < n; i++) {
    const r = raiz(i);
    let s = soma.get(r);
    if (!s) { s = [0, 0, 0, 0]; soma.set(r, s); }
    s[0] += pos.getX(i); s[1] += pos.getY(i); s[2] += pos.getZ(i); s[3]++;
  }
  malha.updateMatrixWorld(true);
  return [...soma.values()].map((s) => V(s[0] / s[3], s[1] / s[3], s[2] / s[3]).applyMatrix4(malha.matrixWorld));
}

function criarHalos(arena, scene) {
  let malha = null;
  arena.root.traverse((o) => { if (!malha && o.isMesh && o.material === arena.M.FX_Lamp) malha = o; });
  if (!malha) return null;
  const centros = centrosDasPecas(malha);
  if (!centros.length || centros.length > 400) return null;      // malha inesperada: melhor sem halo
  const pos = new Float32Array(centros.length * 3), nor = new Float32Array(centros.length * 3);
  centros.forEach((c, i) => {
    pos.set([c.x, c.y, c.z], i * 3);
    const d = V(-c.x, 0, -c.z).normalize();                        // as lâmpadas olham para o campo
    nor.set([d.x, d.y, d.z], i * 3);
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("aNor", new THREE.BufferAttribute(nor, 3));
  // O sprite cobre só até onde o halo ainda aparece (K = 0,55 do raio antigo).
  // O véu largo e fraco (5%) que ia até a borda saiu: medido no Redmi, os 38
  // sprites cheios custavam 3,5 a 6,7 ms por quadro só de pixels somados, e
  // com 0,55 do tamanho são 30% dos pixels para o mesmo miolo e a mesma auréola.
  const K = 0.55;
  const mat = new THREE.ShaderMaterial({
    uniforms: { uPx: { value: 800 }, uCor: { value: new THREE.Color(1.0, 0.93, 0.82) }, uI: { value: 1 }, uTam: { value: 18 * K } },
    vertexShader: /* glsl */`
      attribute vec3 aNor; uniform float uPx, uTam; varying float vK;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vec4 mv = viewMatrix * wp;
        gl_Position = projectionMatrix * mv;
        vK = smoothstep(-0.15, 0.45, dot(normalize(cameraPosition - wp.xyz), aNor));
        gl_PointSize = vK > 0.0 ? clamp(uTam * uPx / -mv.z, 2.0, 160.0) : 0.0;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uCor; uniform float uI; varying float vK;
      void main(){
        vec2 q = gl_PointCoord * 2.0 - 1.0;
        float r2 = dot(q, q);
        if (r2 > 1.0) discard;
        // raio na escala de antes (o sprite encolheu, o halo não): miolo
        // (~1,4 m) + auréola, com a borda apagando suave
        float f = r2 * ${(K * K).toFixed(4)};
        float h = (exp(-f * 40.0) * 0.85 + exp(-f * 9.0) * 0.12) * (1.0 - r2);
        gl_FragColor = vec4(uCor * h * vK * uI, 1.0);
      }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  const pts = new THREE.Points(g, mat);
  pts.frustumCulled = false; pts.renderOrder = 7; pts.userData.noAO = true;
  scene.add(pts);
  return pts;
}

// Sombras de contato (celular). No Redmi a passada do mapa de sombra custava
// 5 a 7 ms por quadro, e o que ela desenhava era só a bola, as traves e os
// postes: os atletas de longe já não projetavam sombra (sombraAte do elenco).
// Sem mapa de sombra, um disco escuro e macio sob cada atleta e sob a bola,
// num draw call só, que ainda aterra todos eles em vez de um ou dois.
function criarSombrasContato(scene, max) {
  const g = new THREE.PlaneGeometry(1, 1);
  g.rotateX(-Math.PI / 2);
  const forca = new THREE.InstancedBufferAttribute(new Float32Array(max), 1);
  g.setAttribute("aForca", forca);
  const mat = new THREE.ShaderMaterial({
    vertexShader: /* glsl */`
      attribute float aForca; varying vec2 vQ; varying float vF;
      void main(){
        vQ = uv * 2.0 - 1.0; vF = aForca;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */`
      varying vec2 vQ; varying float vF;
      void main(){
        float r = dot(vQ, vQ);
        if (r > 1.0) discard;
        // miolo escuro e borda macia (com 1-r² a sombra sumia no gramado)
        float a = smoothstep(1.0, 0.2, sqrt(r));
        gl_FragColor = vec4(0.0, 0.0, 0.0, a * vF);
      }`,
    transparent: true, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  mat.userData.cfCru = true;               // preto não precisa de tone mapping
  const mesh = new THREE.InstancedMesh(g, mat, max);
  mesh.frustumCulled = false; mesh.renderOrder = 1; mesh.count = 0;
  mesh.userData.noAO = true; mesh.userData.cfOverlay = true;
  scene.add(mesh);
  const m4 = new THREE.Matrix4(), pos = new THREE.Vector3(), esc = new THREE.Vector3(), q = new THREE.Quaternion();
  let n = 0;
  const por = (x, z, alt, diam, f) => {
    if (n >= max || !(f > 0.01)) return;
    // no ar a sombra abre e clareia
    const k = 1 + Math.max(0, alt) * 0.35;
    m4.compose(pos.set(x, 0.015, z), q, esc.set(diam * k, 1, diam * k));
    mesh.setMatrixAt(n, m4);
    forca.array[n] = f / (k * k);
    n++;
  };
  return {
    mesh,
    atualizar(chars, emCampo, bola) {
      n = 0;
      for (const c of chars) {
        if (!emCampo(c)) continue;
        const p = c.root.position, s = c.root.scale.x || 1;
        por(p.x, p.z, p.y, 1.15 * s, 0.62 * Math.max(0, 1 - p.y / 3));
      }
      if (bola) por(bola.x, bola.z, bola.y - 0.22, 0.6, 0.6 * Math.max(0, 1 - (bola.y - 0.22) / 5));
      mesh.count = n;
      mesh.instanceMatrix.needsUpdate = true;
      forca.needsUpdate = true;
    },
  };
}

// ───────────────────────── aplicação ─────────────────────────
// `direto`: sem composer, a cena vai direto para a tela (celular; ver
// createPostDireto em post.js). O canvas tem que ter nascido com antialias.
export function aplicarVisual(kit, { renderer, scene, camera, luzes = {}, gfx = "alto", direto = false }) {
  const { U, arena, hdr } = kit;
  let Q = QUALIDADE[gfx] || QUALIDADE.alto;
  const Q0 = Q;

  // cena
  scene.add(arena.group);
  // O que é fixo no chão e a poeira dos feixes saem numa textura, uma vez (arena.js)
  if (arena.assar) arena.assar(renderer);
  arena.sky.userData.noAO = true;
  arena.crowd.userData.noAO = true;        // 14 mil torcedores não precisam de AO
  const pm = new THREE.PMREMGenerator(renderer);
  scene.environment = pm.fromEquirectangular(hdr).texture;
  scene.environmentIntensity = 0.5;
  hdr.dispose(); pm.dispose();
  // Celular: o reflexo do ambiente (IBL) em todo material PBR da arena custava
  // ~4,5 ms de 23 por quadro no Redmi (duas amostras de mapa filtrado por pixel)
  // e, lado a lado, a arena sem ele sai igual: o que muda é a bola, que escurece.
  // Então ele fica só na bola (ver prepararBola), que ocupa poucos pixels.
  const envBola = scene.environment;
  if (direto) scene.environment = null;
  scene.background = null;
  scene.fog = new THREE.FogExp2(0x070b18, 0.0019);
  camera.far = 3000; camera.updateProjectionMatrix();
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.info.autoReset = false;        // o composer faz várias passadas; zeramos por quadro

  // luz: somatório dos refletores com sombra, dois contraluzes e IBL noturno
  const { hemi, sol, lobby } = luzes;
  if (hemi) { hemi.color.set(0x4a64a0); hemi.groundColor.set(0x0b0d12); hemi.intensity = 0.35; }
  if (sol) {
    sol.color.set(0xfff0de); sol.intensity = 2.7;
    sol.position.set(26, 62, 20); sol.target.position.set(0, 0, 0); sol.target.updateMatrixWorld();
    Object.assign(sol.shadow.camera, { left: -42, right: 42, top: 54, bottom: -54, near: 10, far: 150 });
    sol.shadow.camera.updateProjectionMatrix();
    sol.shadow.bias = -0.0003; sol.shadow.normalBias = 0.035;
  }
  const lobbyI = lobby ? lobby.intensity : 0;
  const rim = new THREE.DirectionalLight(0xa8ccff, 1.35); rim.position.set(-34, 40, -42);
  const rim2 = new THREE.DirectionalLight(0xffdcc0, 0.75); rim2.position.set(-22, 34, 46);
  scene.add(rim, rim2);

  const post = direto ? createPostDireto(renderer, scene, camera) : createPost(renderer, scene, camera, { gtao: Q.gtao });
  post.configure(Q);
  post.syncSize();
  // Sem bloom, os refletores ganham halo próprio (ver criarHalos).
  const halos = direto ? criarHalos(arena, scene) : null;
  // Celular sem mapa de sombra (index.html desliga no desenho direto): sombras
  // de contato no lugar (ver criarSombrasContato).
  const sombras = direto ? criarSombrasContato(scene, 16) : null;
  // A luz de estúdio do lobby fica em intensidade 0 durante o jogo, mas luz
  // apagada continua sendo calculada em cada pixel do gramado, da torcida e da
  // arquibancada: no Redmi eram 3,8 ms por quadro. Os atletas anime têm luz
  // própria (não usam as da cena), então no celular ela sai de vez.
  if (direto && lobby) lobby.visible = false;
  // Gaiola do campo de força: no celular só calcula a grade onde ela acende
  // (ver FX_Field em arena.js).
  if (direto && arena.M.FX_Field) {
    arena.M.FX_Field.defines = Object.assign({}, arena.M.FX_Field.defines, { CF_LEVE: 1 });
    arena.M.FX_Field.needsUpdate = true;
  }

  // efeitos
  const fx = {
    parts: new Particles(scene, Q0.particulas),
    rings: new Rings(scene, 18),
    trilhaBola: new Trail(scene, { n: 56, width: 0.32 }),
    trilhaPe: new Trail(scene, { n: 28, width: 0.14 }),
    runa: makeRune(scene),
    raios: new Lightning(scene),
    // Luzes de flash (gol, chute forte): no celular não. Apagadas na maior
    // parte do tempo, custavam 2,3 ms por quadro no Redmi pelo mesmo motivo
    // da luz do lobby.
    luzes: Q0.luzes > 0 && !direto ? new FlashLights(scene, Q0.luzes) : null,
    fantasmas: new Fantasmas(scene, 6),
  };
  fx.fantasmas.limite = Q.fantasmas;
  for (const o of [fx.parts.points, fx.trilhaBola.mesh, fx.trilhaPe.mesh, fx.runa, fx.raios.lines]) o.userData.noAO = true;

  // Aura do super chute: cada peça do boneco ganha uma cópia inflada, aditiva,
  // pendurada nela mesma (segue a animação sem custo de CPU). O boneco do jogo
  // é feito de caixas: num fresnel de frente a face inteira acenderia e o
  // jogador sumiria num borrão. Só a casca de trás aparece, e só onde passa da
  // silhueta: vira um contorno de energia em volta do corpo.
  const auraMat = fresnelAdditive({ color: [0.2, 0.7, 1], power: 1.4, inflate: 0.04, base: 0.4 });
  auraMat.side = THREE.BackSide;
  // Um objeto invisível com o material de fantasma/aura: o renderer.compile do
  // arranque compila o programa agora, não no primeiro drible.
  const aquecer = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.01, 0.01), auraMat);
  aquecer.visible = false; aquecer.position.set(0, -60, 0); aquecer.userData.cfOverlay = true;
  scene.add(aquecer);

  // bola
  let bolaU = null;

  // ───── estado ─────
  const S = {
    T: 0,                  // relógio real (s)
    goalFlash: 0, excite: 0.15, punch: 0, aberr: 0, flash: 0, carga: 0,
    banner: "", bannerAte: 0,
    tarefas: [],
    placar: [0, 0], placarOk: false,
    times: [null, null], timeHeroi: -1,
    cores: [new THREE.Color(0.1, 0.75, 1), new THREE.Color(1, 0.35, 0.05)],
    super: false, superDisparo: -9, cometa: false, heroiAura: null, auraLista: [],
    ultimoChute: -9, ultimoToque: -9, ultimoQuique: -9, ultimaParede: -9, brilhoBola: 0,
    corBola: new THREE.Color(0.1, 0.75, 1),
    corForcada: null, corTrailer: new THREE.Color(),   // trailer: a cor do atleta em cena
    quadroPlaca: -9,
  };
  const B = { p: V(), v: V(), vAnt: V(), ok: false, parado: 0, quieto: 0 };
  // Chute em julgamento (ver acompanharBola).
  const CAND = { on: false, c: null, sp: 0, t: 0, d0: 0, p: V() };
  const distPlana = (c, p) => Math.hypot(p.x - c.root.position.x, p.z - c.root.position.z);
  // Nos dribles o jogo leva a bola "na mão" (pedalada, elástico, puxadinha...),
  // e o drible já tem os efeitos dele.
  const driblando = (c) => typeof c.state === "string" && c.state.startsWith("dribble_");
  const porChar = new WeakMap();
  let ripK = 0, hitK = 0;
  // O contador de vivas acende na hora (o quadro() recontará): uma onda criada
  // fora do quadro() — o carrinho, por exemplo — aparece já no próximo desenho.
  const ripple = (x, z, str = 1) => { U.uRip.value[ripK].set(x, str, z, U.uTime.value); ripK = (ripK + 1) % 8; U.uRipVivas.value = Math.min(8, U.uRipVivas.value + 1); };
  const cageHit = (p) => { U.uHits.value[hitK].set(p.x, p.y, p.z, U.uTime.value); hitK = (hitK + 1) % 4; U.uHitsVivos.value = Math.min(4, U.uHitsVivos.value + 1); };
  const depois = (seg, fn) => S.tarefas.push({ t: S.T + seg, fn });
  const fxN = (n) => Math.max(1, Math.round(n * Q.fx));

  const tA = V(), tB = V(), tC = V(), tD = V();
  const corTmp = new THREE.Color();

  const iterChars = (E) => (E.chars instanceof Map ? E.chars.values() : E.chars || []);
  const emCampo = (c) => c && c.root && c.root.visible && c.root.position.y > -5;
  // No trailer de abertura (E.trailer) os efeitos rodam como numa partida, e a
  // cor é a do atleta em cena (E.corHeroi) em vez da do time.
  const emJogo = (E) => !!E.trailer || E.modo === "match" || E.modo === "training" || E.modo === "multiplayer";
  const corDe = (c) => S.corForcada || (c && (c.team === 0 || c.team === 1) ? S.cores[c.team] : S.cores[Math.max(0, S.timeHeroi)]);
  function pe(c, out, lado) {
    const i = lado ?? (c.foot === -1 ? 0 : 1);
    const fg = c.legs && c.legs[i] && c.legs[i].footGroup;
    if (fg) return fg.localToWorld(out.set(0, -0.06, 0.1));
    return out.copy(c.root.position).setY(0.12);
  }
  function peito(c, out) {
    const t = c.torsoGroup || c.chest;
    if (t) return t.localToWorld(out.set(0, 0.12, 0.05));
    return out.copy(c.root.position).setY(1.4);
  }
  function maisPerto(E, p, maxD) {
    let melhor = null, dm = maxD * maxD;
    for (const c of iterChars(E)) {
      if (!emCampo(c)) continue;
      const dx = c.root.position.x - p.x, dz = c.root.position.z - p.z, d = dx * dx + dz * dz;
      if (d < dm) { dm = d; melhor = c; }
    }
    return melhor;
  }
  function luzSegurada(pos, cor, I) {
    if (!fx.luzes) return;
    fx.luzes.hold(fx.luzes.items.length - 1, pos, cor, I);
  }
  function luzFlash(pos, cor, pico, vida) { if (fx.luzes) fx.luzes.flash(pos, cor, pico, vida); }

  // ───── times e cores ─────
  function aplicarTimes(E) {
    const t0 = E.times[0], t1 = E.times[1], h = E.timeHeroi | 0;
    if (t0 === S.times[0] && t1 === S.times[1] && h === S.timeHeroi) return;
    S.times[0] = t0; S.times[1] = t1; S.timeHeroi = h;
    const c0 = corDeEnergia(t0, "#19b8ff"), c1 = corDeEnergia(t1, "#ff4a1f");
    // dois times da mesma cor: o rival vai para o lado oposto do círculo
    const h0 = {}, h1 = {};
    c0.getHSL(h0, THREE.SRGBColorSpace); c1.getHSL(h1, THREE.SRGBColorSpace);
    let dh = Math.abs(h0.h - h1.h); dh = Math.min(dh, 1 - dh);
    if (dh < 0.09) (h === 0 ? c1 : c0).setHSL(((h === 0 ? h0.h : h1.h) + 0.5) % 1, 0.9, 0.55, THREE.SRGBColorSpace);
    S.cores[0].copy(c0); S.cores[1].copy(c1);
    const meu = S.cores[h], rival = S.cores[1 - h];
    U.uEnergy.value.copy(meu); U.uRival.value.copy(rival);
    arena.M.FX_EmitTeam.color.copy(meu).multiplyScalar(6);
    fx.runa.material.uniforms.uColor.value.copy(meu).multiplyScalar(2.5);
    fx.raios.setColor(meu, 5);
    fx.trilhaPe.setColor(meu, 2.6);
    S.corBola.copy(meu);
    const prim = (t, reserva) => new THREE.Color(t && t.primary ? t.primary : reserva).toArray();
    arena.crowd.setTeams(prim(t0, "#1a8cff"), prim(t1, "#ff3b1f"));
    S.quadroPlaca = -9;
  }

  // ───── eventos ─────
  // `desde`: onde a bola estava no instante do chute (o rastro nasce ali).
  function chute(c, sp, vel, desde = B.p) {
    const e = corDe(c);
    pe(c, tA);
    tB.copy(vel).setY(0); if (tB.lengthSq() < 1e-4) tB.set(0, 0, 1); tB.normalize();
    S.corBola.copy(e); S.ultimoChute = S.T;
    if (sp >= 36) { superImpacto(c, tA, tB, e, desde); return; }
    if (sp >= 21) {
      S.punch = Math.max(S.punch, 0.25); S.aberr = Math.max(S.aberr, 0.25);
      fx.rings.spawn(tA, { camera, color: e, r0: 0.2, r1: 3.2, life: 0.45, thick: 0.06, ticks: 16, intensity: 4 });
      fx.rings.spawn(tC.set(tA.x, 0.05, tA.z), { normal: CIMA, color: e, r0: 0.3, r1: 4.5, life: 0.6, thick: 0.04, ticks: 24, intensity: 2.5 });
      fx.parts.burst(tA, fxN(70), corTmp.copy(e).multiplyScalar(2.5), { speed: 7, size: 0.14, life: 0.55, dir: tB });
      luzFlash(tA, e, 70, 0.3);
      ripple(tA.x, tA.z, 1);
      S.brilhoBola = 0.55;
      fx.trilhaBola.width = 0.34; fx.trilhaBola.setColor(e, 3.5);
    } else {
      fx.rings.spawn(tA, { camera, color: e, r0: 0.1, r1: 1.4, life: 0.35, thick: 0.08, intensity: 3 });
      fx.parts.burst(tA, fxN(30), corTmp.copy(e).multiplyScalar(2), { speed: 4, size: 0.1, life: 0.4, dir: tB });
      S.brilhoBola = Math.max(S.brilhoBola, 0.25);
      fx.trilhaBola.width = 0.22; fx.trilhaBola.setColor(e, 3);
    }
    fx.trilhaBola.start(desde);
    if (desde !== B.p) fx.trilhaBola.push(B.p);
  }

  function superImpacto(c, foot, dir, e, desde = B.p) {
    if (S.T - S.superDisparo < 0.4) return;
    S.superDisparo = S.T; S.ultimoChute = S.T;
    S.punch = 1; S.aberr = 0.45; S.flash = Math.max(S.flash, 0.14);
    fx.rings.spawn(foot, { camera, color: e, r0: 0.3, r1: 7, life: 0.7, thick: 0.035, ticks: 24, intensity: 2.2 });
    fx.rings.spawn(foot, { camera, color: BRANCO, r0: 0.2, r1: 3.2, life: 0.3, thick: 0.05, intensity: 1.5 });
    fx.rings.spawn(tC.set(foot.x, 0.05, foot.z), { normal: CIMA, color: e, r0: 0.5, r1: 11, life: 1.1, thick: 0.03, ticks: 36, intensity: 3.5 });
    fx.parts.burst(foot, fxN(220), corTmp.copy(e).multiplyScalar(2.6), { speed: 14, up: 0.2, size: 0.18, life: 0.9, drag: 2.2, grav: -3 });
    fx.parts.burst(foot, fxN(60), corTmp.setRGB(2, 2, 2), { speed: 9, size: 0.11, life: 0.5, dir });
    luzFlash(foot, e, 90, 0.5);
    ripple(foot.x, foot.z, 2.2);
    fx.trilhaBola.width = 0.6; fx.trilhaBola.setColor(e, 6); fx.trilhaBola.start(desde);
    if (desde !== B.p) fx.trilhaBola.push(B.p);
    S.corBola.copy(e);
  }

  function toque(c) {
    const e = corDe(c);
    fx.parts.burst(B.p, fxN(6), corTmp.copy(e).multiplyScalar(2.2), { speed: 2.2, up: 0.4, size: 0.1, life: 0.35, grav: -2 });
  }

  function quique(p, vy) {
    if (S.T - S.ultimoQuique < 0.12) return;
    S.ultimoQuique = S.T;
    ripple(p.x, p.z, Math.min(1, vy / 8));
    fx.parts.burst(tA.set(p.x, 0.05, p.z), fxN(10), corTmp.copy(S.corBola).multiplyScalar(1.6), { speed: 2.5, up: 0.5, size: 0.1, life: 0.4 });
  }

  function parede(p, forca) {
    if (S.T - S.ultimaParede < 0.15) return;
    S.ultimaParede = S.T;
    tA.copy(p);
    if (Math.abs(p.x) > FIELD.HW - 1) tA.x = Math.sign(p.x) * FIELD.HW;
    else if (Math.abs(p.z) > FIELD.HH - 1) tA.z = Math.sign(p.z) * FIELD.HH;
    else tA.y = FIELD.CEIL;
    cageHit(tA);
    const n = clamp(forca / 10, 0.3, 1.5);
    fx.parts.burst(tA, fxN(Math.round(24 * n)), corTmp.copy(S.corBola).multiplyScalar(2.2), { speed: 4 * n, size: 0.11, life: 0.45 });
    fx.rings.spawn(tA, { camera, color: S.corBola, r0: 0.1, r1: 1.6 * n, life: 0.3, thick: 0.08, intensity: 2.5 });
  }

  function gol(time, p) {
    const e = S.cores[time] || S.corBola;
    S.goalFlash = 1; S.excite = 1; S.flash = Math.max(S.flash, 0.25);
    S.banner = "GOL!"; S.bannerAte = S.T + 4.5; S.quadroPlaca = -9;
    const sz = Math.sign(p.z) || 1, gz = sz * FIELD.HH;
    fx.parts.burst(p, fxN(420), corTmp.copy(e).multiplyScalar(3), { speed: 13, up: 0.8, size: 0.2, life: 1.3, drag: 1.4, grav: -5 });
    fx.parts.burst(p, fxN(140), corTmp.setRGB(3, 3, 3), { speed: 8, up: 1, size: 0.12, life: 0.9 });
    fx.rings.spawn(tA.set(p.x, 2, gz), { normal: FRENTE_Z, color: e, r0: 0.5, r1: 14, life: 1.2, thick: 0.03, ticks: 40, intensity: 5 });
    fx.rings.spawn(tA.set(p.x, 0.05, gz - sz), { normal: CIMA, color: e, r0: 0.5, r1: 22, life: 1.6, thick: 0.02, intensity: 4 });
    arena.M.FX_Net.uniforms.uNetHit.value.set(p.x, p.y, p.z, U.uTime.value);
    cageHit(tA.set(p.x, p.y + 1, gz));
    ripple(p.x, gz - sz * 0.5, 3);
    luzFlash(p, e, 160, 1.2);
    fx.trilhaBola.stop();
    // fogos sobre a arquibancada
    for (let k = 0; k < 9; k++) {
      depois(0.25 + k * 0.28 + Math.random() * 0.15, () => {
        const a = Math.random() * Math.PI * 2, r = 60 + Math.random() * 15;
        tD.set(Math.cos(a) * r, 34 + Math.random() * 12, Math.sin(a) * r * 1.25);
        const cc = Math.random() < 0.7 ? corTmp.copy(e) : corTmp.setRGB(1, 0.85, 0.4);
        fx.parts.burst(tD, fxN(120), cc.multiplyScalar(4), { speed: 11, up: 0, size: 0.9, life: 1.6, drag: 1.2, grav: -3 });
      });
    }
  }

  // ───── super chute (só offline: o jogo manda o estado da câmera lenta) ─────
  function ligarAura(c, cor) {
    desligarAura();
    if (!c || !c.root) return;
    // Personagem anime: a aura dele é a própria malha inflada, no mesmo esqueleto.
    if (c.anime) { c.anime.ligarAura(cor); S.auraAnime = c.anime; S.heroiAura = c; return; }
    auraMat.userData.u.uColor.value.copy(cor).multiplyScalar(1.6);
    const alvo = [];
    c.root.traverseVisible((o) => {
      if (o.isMesh && !o.userData.cfOverlay && o.geometry && o.geometry.attributes.normal) alvo.push(o);
    });
    for (const o of alvo) {
      const a = new THREE.Mesh(o.geometry, auraMat);
      a.userData.cfOverlay = true; a.userData.noAO = true;
      a.renderOrder = 5; a.castShadow = false; a.receiveShadow = false;
      o.add(a);
      S.auraLista.push(a);
    }
    S.heroiAura = c;
  }
  function desligarAura() {
    for (const a of S.auraLista) if (a.parent) a.parent.remove(a);
    S.auraLista.length = 0;
    if (S.auraAnime) { S.auraAnime.desligarAura(); S.auraAnime = null; }
    S.heroiAura = null;
  }

  function superCarga(E, realDt) {
    const h = E.heroi;
    if (!h || !h.root) return;
    const e = corDe(h), lv = clamp(E.superFrac || 0, 0, 1);
    if (!S.super) {
      S.super = true;
      ligarAura(h, e);
      fx.runa.visible = true; fx.runa.material.uniforms.uSpin.value = 1;
      // runa e raios na cor de quem carrega (no jogo é a mesma do time do herói)
      fx.runa.material.uniforms.uColor.value.copy(e).multiplyScalar(2.5);
      fx.raios.setColor(e, 5);
    }
    S.carga = lv;
    if (S.auraAnime) S.auraAnime.cargaAura(lv, U.uTime.value);
    const u = auraMat.userData.u;
    u.uOpacity.value = 0.45 + lv * 0.55; u.uTime.value = U.uTime.value;
    u.uInflate.value = 0.035 + lv * 0.035;
    fx.runa.position.set(h.root.position.x, 0.03, h.root.position.z);
    fx.runa.scale.setScalar(1.5 + lv * 6);
    fx.runa.material.uniforms.uI.value = 0.4 + lv * 1.6;
    // partículas convergindo para a bola
    const n = Math.round((2 + lv * 5) * Q.fx);
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2, r = 2.2 + Math.random() * 2.2, hh = Math.random() * 3;
      tC.set(B.p.x + Math.cos(a) * r, hh, B.p.z + Math.sin(a) * r);
      tD.copy(B.p).sub(tC).multiplyScalar(2.4);
      fx.parts.emit(tC, tD, corTmp.copy(e).multiplyScalar(2 + lv * 2), 0.07 + lv * 0.05, 0.42, 0, 0);
    }
    if (S.T - (S.ultRipCarga || 0) > 0.45) { S.ultRipCarga = S.T; ripple(h.root.position.x, h.root.position.z, 0.7 + lv); }
    luzSegurada(tC.copy(B.p).setY(0.6), e, lv * 40);
    peito(h, tD);
    fx.raios.update(realDt, lv > 0.2, tD, 2.6);
  }

  function superFim(E) {
    S.super = false; S.carga = 0;
    desligarAura();
    fx.runa.visible = false;
    fx.raios.update(0, false, B.p);
    luzSegurada(B.p, S.corBola, 0);
    const h = E.heroi;
    if (h && h.anime) h.anime.clarao(1);          // as linhas de energia estouram no disparo
    if (E.superVoando && h && h.root) {
      pe(h, tA);
      tB.copy(B.v).setY(0); if (tB.lengthSq() < 1e-4) h.root.getWorldDirection(tB); tB.setY(0).normalize();
      superImpacto(h, tA, tB, corDe(h));
    }
  }

  // ───── bola: deduz lances do movimento ─────
  function acompanharBola(dt, E) {
    const p = E.bola;
    if (!p) return;
    const jogando = emJogo(E);
    if (!B.ok || !jogando) {
      B.p.copy(p); B.v.set(0, 0, 0); B.vAnt.set(0, 0, 0); B.ok = jogando; B.parado = 0; B.quieto = 0; CAND.on = false;
      if (!jogando) fx.trilhaBola.stop();
      return;
    }
    if (dt <= 0) return;
    tA.subVectors(p, B.p);
    const d = tA.length();
    if (d < 1e-6) {                                                            // nada mudou (rede ou bola parada)
      B.parado = Math.min(0.1, B.parado + dt);
      B.quieto += dt;
      if (B.quieto > 0.25) { if (fx.trilhaBola.active) fx.trilhaBola.stop(); CAND.on = false; }   // goleiro segurou, comemoração
      return;
    }
    B.quieto = 0;
    if (d > Math.max(2.5, 75 * dt)) {                                          // saída de bola, reposição: teletransporte
      B.p.copy(p); B.v.set(0, 0, 0); B.vAnt.set(0, 0, 0); B.parado = 0; CAND.on = false; fx.trilhaBola.stop(); return;
    }
    B.vAnt.copy(B.v);
    B.v.copy(tA).divideScalar(Math.min(0.1, B.parado + dt));
    B.parado = 0;
    tD.copy(B.p);                     // onde estava no quadro anterior
    B.p.copy(p);

    const v = B.v, va = B.vAnt, sp = v.length();
    // Super chute carregando: o jogo prende a bola no pé, e o puxão até lá
    // não é lance de ninguém.
    const presa = !!E.superAtivo;

    // Um salto de velocidade perto de alguém pode ser chute, o "ímã" do
    // domínio (o jogo puxa a bola até o pé) ou a arrancada de um drible (a
    // bola vai colada no pé a 14 m/s). Os três têm a mesma cara no primeiro
    // quadro. O veredito sai ~40 ms depois, igual em qualquer taxa de quadros:
    // só o chute segue rápido E se descola de quem bateu. O puxão perde dois
    // terços da velocidade; a bola do drible fica à mesma distância do pé.
    if (CAND.on && S.T - CAND.t >= 0.04) {
      CAND.on = false;
      const c = CAND.c, passou = S.T - CAND.t;
      if (!presa && emCampo(c) && !driblando(c) && S.T - S.superDisparo > 0.4 && sp >= CAND.sp * 0.6) {
        const afastou = (distPlana(c, p) - CAND.d0) / passou;   // m/s
        if (afastou > 4 || (p.y > 1.2 && v.y > 2)) chute(c, Math.max(sp, CAND.sp), v, CAND.p);
      }
    }

    // gaiola: inversão de sentido junto da parede ou do teto
    const naParedeX = Math.abs(p.x) > FIELD.HW - 0.9 && va.x * v.x < 0 && Math.abs(va.x) > 4;
    const fora = Math.abs(p.x) > FIELD.GHW - 0.2 || p.y > FIELD.GOAL_H - 0.2;
    const naParedeZ = Math.abs(p.z) > FIELD.HH - 0.9 && va.z * v.z < 0 && Math.abs(va.z) > 4 && fora;
    const noTeto = p.y > FIELD.CEIL - 1 && va.y > 3 && v.y < 0;
    if (naParedeX || naParedeZ || noTeto) {
      parede(p, naParedeX ? Math.abs(va.x) : naParedeZ ? Math.abs(va.z) : va.y);
    } else if (!presa) {
      tB.subVectors(v, va);
      const dv = tB.length();
      if (dv > 7 && sp > 11 && !CAND.on && S.T - S.ultimoChute > 0.25 && S.T - S.superDisparo > 0.4) {
        const c = maisPerto(E, p, 3.4);
        if (c && !driblando(c)) { CAND.on = true; CAND.c = c; CAND.sp = sp; CAND.t = S.T; CAND.d0 = distPlana(c, p); CAND.p.copy(tD); }
      } else if (dv > 3 && sp > 1.5 && sp < 11 && p.y < 0.7 && S.T - S.ultimoToque > 0.28) {
        const c = maisPerto(E, p, 1.6);
        if (c) { S.ultimoToque = S.T; toque(c); }
      }
    }
    if (va.y < -2.5 && v.y > 0.3 && p.y < 0.75) quique(p, -va.y);

    // rastro
    if (fx.trilhaBola.active) {
      if (sp < 6.5) fx.trilhaBola.stop(); else fx.trilhaBola.push(p);
    }
  }

  // ───── jogadores: dribles, giros ─────
  function acompanharChars(dt, E) {
    const heroi = E.heroi;
    let roleta = null;
    for (const c of iterChars(E)) {
      if (!emCampo(c)) continue;
      let s = porChar.get(c);
      if (!s) { s = { st: "", t: 0, g: 0, rip: 0 }; porChar.set(c, s); }
      const st = c.state || "idle";
      if (st !== s.st) {
        if (s.st.startsWith("dribble_") && c === heroi) fx.trilhaPe.stop();
        if (st.startsWith("dribble_")) inicioDrible(c, st, heroi);
        s.st = st; s.t = 0; s.g = 0;
      } else s.t += dt;
      if (st.startsWith("dribble_")) {
        const perto = c === heroi || c.root.position.distanceToSquared(camera.position) < 900;
        if (perto && s.t < 0.5 && S.T - s.g > 0.085) { s.g = S.T; fx.fantasmas.spawn(c, corDe(c), 0.38, c === heroi ? 0.8 : 0.6); }
        if (c === heroi) fx.trilhaPe.push(pe(c, tA));
        if (st === "dribble_roulette" && s.t < 0.75) roleta = { c, k: s.t / 0.75 };
      }
    }
    if (!S.super) {
      if (roleta) {
        const k = Math.sin(clamp(roleta.k, 0, 1) * Math.PI);
        fx.runa.visible = true;
        fx.runa.material.uniforms.uSpin.value = 4;
        fx.runa.position.set(roleta.c.root.position.x, 0.03, roleta.c.root.position.z);
        fx.runa.scale.setScalar(2 + 4.5 * k);
        fx.runa.material.uniforms.uI.value = k * 1.4;
        fx.runa.material.uniforms.uColor.value.copy(corDe(roleta.c)).multiplyScalar(2.5);
      } else if (fx.runa.visible) fx.runa.visible = false;
    }
  }

  function inicioDrible(c, st, heroi) {
    const e = corDe(c);
    fx.rings.spawn(tA.copy(B.p), { camera, color: e, r0: 0.1, r1: st === "dribble_rainbow" ? 2.0 : 1.2, life: 0.35, ticks: st === "dribble_elastico" ? 12 : 0, intensity: 3 });
    fx.parts.burst(B.p, fxN(26), corTmp.copy(e).multiplyScalar(2.4), { speed: st === "dribble_rainbow" ? 4 : 3, up: st === "dribble_rainbow" ? 1.5 : 0.3, size: 0.11, life: 0.4 });
    if (c === heroi) { fx.trilhaPe.setColor(e, 2.6); fx.trilhaPe.start(pe(c, tB)); }
  }

  // ───── estádio ─────
  function estadio(realDt, E) {
    S.goalFlash = Math.max(0, S.goalFlash - realDt * 0.28);
    S.excite = damp(S.excite, 0.15, 0.35, realDt);
    U.uGoal.value = S.goalFlash;
    arena.crowd.userData.u.uExcite.value = S.excite;
    arena.phones.material.uniforms.uExcite.value = S.excite;
    if (S.banner && S.T > S.bannerAte) { S.banner = ""; S.quadroPlaca = -9; }
    if (S.T - S.quadroPlaca > 0.25) {
      S.quadroPlaca = S.T;
      const t0 = S.times[0], t1 = S.times[1];
      const css = (c) => "#" + corTmp.copy(c).getHexString(THREE.SRGBColorSpace);
      let clock = "--:--";
      if (typeof E.relogio === "number") {
        const s = Math.max(0, Math.ceil(E.relogio));
        clock = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
      } else if (E.modo === "training") clock = "TREINO";
      arena.board.draw({
        a: (t0 && (t0.short || t0.name)) || "CASA", b: (t1 && (t1.short || t1.name)) || "FORA",
        ca: css(S.cores[0]), cb: css(S.cores[1]),
        sa: E.placar ? E.placar[0] : 0, sb: E.placar ? E.placar[1] : 0, clock, banner: S.banner,
      });
    }
  }

  // ───── API ─────
  const api = {
    U, arena, post, fx, halos, sombras,
    get qualidadeAtual() { return Q; },
    // Para inspeção pelo console (window.cfVisual.api.depurar): estado interno
    // e o efeito de gol sob demanda. Não mexe em nada do jogo.
    depurar: { S, B, gol: (time = 0) => gol(time, B.p), renderer, scene, camera },
    // Cor de energia dos dois times (a mesma das linhas, do rastro e do gol):
    // os personagens anime usam nas linhas de energia do uniforme.
    coresTimes() { return S.cores; },

    // Trailer de abertura: fogos sobre a arquibancada, torcida acesa e um
    // texto no telão. Só efeito: não mexe em placar, bola nem jogadores.
    vinheta({ banner = "", fogos = 10, time = 0 } = {}) {
      const e = S.cores[time] || S.corBola;
      S.excite = 1; S.goalFlash = Math.max(S.goalFlash, 0.7);
      if (banner) { S.banner = banner; S.bannerAte = S.T + 4; S.quadroPlaca = -9; }
      for (let k = 0; k < fogos; k++) {
        depois(k * 0.2 + Math.random() * 0.12, () => {
          const a = Math.random() * Math.PI * 2, r = 55 + Math.random() * 18;
          tD.set(Math.cos(a) * r, 30 + Math.random() * 14, Math.sin(a) * r * 1.25);
          const sorte = Math.random();
          const cc = sorte < 0.55 ? corTmp.copy(e) : sorte < 0.8 ? corTmp.setRGB(1, 0.18, 0.6) : corTmp.setRGB(1, 0.85, 0.4);
          fx.parts.burst(tD, fxN(120), cc.multiplyScalar(4), { speed: 11, up: 0, size: 0.9, life: 1.6, drag: 1.2, grav: -3 });
        });
      }
    },

    prepararBola(mesh) {
      if (!mesh) return;
      const look = createBallLook(FIELD.BALL_R, { leve: direto });
      if (mesh.geometry) mesh.geometry.dispose();
      if (mesh.material) { if (mesh.material.map) mesh.material.map.dispose(); mesh.material.dispose(); }
      if (direto && envBola) { look.mat.envMap = envBola; look.mat.envMapIntensity = 0.5; }
      mesh.geometry = look.geo; mesh.material = look.mat;
      mesh.castShadow = true; mesh.receiveShadow = false;
      bolaU = look.U;
    },

    // `texturas: false` (o corte automático do celular, no meio da partida) não
    // mexe na anisotropia: trocá-la obriga o three.js a reenviar as três
    // texturas do gramado (1024², decodificando a imagem de novo), um tranco de
    // ~100 ms no PC e mais no celular, bem no meio do lance. Só a troca pedida
    // pelo jogador (F4) paga isso.
    qualidade(nome, { texturas = true } = {}) {
      Q = QUALIDADE[nome] || Q;
      post.configure(Q);
      // No celular a torcida era a peça mais cara (8,7 ms no Redmi, ~500 mil
      // triângulos em 0,6). Ela é afinada por igual em cada fatia da
      // arquibancada (ver buildCrowd), então 0,4 continua cheia de longe.
      arena.crowd.setDensity(direto ? Math.min(Q.torcida, 0.4) : Q.torcida);
      fx.fantasmas.limite = Q.fantasmas;
      if (!texturas) return;
      const p = arena.M.FX_Pitch;
      for (const t of [p.map, p.normalMap, p.roughnessMap]) {
        if (t && t.anisotropy !== Q.aniso) { t.anisotropy = Q.aniso; t.needsUpdate = true; }
      }
    },

    redimensionar() { post.syncSize(); },

    render() {
      renderer.info.reset();
      post.render();
    },

    // Chamado pelos efeitos antigos do jogo (substituem o fogo e a poeira).
    // `lado` = a perna que acabou de pisar (a corrida nova avisa no toque).
    passada(c, sprint, lado) {
      if (!c || !c.root || Q.fx < 0.3) return;
      const e = corDe(c);
      pe(c, tA, lado === 0 || lado === 1 ? lado : (Math.random() < 0.5 ? 0 : 1));
      const n = sprint ? 3 : 1;
      for (let k = 0; k < n; k++) {
        tB.set(rand(-0.4, 0.4), rand(0.2, 0.8), rand(-0.4, 0.4));
        fx.parts.emit(tA, tB, corTmp.copy(e).multiplyScalar(1.6), 0.09, 0.35, 2, -1);
      }
    },
    carrinho(c) {
      if (!c || !c.root) return;
      let s = porChar.get(c);
      if (!s) { s = { st: "", t: 0, g: 0, rip: 0 }; porChar.set(c, s); }
      const e = corDe(c);
      pe(c, tA);
      if (Math.random() < 0.7) {
        tB.set(rand(-1, 1), rand(0.5, 1.6), rand(-1, 1));
        fx.parts.emit(tA, tB, corTmp.copy(e).multiplyScalar(1.6), 0.12, 0.5, 2, -4);
      }
      if (S.T - s.rip > 0.22) {
        s.rip = S.T;
        ripple(tA.x, tA.z, 0.8);
        fx.rings.spawn(tC.set(tA.x, 0.05, tA.z), { normal: CIMA, color: e, r0: 0.2, r1: 1.8, life: 0.4, thick: 0.06, intensity: 2 });
      }
    },

    quadro(dt, realDt, E) {
      S.T += realDt;
      U.uTime.value += dt;
      aplicarTimes(E);
      S.corForcada = E.trailer && E.corHeroi ? S.corTrailer.copy(E.corHeroi) : null;
      const jogando = emJogo(E);

      // gols: o placar subiu
      if (E.placar) {
        const a = E.placar[0] | 0, b = E.placar[1] | 0;
        if (!S.placarOk || a < S.placar[0] || b < S.placar[1] || !jogando) { S.placar[0] = a; S.placar[1] = b; S.placarOk = true; }
        else {
          if (a > S.placar[0]) gol(0, E.bola);
          if (b > S.placar[1]) gol(1, E.bola);
          S.placar[0] = a; S.placar[1] = b;
        }
      }

      acompanharBola(dt, E);
      if (jogando) acompanharChars(dt, E);
      if (sombras) sombras.atualizar(iterChars(E), emCampo, E.bola);

      // super chute
      if (E.superAtivo && jogando) superCarga(E, realDt);
      else if (S.super) superFim(E);
      if (E.superVoando && jogando) {
        S.cometa = true;
        fx.parts.burst(B.p, fxN(4), corTmp.copy(S.corBola).multiplyScalar(3), { speed: 2, size: 0.16, life: 0.4, drag: 3, grav: 0 });
        luzSegurada(B.p, S.corBola, 60);
        if (Math.random() < 0.35) ripple(B.p.x, B.p.z, 0.5);
      } else if (S.cometa) { S.cometa = false; luzSegurada(B.p, S.corBola, 0); }

      // sprint do herói: energia nos pés
      const h = E.heroi;
      if (jogando && h && h.root && Q.fx >= 0.5) {
        const sp = h.vel ? Math.hypot(h.vel.x, h.vel.z) : 0;
        if (sp > 6.5 && Math.random() < 0.3) api.passada(h, false);
      }
      if (h && h.root) U.uPlayer.value.copy(h.root.position);
      if (E.bola) U.uBall.value.copy(E.bola);

      // bola: brilho de energia (carga do super, cometa, chute forte)
      S.brilhoBola = Math.max(0, S.brilhoBola - realDt * 1.4);
      if (bolaU) {
        const alvo = E.superAtivo ? 0.3 + 0.7 * (E.superFrac || 0) : E.superVoando ? 1 : S.brilhoBola;
        bolaU.uCharge.value = damp(bolaU.uCharge.value, alvo, alvo > bolaU.uCharge.value ? 20 : 3, realDt);
        bolaU.uTime.value = U.uTime.value;
        bolaU.uEnergy.value.copy(S.corBola);
      }

      // luz de estúdio do lobby só no lobby/vestiário
      if (lobby) lobby.intensity = jogando && !E.trailer ? 0 : lobbyI;

      // tarefas agendadas (fogos)
      if (S.tarefas.length) {
        for (let i = S.tarefas.length - 1; i >= 0; i--) {
          const t = S.tarefas[i];
          if (S.T >= t.t) { S.tarefas.splice(i, 1); t.fn(); }
        }
      }

      // efeitos andam no tempo do jogo, mas nunca congelam na câmera lenta
      const dfx = Math.max(dt, realDt * 0.5);
      fx.parts.update(dfx); fx.rings.update(dfx);
      fx.trilhaBola.update(dfx, camera, U.uTime.value); fx.trilhaPe.update(dfx, camera, U.uTime.value);
      fx.fantasmas.update(dfx, U.uTime.value);
      if (fx.luzes) fx.luzes.update(dfx);
      fx.runa.material.uniforms.uTime.value = U.uTime.value;

      estadio(realDt, E);

      // Ondas no gramado (3,5 s) e impactos na gaiola (2,5 s) ainda acesos,
      // contados depois de tudo o que este quadro pode ter disparado
      let vivas = 0, vivos = 0;
      for (const r of U.uRip.value) { const a = U.uTime.value - r.w; if (a >= 0 && a <= 3.5) vivas++; }
      for (const r of U.uHits.value) { const a = U.uTime.value - r.w; if (a >= 0 && a <= 2.5) vivos++; }
      U.uRipVivas.value = vivas; U.uHitsVivos.value = vivos;

      // pós: decaimento dos efeitos de tela
      S.punch = Math.max(0, S.punch - realDt * 2.2); S.aberr = Math.max(0, S.aberr - realDt * 1.6); S.flash = Math.max(0, S.flash - realDt * 2.5);
      const P = post.U;
      P.uPunch.value = S.punch; P.uAberr.value = S.aberr + (S.super ? S.carga * 0.2 : 0); P.uFlash.value = S.flash; P.uTime.value = S.T;
      P.uFlashColor.value.copy(S.cores[Math.max(0, S.timeHeroi)]).lerp(BRANCO, 0.6);
      const px = renderer.domElement.height / (2 * Math.tan((camera.fov * Math.PI) / 360));
      fx.parts.mat.uniforms.uPx.value = px; arena.phones.material.uniforms.uPx.value = px;
      if (halos) halos.material.uniforms.uPx.value = px;
    },
  };
  api.qualidade(gfx);
  return api;
}
