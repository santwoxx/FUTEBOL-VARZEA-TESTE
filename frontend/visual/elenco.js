// Elenco do jogo: KAITO, YUNA, RYO e MIKA, os personagens anime-ciborgue do
// Blender (visual/anime.js), vestidos nos bonecos do jogo.
//
// O boneco procedural (createHumanoidCria, no index.html) continua sendo o
// esqueleto lógico: física, IA, rede e animateHumanoid mexem nele como sempre.
// Aqui ele ganha o personagem pendurado no MESMO root, e o corpo de peças some
// (hips.visible = false). Marcadores, crachás e nomes moram no root e seguem
// aparecendo. A cada quadro as rotações das 19 juntas são copiadas para os
// ossos do personagem: os dois seguem o contrato de rotações absolutas do jogo
// (ver athlete.js / rebindSkeleton), então corrida, chute, drible, goleiro e
// comemoração valem para os quatro sem conversão nenhuma.
//
// Desempenho: o personagem tem ~58 mil triângulos. Fora dos closes ele troca
// para versões simplificadas (agrupamento de vértices, feito aqui na carga:
// ~33, ~20 e ~11 mil triângulos) que reaproveitam os MESMOS buffers de
// vértice: só o índice muda. Cada personagem custa 3 draw calls (cor, contorno, sombra),
// contra as ~30 peças do boneco procedural.
import * as THREE from "three";
import { loadRoster, loadAnimeAsset, createAnime, ANIME_LIGHT, setOutlinePixels, MAT } from "./anime.js";
import { play as tocarJogada, updateAnim as avancarJogada } from "./moves.js";

export const IDS = ["kaito", "yuna", "ryo", "mika"];

// Mesmos nomes dos dois lados (createHumanoidCria e createAnime). Pais antes dos filhos.
const JUNTAS = ["hips", "spine", "chest", "neck", "head",
  "leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand",
  "rightShoulder", "rightUpperArm", "rightLowerArm", "rightHand",
  "leftUpperLeg", "leftLowerLeg", "leftFoot", "rightUpperLeg", "rightLowerLeg", "rightFoot"];

const QUADRIL_JOGO = 1.05;      // altura do quadril do boneco do jogo em pé
// Volume fixo para o descarte por frustum (o esqueleto anima e a geometria não
// fica sabendo): cobre em pé, braços para cima, ponte de goleiro e carrinho.
const ESFERA = new THREE.Sphere(new THREE.Vector3(0, 0.9, 0), 2.4);
// Níveis de detalhe: 0 = malha cheia (só em close: lobby, vestiário, trailer),
// 1 = células de 1,6 cm (~33 mil triângulos; o atleta grande na partida),
// 2 = 3 cm (~20 mil), 3 = 5 cm (~11 mil). Escolhidos pela altura do atleta na
// tela, em px CSS; cada fronteira tem folga para a troca não piscar.
const CELULAS_LOD = [0.016, 0.03, 0.05];
const LOD_PX = [[420, 380], [230, 205], [115, 100]];    // nível i: [para entrar, para ficar]
function nivelLod(px, atual) {
  for (let i = 0; i < LOD_PX.length; i++) if (px > LOD_PX[i][atual <= i ? 1 : 0]) return i;
  return LOD_PX.length;
}

// ───────────────────────── malha simplificada ─────────────────────────
// Agrupamento de vértices: cada célula de 2,2 cm vira um vértice só e os
// triângulos que colapsam somem. A chave da célula também leva o material, o
// lado para onde a normal aponta e o osso dominante, para não costurar a frente
// com as costas de uma peça fina, nem a mão na coxa.
const _get = ["getX", "getY", "getZ", "getW"];
function simplificar(geo, celula) {
  const P = geo.attributes.position, N = geo.attributes.normal, D = geo.attributes.cfData;
  const J = geo.attributes.skinIndex, W = geo.attributes.skinWeight;
  const n = P.count, rep = new Uint32Array(n), mapa = new Map();
  for (let i = 0; i < n; i++) {
    const nx = N.getX(i), ny = N.getY(i), nz = N.getZ(i);
    const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
    const lado = ax >= ay && ax >= az ? (nx > 0 ? 0 : 1) : ay >= az ? (ny > 0 ? 2 : 3) : (nz > 0 ? 4 : 5);
    let osso = 0, peso = -1;
    for (let k = 0; k < 4; k++) { const w = W[_get[k]](i); if (w > peso) { peso = w; osso = J[_get[k]](i); } }
    const chave = `${Math.floor(P.getX(i) / celula)},${Math.floor(P.getY(i) / celula)},${Math.floor(P.getZ(i) / celula)},${D ? Math.round(D.getX(i)) : 0},${lado},${osso}`;
    let r = mapa.get(chave);
    if (r === undefined) { r = i; mapa.set(chave, i); }
    rep[i] = r;
  }
  const src = geo.index.array, out = [];
  for (let t = 0; t < src.length; t += 3) {
    const a = rep[src[t]], b = rep[src[t + 1]], c = rep[src[t + 2]];
    if (a !== b && b !== c && a !== c) out.push(a, b, c);
  }
  const lod = new THREE.BufferGeometry();
  for (const k in geo.attributes) lod.setAttribute(k, geo.attributes[k]);
  lod.setIndex(new THREE.BufferAttribute(n < 65536 ? new Uint16Array(out) : new Uint32Array(out), 1));
  return lod;
}

// Lista compacta da malha simplificada para as pós-imagens (só os vértices usados).
function compactar(lod) {
  const idx = lod.index.array;
  const novo = new Int32Array(lod.attributes.position.count).fill(-1);
  const usados = [];
  const indices = new Uint32Array(idx.length);
  for (let i = 0; i < idx.length; i++) {
    const v = idx[i];
    if (novo[v] < 0) { novo[v] = usados.length; usados.push(v); }
    indices[i] = novo[v];
  }
  return { usados: Uint32Array.from(usados), indices };
}

// ───────────────────────── cor de energia de um time ─────────────────────────
// A mesma regra do visual/jogo.js (corDeEnergia), para o visual leve, que não
// carrega aquele módulo: a cor mais viva do uniforme, saturada e clara.
const _hsl = { h: 0, s: 0, l: 0 };
const _c = new THREE.Color();
export function energiaDoTime(time, reserva = "#19b8ff", out = new THREE.Color()) {
  let melhor = null, nota = -1;
  if (time) for (const hex of [time.primary, time.secondary, time.accent]) {
    if (!hex) continue;
    _c.set(hex); _c.getHSL(_hsl, THREE.SRGBColorSpace);
    if (_hsl.l < 0.06 || _hsl.l > 0.95 || _hsl.s < 0.2) continue;
    const nn = _hsl.s * (1.15 - Math.abs(_hsl.l - 0.5));
    if (nn > nota) { nota = nn; melhor = hex; }
  }
  out.set(melhor || reserva);
  out.getHSL(_hsl, THREE.SRGBColorSpace);
  out.setHSL(_hsl.h, Math.max(0.85, _hsl.s), Math.min(0.6, Math.max(0.5, _hsl.l)), THREE.SRGBColorSpace);
  return out;
}

// ───────────────────────── carga ─────────────────────────
export async function carregarElenco({ aoProgresso } = {}) {
  const manager = new THREE.LoadingManager();
  manager.onProgress = (_u, a, b) => aoProgresso?.(a / Math.max(1, b));
  const roster = (await loadRoster()).filter((e) => IDS.includes(e.id));
  const assets = await Promise.all(roster.map((e) => loadAnimeAsset(e.id, manager)));
  const kits = {};
  roster.forEach((entry, i) => {
    const asset = assets[i];
    let geo = null;
    asset.gltf.scene.traverse((o) => { if (!geo && o.isSkinnedMesh) geo = o.geometry; });
    const lods = [geo, ...CELULAS_LOD.map((c) => simplificar(geo, c))];
    // geometria dividida por todos que vestem este personagem: nada de dispose
    for (const g of lods) g.userData.cfCompartilhada = true;
    kits[entry.id] = { entry, asset, geo, lods, fantasma: null };
  });
  return criarElenco(roster, kits);
}

// ───────────────────────── elenco ─────────────────────────
const _f = new THREE.Vector3(), _r = new THREE.Vector3(), _K = [];
const CIMA = new THREE.Vector3(0, 1, 0);

function criarElenco(roster, kits) {
  const E = {
    roster, ids: roster.map((e) => e.id),
    porId: Object.fromEntries(roster.map((e) => [e.id, e])),
    vestidos: new Set(),
    // true: a cena passa pelo AgX do composer (visual completo); false: render
    // direto com ACES (visual leve), e o personagem sai sem tone mapping.
    cheio: true,
    // Custo (o index.html ajusta pelo preset gráfico):
    //   lod: "auto" pela altura na tela, "sempre" nunca abaixo do nível 2, "nunca" a cheia
    //   vies: multiplica a altura na tela (< 1 adianta a troca para a malha leve)
    //   contornoAte / sombraAte: último nível de detalhe que ainda tem contorno / sombra
    opcoes: { lod: "auto", vies: 1, contornoAte: 3, sombraAte: 3 },
    _times: [null, null], _energia: [new THREE.Color(0.1, 0.75, 1), new THREE.Color(1, 0.35, 0.05)],

    tem(id) { return !!kits[id]; },

    // Jogadas do visual/moves.js (super chute, roleta, carrinho, ponte...) no
    // boneco do jogo, para o trailer de abertura dirigir os atletas. Mesmo
    // contrato de juntas do animateHumanoid: o personagem copia a pose como sempre.
    jogada: tocarJogada,
    avancar: avancarJogada,

    vestir(c, id, { cfg = null } = {}) {
      const K = kits[id];
      if (!c || !c.root || !c.hips || !K) return false;
      if (c.anime && c.anime.id === id) { if (cfg) marcarKit(c, cfg); return true; }
      if (c.anime) E.despir(c);
      const a = createAnime(K.asset, K.entry, "neon", { foot: c.foot === -1 ? -1 : 1 });
      if (K.pernas === undefined) {
        try { K.pernas = medirPernas(a); } catch (e) { K.pernas = null; }
      }
      const cena = a.root.children[0];
      a.root.remove(cena);
      c.root.add(cena);
      const mesh = a.meshes[0], outline = a.outline, aura = a.aura[0];
      for (const m of [mesh, outline, aura]) {
        m.boundingSphere = ESFERA.clone();
        m.frustumCulled = true;
      }
      outline.userData.cfOverlay = true;
      aura.userData.cfOverlay = true;
      // O contorno (casca de trás inflada) vai depois de todos os corpos: o que
      // fica escondido atrás do corpo morre no teste de profundidade, antes do shader.
      outline.renderOrder = 1;
      if (!E.cheio) { mesh.material.toneMapped = false; outline.material.toneMapped = false; }
      const U = a.uniforms;
      const A = {
        id, entry: K.entry, kit: K, a, cena, mesh, outline, aura, U, pal: U.uPal.value,
        ossos: JUNTAS.map((k) => a[k]), juntas: JUNTAS.map((k) => c[k]),
        quadril0: a.hips.position.y,
        nivel: 0, kitVer: -1, kitT: 0,
        accent: new THREE.Color(K.entry.colors.accent),
        energiaFixa: null,     // o trailer põe a cor do personagem aqui
        kitFixo: null,         // idem: { camisa, detalhe, calcao, meiao, chuteira } em hex
        auraLigada: false,

        // super chute (jogo.js)
        ligarAura(cor) {
          const u = aura.material.userData.u;
          u.uColor.value.copy(cor || A.accent).multiplyScalar(1.6);
          aura.visible = true; A.auraLigada = true;
        },
        cargaAura(lv, t) {
          const u = aura.material.userData.u;
          u.uOpacity.value = 0.35 + lv * 0.65; u.uInflate.value = 0.018 + lv * 0.02; u.uTime.value = t;
          U.uPower.value = lv;
        },
        desligarAura() { aura.visible = false; A.auraLigada = false; U.uPower.value = 0; },
        clarao(v = 1) { U.uFlash.value = Math.max(U.uFlash.value, v); },

        // pós-imagem dos dribles (Fantasmas do jogo.js): a pose do instante,
        // assada em espaço de mundo a partir da malha simplificada.
        fantasma() {
          if (!K.fantasma) K.fantasma = compactar(K.lods[K.lods.length - 1]);
          return { nV: K.fantasma.usados.length, nI: K.fantasma.indices.length, assar: (P, N, I) => assar(c, A, P, N, I) };
        },
      };
      c.anime = A;
      c.pernaDims = K.pernas || null;
      c.hips.visible = false;
      pularMatrizEscondida(c.hips);
      // O jogo troca o uniforme por updateJerseyAndTattoos(cfg); guardamos o cfg
      // (a camisa listrada vira textura e a cor do material fica branca).
      if (!c._kitEmbrulhado && typeof c.updateJerseyAndTattoos === "function") {
        const original = c.updateJerseyAndTattoos;
        c.updateJerseyAndTattoos = (k) => { marcarKit(c, k); return original(k); };
        c._kitEmbrulhado = true;
      }
      if (cfg) marcarKit(c, cfg);
      E.vestidos.add(c);
      espelhar(c, A);
      atualizarKit(c, A);
      return true;
    },

    despir(c) {
      const A = c && c.anime;
      if (!A) return;
      if (A.cena.parent) A.cena.parent.remove(A.cena);
      A.mesh.material.dispose(); A.outline.material.dispose(); A.aura.material.dispose();
      A.mesh.skeleton.dispose();
      c.hips.visible = true;
      c.anime = null;
      c.pernaDims = null;
      E.vestidos.delete(c);
    },

    // Copia a pose do boneco do jogo para os ossos (o quadro já faz; serve
    // para quem precisa da pose fora de hora, como a foto da carta).
    espelhar(c) { if (c && c.anime) espelhar(c, c.anime); },

    // Retrato da carta FUT: outro renderer (ACES direto, sem pós), então a cor
    // sai sem a compensação do AgX, com luz de estúdio fixa, malha cheia e o
    // contorno na escala da foto. Devolve a função que desfaz os ajustes que
    // são de todos (luz e contorno), para o quadro seguinte do jogo.
    retrato(c, camera, alturaPx) {
      const A = c && c.anime;
      if (!A) return () => {};
      const W = A.outline.material.uniforms.uOutlineW;
      const antes = { tone: ANIME_LIGHT.uToneComp.value, key: ANIME_LIGHT.uKeyDir.value.clone(), w: W.value };
      ANIME_LIGHT.uToneComp.value = 0;
      ANIME_LIGHT.uKeyDir.value.set(-0.45, 0.8, 0.55).normalize();
      setOutlinePixels(camera, alturaPx, 1.4);
      A.mesh.material.toneMapped = false; A.outline.material.toneMapped = false;
      A.U.uEnergy.value.copy(A.energiaFixa || A.accent);
      espelhar(c, A);
      atualizarKit(c, A);
      return () => {
        ANIME_LIGHT.uToneComp.value = antes.tone;
        ANIME_LIGHT.uKeyDir.value.copy(antes.key);
        W.value = antes.w;
      };
    },

    // Cor de energia dos dois times no visual leve (no completo vem do jogo.js).
    energiaDosTimes(t0, t1) {
      if (t0 !== E._times[0]) { E._times[0] = t0; energiaDoTime(t0, "#19b8ff", E._energia[0]); }
      if (t1 !== E._times[1]) { E._times[1] = t1; energiaDoTime(t1, "#ff4a1f", E._energia[1]); }
      return E._energia;
    },

    // Uma vez por quadro, antes de desenhar.
    sincronizar(camera, alturaPx, dt, energia) {
      E.camera = camera;                // para inspeção pelo console
      ANIME_LIGHT.uTime.value += dt;
      ANIME_LIGHT.uToneComp.value = E.cheio ? 1 : 0;
      setOutlinePixels(camera, alturaPx, 1.6);
      // Luz-chave presa à câmera (de cima, pela esquerda, de frente): o cel
      // shading fica legível de qualquer ângulo da transmissão.
      camera.getWorldDirection(_f); _f.y = 0;
      if (_f.lengthSq() < 1e-6) _f.set(0, 0, -1);
      _f.normalize();
      _r.set(-_f.z, 0, _f.x);
      ANIME_LIGHT.uKeyDir.value.set(0, 0, 0).addScaledVector(_r, -0.45).addScaledVector(_f, -0.55).addScaledVector(CIMA, 0.8).normalize();
      const k = alturaPx / (2 * Math.tan((camera.fov * Math.PI) / 360));
      for (const c of E.vestidos) {
        if (!c.root.parent) { E.vestidos.delete(c); continue; }   // saiu da cena (roster online refeito)
        if (!c.root.visible) continue;
        const A = c.anime;
        espelhar(c, A);
        A.kitT -= dt;
        if (A.kitVer !== c._kitVer || A.kitT <= 0) atualizarKit(c, A);
        A.U.uEnergy.value.copy(A.energiaFixa || (energia && energia[c.team]) || A.accent);
        if (A.U.uFlash.value > 0) A.U.uFlash.value = Math.max(0, A.U.uFlash.value - dt * 2.5);
        // nível de detalhe pela altura na tela
        const O = E.opcoes;
        let nv;
        if (O.lod === "nunca") nv = 0;
        else {
          const d = Math.max(0.5, camera.position.distanceTo(c.root.position));
          const px = (2.6 * c.root.scale.y / 1.22) * k / d * (O.vies || 1);
          nv = nivelLod(px, A.nivel);
          if (O.lod === "sempre") nv = Math.max(2, nv);
        }
        if (nv !== A.nivel) {
          A.nivel = nv;
          const g = A.kit.lods[nv];
          A.mesh.geometry = g; A.outline.geometry = g; A.aura.geometry = g;
        }
        A.outline.visible = nv <= O.contornoAte;
        A.mesh.castShadow = nv <= O.sombraAte;
      }
    },
  };
  return E;
}

// Medidas da perna do personagem, em pé, em unidades do root: a corrida do jogo
// (PASSADA, no index.html) põe o pé no chão por IK com elas. As do boneco de
// peças não servem: a coxa do elenco é 2,6 cm maior, a junta do quadril fica
// 5,5 cm mais alta e o tornozelo, 5 cm acima da sola (no boneco, quase nela).
// Uma vez por personagem, logo depois de criado (pose de repouso).
function medirPernas(a) {
  a.root.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(a.root.matrixWorld).invert();
  const P = (o) => new THREE.Vector3().setFromMatrixPosition(o.matrixWorld).applyMatrix4(inv);
  const quadril = P(a.hips);
  const y0 = a.hips.position.y;
  a.hips.position.y = y0 + 0.1; a.root.updateMatrixWorld(true);
  const ganho = (P(a.hips).y - quadril.y) / 0.1 || 1;
  a.hips.position.y = y0; a.root.updateMatrixWorld(true);
  const lados = ["left", "right"].map((s) => ({ coxa: a[s + "UpperLeg"], joelho: a[s + "LowerLeg"], pe: a[s + "Foot"] }));
  const junta = lados.map((l) => P(l.coxa).sub(quadril).toArray());
  const media = (f) => (f(lados[0]) + f(lados[1])) / 2;
  const coxa = media((l) => P(l.coxa).distanceTo(P(l.joelho)));
  const canela = media((l) => P(l.joelho).distanceTo(P(l.pe)));
  // sola, calcanhar e ponta: vértices presos ao osso de cada pé
  const mesh = a.meshes[0], g = mesh.geometry, pos = g.attributes.position;
  const si = g.attributes.skinIndex, sw = g.attributes.skinWeight, ossos = mesh.skeleton.bones;
  const alvo = lados.map((l) => ossos.indexOf(l.pe));
  const pts = [[], []], v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    let mb = -1, mw = -1;
    for (let k = 0; k < 4; k++) { const w = sw.getComponent(i, k); if (w > mw) { mw = w; mb = si.getComponent(i, k); } }
    const j = alvo.indexOf(mb);
    if (j < 0 || mw < 0.5) continue;
    v.fromBufferAttribute(pos, i); mesh.applyBoneTransform(i, v);
    v.applyMatrix4(mesh.matrixWorld).applyMatrix4(inv);
    pts[j].push(v.x, v.y, v.z);
  }
  const pe = pts.map((p, j) => {
    const o = P(lados[j].pe);
    let minY = Infinity;
    for (let k = 1; k < p.length; k += 3) minY = Math.min(minY, p[k]);
    let z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < p.length; k += 3) if (p[k + 1] < minY + 0.015) { z0 = Math.min(z0, p[k + 2]); z1 = Math.max(z1, p[k + 2]); }
    return { tornozelo: o.y - minY, calcanhar: o.z - z0, ponta: z1 - o.z };
  });
  if (!pe.every((p) => isFinite(p.tornozelo) && isFinite(p.calcanhar) && isFinite(p.ponta))) return null;
  return {
    quadrilY: quadril.y, quadrilZ: quadril.z, ganho, junta, coxa, canela,
    tornozelo: (pe[0].tornozelo + pe[1].tornozelo) / 2,
    calcanhar: (pe[0].calcanhar + pe[1].calcanhar) / 2,
    // ponta em que o pé gira ao erguer o calcanhar: a última da sola. Medido na
    // bancada da corrida: girando ali a biqueira entra 0,9 cm no gramado no pique
    // (pé a 56°); com o giro 8% mais atrás, entrava 1,6 cm.
    ponta: (pe[0].ponta + pe[1].ponta) / 2,
  };
}

// O corpo de peças escondido (~70 objetos por atleta) não precisa de matriz de
// mundo a cada quadro: a pose dele chega ao personagem pelas rotações LOCAIS
// (espelhar), e quem quer a posição de mundo de uma junta usa localToWorld /
// getWorldPosition, que recalculam a corrente na hora. Sem isto o three.js
// refazia ~560 matrizes por quadro que ninguém desenha nem lê. Volta sozinho
// quando o corpo reaparece (despir).
const _atualizarMundo = THREE.Object3D.prototype.updateMatrixWorld;
function pularMatrizEscondida(hips) {
  if (hips._pulaEscondido) return;
  hips._pulaEscondido = true;
  hips.updateMatrixWorld = function (force) {
    if (this.visible) _atualizarMundo.call(this, force);
  };
}

function marcarKit(c, cfg) {
  c._kitCfg = cfg;
  c._kitVer = (c._kitVer | 0) + 1;
}

function espelhar(c, A) {
  const J = A.juntas, O = A.ossos;
  for (let i = 0; i < J.length; i++) O[i].quaternion.copy(J[i].quaternion);
  O[0].position.y = A.quadril0 + (c.hips.position.y - QUADRIL_JOGO);
}

// Uniforme do boneco do jogo -> paleta do personagem.
const BRANCO_GELO = "#e8edf5";
function atualizarKit(c, A) {
  A.kitVer = c._kitVer; A.kitT = 0.5;
  const pal = A.pal, f = A.kitFixo;
  if (f) {
    pal[MAT.JERSEY].set(f.camisa); pal[MAT.TRIM].set(f.detalhe); pal[MAT.SHORTS].set(f.calcao);
    pal[MAT.SOCKS].set(f.meiao); pal[MAT.BOOT].set(f.chuteira);
    return;
  }
  const k = c._kitCfg;
  if (k && k.jerseyColor) pal[MAT.JERSEY].set(k.jerseyColor);
  else if (c.jerseyMat && !c.jerseyMat.map) pal[MAT.JERSEY].copy(c.jerseyMat.color);
  pal[MAT.TRIM].set((k && k.jerseySecColor) || BRANCO_GELO);
  if (c.shortsMat) pal[MAT.SHORTS].copy(c.shortsMat.color);
  if (c.sockMat) pal[MAT.SOCKS].copy(c.sockMat.color);
  if (k && k.cleatColor) pal[MAT.BOOT].set(k.cleatColor);
  else if (c.cleatMat && !c.cleatMat.map) pal[MAT.BOOT].copy(c.cleatMat.color);
}

// Skinning na CPU só dos vértices da malha simplificada, direto em espaço de
// mundo (modo "attached": matrixWorld · bindMatrixInverse = identidade).
function assar(c, A, P, N, I) {
  espelhar(c, A);
  c.root.updateMatrixWorld(true);
  const mesh = A.mesh, sk = mesh.skeleton, G = A.kit.fantasma, geo = A.kit.geo;
  for (let b = 0; b < sk.bones.length; b++) {
    const K = _K[b] || (_K[b] = new THREE.Matrix4());
    K.multiplyMatrices(sk.bones[b].matrixWorld, sk.boneInverses[b]).multiply(mesh.bindMatrix);
  }
  const pos = geo.attributes.position, nor = geo.attributes.normal;
  const ji = geo.attributes.skinIndex, wi = geo.attributes.skinWeight;
  const U = G.usados;
  for (let j = 0; j < U.length; j++) {
    const v = U[j];
    const x = pos.getX(v), y = pos.getY(v), z = pos.getZ(v);
    const nx = nor.getX(v), ny = nor.getY(v), nz = nor.getZ(v);
    let px = 0, py = 0, pz = 0, qx = 0, qy = 0, qz = 0;
    for (let k = 0; k < 4; k++) {
      const w = wi[_get[k]](v);
      if (w === 0) continue;
      const e = _K[ji[_get[k]](v)].elements;
      px += w * (e[0] * x + e[4] * y + e[8] * z + e[12]);
      py += w * (e[1] * x + e[5] * y + e[9] * z + e[13]);
      pz += w * (e[2] * x + e[6] * y + e[10] * z + e[14]);
      qx += w * (e[0] * nx + e[4] * ny + e[8] * nz);
      qy += w * (e[1] * nx + e[5] * ny + e[9] * nz);
      qz += w * (e[2] * nx + e[6] * ny + e[10] * nz);
    }
    const o = j * 3, l = Math.hypot(qx, qy, qz);
    P[o] = px; P[o + 1] = py; P[o + 2] = pz;
    // normal nula viraria NaN no normalize() do shader do fantasma
    if (l > 1e-8) { N[o] = qx / l; N[o + 1] = qy / l; N[o + 2] = qz / l; }
    else { N[o] = 0; N[o + 1] = 1; N[o + 2] = 0; }
  }
  I.set(G.indices, 0);
}
