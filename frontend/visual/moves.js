// Animação procedural no MESMO contrato do animateHumanoid do jogo: rotações
// absolutas nos grupos (hips, torsoGroup, arms[i].shoulder/elbow,
// legs[i].hipJoint/kneeJoint/footGroup) e hips.position.y absoluto.
//
// Convenções (iguais às do jogo, personagem olhando +Z):
//   quadril/joelho rotation.x > 0  -> perna vai para trás / joelho dobra
//   ombro rotation.x < 0           -> braço vai para a frente/cima
//   cotovelo rotation.x < 0        -> dobra para a frente
//   rotation.z = lado * valor      -> abre para fora (braço e perna)
//
// Cada jogada é um conjunto de curvas por canal. Canais "K*" são a perna que
// chuta (c.foot: 1 = legs[1]) e "S*" a de apoio; "A*" é o braço do lado oposto
// ao chute e "B*" o do mesmo lado. Canais laterais já vêm espelhados pelo lado.
import { clamp, lerp } from "./common.js";

const BASE = {
  Kx: 0, Ky: 0, Kz: 0.04, Kk: 0.08, Kf: 0, Sx: 0, Sy: 0, Sz: 0.04, Sk: 0.08, Sf: 0,
  Ax: 0, Ay: 0, Az: 0.2, Ae: -0.3, Bx: 0, By: 0, Bz: 0.2, Be: -0.3,
  hy: 1.03, hx: 0, hr: 0, hz: 0, sx: 0, tx: 0.04, ty: 0, tz: 0, nx: 0, ny: 0, rx: 0, rz: 0,
};
const CH = Object.keys(BASE);

function kf(keys, p) {
  if (typeof keys === "number") return keys;
  if (p <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    if (p <= keys[i][0]) {
      const [p0, v0] = keys[i - 1], [p1, v1] = keys[i];
      let t = (p - p0) / Math.max(1e-5, p1 - p0);
      t = t * t * (3 - 2 * t);
      return v0 + (v1 - v0) * t;
    }
  }
  return keys[keys.length - 1][1];
}

// ───────────────────────── jogadas (curvas) ─────────────────────────
export const MOVES = {
  kick: { dur: 0.62, events: { contact: 0.47 }, keys: {
    Kx: [[0, 0.05], [0.36, 0.9], [0.5, -1.15], [0.72, -1.35], [1, -0.05]],
    Kk: [[0, 0.1], [0.36, 1.55], [0.5, 0.12], [0.72, 0.35], [1, 0.08]],
    Kf: [[0, 0], [0.36, 0.25], [0.5, 0.45], [0.72, 0.2], [1, 0]],
    Kz: [[0, 0.04], [0.5, 0.1], [1, 0.04]],
    Sx: [[0, -0.05], [0.36, -0.25], [0.5, -0.1], [0.72, 0.1], [1, 0]],
    Sk: [[0, 0.1], [0.36, 0.42], [0.5, 0.3], [0.72, 0.15], [1, 0.08]],
    Sf: [[0, 0], [0.36, -0.15], [0.72, 0.35], [1, 0]],
    hy: [[0, 1.03], [0.36, 0.96], [0.5, 1.0], [0.72, 1.08], [1, 1.03]],
    tx: [[0, 0.05], [0.36, -0.12], [0.5, 0.18], [0.72, 0.28], [1, 0.06]],
    ty: [[0, 0], [0.36, 0.32], [0.5, -0.1], [0.72, -0.3], [1, 0]],
    hr: [[0, 0], [0.36, 0.25], [0.5, -0.1], [0.72, -0.25], [1, 0]],
    Ax: [[0, 0], [0.36, -0.6], [0.5, -0.3], [0.72, 0.3], [1, 0]],
    Az: [[0, 0.2], [0.36, 1.2], [0.5, 1.0], [0.72, 0.7], [1, 0.2]],
    Ae: [[0, -0.3], [0.36, -0.5], [1, -0.3]],
    Bx: [[0, 0], [0.36, 0.6], [0.5, 0.2], [0.72, -0.4], [1, 0]],
    Bz: [[0, 0.2], [0.36, 0.7], [0.72, 0.5], [1, 0.2]],
    Be: [[0, -0.3], [0.36, -0.6], [1, -0.3]],
    nx: [[0, 0.1], [0.36, 0.3], [0.6, 0.3], [1, 0]],
  } },

  // Chute de força total: pequeno salto, giro de tronco enorme, braços abertos.
  superKick: { dur: 1.0, events: { contact: 0.5 }, keys: {
    Kx: [[0, 0.1], [0.42, 1.3], [0.5, -1.5], [0.7, -1.75], [1, -0.05]],
    Kk: [[0, 0.3], [0.42, 1.95], [0.5, 0.05], [0.7, 0.4], [1, 0.1]],
    Kf: [[0, 0], [0.42, 0.3], [0.5, 0.55], [0.7, 0.25], [1, 0]],
    Kz: [[0, 0.1], [0.5, 0.12], [1, 0.04]],
    Sx: [[0, 0.2], [0.42, -0.4], [0.5, -0.2], [0.7, 0.35], [1, 0]],
    Sk: [[0, 0.55], [0.42, 0.9], [0.5, 0.25], [0.7, 0.6], [1, 0.1]],
    Sf: [[0, -0.2], [0.42, -0.2], [0.5, 0.4], [0.7, 0.3], [1, 0]],
    Sz: [[0, 0.15], [0.5, 0.08], [1, 0.04]],
    hy: [[0, 0.9], [0.42, 1.0], [0.5, 1.32], [0.62, 1.3], [0.8, 1.02], [1, 1.03]],
    tx: [[0, 0.35], [0.42, -0.22], [0.5, 0.2], [0.7, 0.4], [1, 0.06]],
    ty: [[0, 0], [0.42, 0.55], [0.5, -0.2], [0.7, -0.5], [1, 0]],
    hr: [[0, 0], [0.42, 0.4], [0.5, -0.15], [0.7, -0.4], [1, 0]],
    Ax: [[0, 0.25], [0.42, -1.0], [0.5, -0.6], [0.7, 0.4], [1, 0]],
    Az: [[0, 0.55], [0.42, 1.5], [0.5, 1.3], [0.7, 1.0], [1, 0.2]],
    Ae: [[0, -0.4], [0.42, -0.9], [1, -0.3]],
    Bx: [[0, 0.25], [0.42, 0.9], [0.5, 0.2], [0.7, -0.6], [1, 0]],
    Bz: [[0, 0.55], [0.42, 1.0], [0.7, 0.6], [1, 0.2]],
    Be: [[0, -0.4], [0.42, -0.8], [1, -0.3]],
    nx: [[0, -0.1], [0.42, 0.3], [0.6, 0.3], [1, 0]],
    rx: [[0, 0], [0.5, 0], [0.7, 0.1], [1, 0]],
  } },

  // Passe de chapa: pé virado para fora, balanço curto.
  pass: { dur: 0.5, events: { contact: 0.47 }, keys: {
    Kx: [[0, 0], [0.35, 0.55], [0.5, -0.65], [0.75, -0.7], [1, 0]],
    Kk: [[0, 0.1], [0.35, 0.9], [0.5, 0.15], [1, 0.08]],
    Ky: [[0, 0], [0.3, 0.75], [0.62, 0.75], [1, 0]],
    Kz: [[0, 0.05], [0.5, -0.05], [1, 0.04]],
    Kf: [[0, 0], [0.5, -0.15], [1, 0]],
    Sk: [[0, 0.1], [0.4, 0.32], [1, 0.08]],
    hy: [[0, 1.03], [0.4, 0.98], [1, 1.03]],
    tx: [[0, 0.05], [0.5, 0.16], [1, 0.05]],
    ty: [[0, 0], [0.35, 0.2], [0.6, -0.15], [1, 0]],
    Az: [[0, 0.2], [0.4, 0.75], [1, 0.2]], Ax: [[0, 0], [0.4, -0.3], [1, 0]],
    Bz: [[0, 0.2], [0.4, 0.45], [1, 0.2]], Bx: [[0, 0], [0.4, 0.3], [1, 0]],
    nx: [[0, 0.1], [0.4, 0.3], [1, 0.05]],
  } },

  // Elástico: empurra com o lado de fora e puxa com o de dentro num estalo.
  elastico: { dur: 0.85, events: { out: 0.25, snap: 0.55 }, keys: {
    Kz: [[0, 0.04], [0.25, 0.55], [0.45, 0.6], [0.62, -0.35], [0.8, -0.2], [1, 0.04]],
    Ky: [[0, 0], [0.25, -0.5], [0.45, -0.55], [0.62, 0.6], [1, 0]],
    Kx: [[0, 0], [0.25, -0.35], [0.62, -0.45], [1, 0]],
    Kk: [[0, 0.1], [0.25, 0.45], [0.62, 0.5], [1, 0.1]],
    Kf: [[0, 0], [0.3, 0.2], [0.62, 0.25], [1, 0]],
    Sk: [[0, 0.15], [0.4, 0.45], [0.8, 0.3], [1, 0.1]],
    Sz: [[0, 0.04], [0.6, 0.12], [1, 0.04]],
    hy: [[0, 1.03], [0.4, 0.94], [0.75, 0.96], [1, 1.03]],
    tz: [[0, 0], [0.3, -0.22], [0.55, -0.15], [0.75, 0.25], [1, 0]],
    ty: [[0, 0], [0.3, 0.25], [0.7, -0.3], [1, 0]],
    hr: [[0, 0], [0.3, 0.2], [0.7, -0.25], [1, 0]],
    tx: [[0, 0.1], [0.5, 0.22], [1, 0.08]],
    Az: [[0, 0.2], [0.3, 1.0], [0.7, 0.5], [1, 0.2]], Ax: [[0, 0], [0.3, -0.3], [0.7, 0.3], [1, 0]], Ae: -0.5,
    Bz: [[0, 0.2], [0.3, 0.4], [0.7, 1.1], [1, 0.2]], Bx: [[0, 0], [0.3, 0.3], [0.7, -0.4], [1, 0]], Be: -0.5,
    nx: 0.28,
  } },

  // Chapéu (lambreta): rola a bola para trás e levanta com o calcanhar por cima da cabeça.
  chapeu: { dur: 1.0, events: { flick: 0.5 }, keys: {
    Kx: [[0, 0], [0.2, -0.35], [0.35, 0.15], [0.5, 0.65], [0.65, 0.2], [1, 0]],
    Kk: [[0, 0.1], [0.2, 0.35], [0.35, 0.6], [0.5, 2.0], [0.65, 0.8], [1, 0.1]],
    Kf: [[0, 0], [0.2, -0.2], [0.5, 0.6], [1, 0]],
    Kz: [[0, 0.04], [0.35, -0.12], [0.5, -0.18], [1, 0.04]],
    Sk: [[0, 0.1], [0.35, 0.4], [0.5, 0.5], [0.7, 0.2], [1, 0.1]],
    Sf: [[0, 0], [0.5, 0.3], [1, 0]],
    hy: [[0, 1.03], [0.35, 0.97], [0.5, 1.06], [0.7, 1.04], [1, 1.03]],
    tx: [[0, 0.05], [0.35, 0.15], [0.5, 0.4], [0.65, 0.1], [1, 0.08]],
    Az: [[0, 0.2], [0.4, 1.1], [0.6, 1.2], [1, 0.2]], Ax: [[0, 0], [0.5, -0.2], [1, 0]], Ae: -0.4,
    Bz: [[0, 0.2], [0.4, 1.1], [0.6, 1.2], [1, 0.2]], Bx: [[0, 0], [0.5, -0.2], [1, 0]], Be: -0.4,
    nx: [[0, 0.3], [0.45, 0.4], [0.65, -0.45], [0.85, -0.3], [1, 0]],
  } },

  // Roleta (giro de 360° com a sola na bola). O giro do corpo vem de c.yawOffset (diretor).
  roleta: { dur: 1.05, events: { half: 0.5 }, keys: {
    Kx: [[0, 0], [0.15, -0.35], [0.3, -0.25], [0.45, 0.1], [0.7, 0.2], [1, 0]],
    Kk: [[0, 0.1], [0.15, 0.4], [0.3, 0.4], [0.45, 0.9], [0.7, 0.2], [1, 0.1]],
    Kf: [[0, 0], [0.15, -0.35], [0.3, -0.3], [0.5, 0.1], [1, 0]],
    Sx: [[0, 0], [0.3, 0.15], [0.5, -0.45], [0.65, -0.35], [0.8, -0.2], [1, 0]],
    Sk: [[0, 0.1], [0.3, 0.3], [0.5, 0.95], [0.65, 0.4], [0.8, 0.35], [1, 0.1]],
    Sf: [[0, 0], [0.65, -0.3], [0.8, -0.25], [1, 0]],
    hy: [[0, 1.03], [0.3, 0.98], [0.5, 1.0], [0.7, 0.97], [1, 1.03]],
    Az: [[0, 0.2], [0.2, 1.05], [0.8, 1.05], [1, 0.2]], Ax: [[0, 0], [0.5, -0.2], [1, 0]], Ae: -0.5,
    Bz: [[0, 0.2], [0.2, 1.05], [0.8, 1.05], [1, 0.2]], Bx: [[0, 0], [0.5, -0.2], [1, 0]], Be: -0.5,
    tx: [[0, 0.05], [0.5, 0.14], [1, 0.05]], nx: 0.3,
  } },

  // Carrinho do zagueiro (inclui levantar).
  slide: { dur: 1.7, keys: {
    rx: [[0, 0], [0.15, -0.38], [0.6, -0.42], [0.82, -0.15], [1, 0]],
    hy: [[0, 1.0], [0.15, 0.46], [0.62, 0.42], [0.85, 0.82], [1, 1.03]],
    Kx: [[0, 0], [0.15, -1.3], [0.6, -1.25], [0.85, -0.4], [1, 0]],
    Kk: [[0, 0.2], [0.15, 0.05], [0.6, 0.1], [0.85, 0.6], [1, 0.1]],
    Kf: [[0, 0], [0.15, -0.3], [0.6, -0.3], [1, 0]],
    Sx: [[0, 0], [0.15, -0.7], [0.6, -0.6], [0.85, -0.3], [1, 0]],
    Sk: [[0, 0.3], [0.15, 1.9], [0.6, 1.8], [0.85, 0.9], [1, 0.1]],
    tx: [[0, 0.2], [0.15, -0.25], [0.6, -0.2], [0.85, 0.25], [1, 0.05]],
    Az: [[0, 0.2], [0.15, 0.6], [0.6, 0.7], [1, 0.2]], Ax: [[0, 0], [0.15, 0.7], [0.6, 0.6], [1, 0]], Ae: -0.2,
    Bz: [[0, 0.2], [0.15, 0.6], [0.6, 0.7], [1, 0.2]], Bx: [[0, 0], [0.15, 0.7], [0.6, 0.6], [1, 0]], Be: -0.2,
    nx: [[0, 0], [0.2, -0.3], [0.7, -0.2], [1, 0]],
  } },

  // Zagueiro batido no drible: pernas cruzam, tronco gira atrás do lance.
  stumble: { dur: 0.9, keys: {
    Kz: [[0, 0.04], [0.3, -0.3], [0.7, -0.2], [1, 0.04]], Kx: [[0, 0], [0.3, -0.3], [1, 0]], Kk: [[0, 0.1], [0.3, 0.5], [1, 0.1]],
    Sz: [[0, 0.04], [0.4, 0.35], [1, 0.04]], Sk: [[0, 0.1], [0.4, 0.6], [1, 0.1]],
    hy: [[0, 1.0], [0.4, 0.9], [1, 1.03]],
    ty: [[0, 0], [0.4, -0.6], [1, 0]], tz: [[0, 0], [0.4, 0.3], [1, 0]], tx: [[0, 0.1], [0.4, -0.1], [1, 0.05]],
    Az: [[0, 0.2], [0.4, 1.3], [1, 0.2]], Bz: [[0, 0.2], [0.4, 0.9], [1, 0.2]], Ax: [[0, 0], [0.4, -0.6], [1, 0]],
    ny: [[0, 0], [0.4, -0.8], [1, 0]],
  } },

  // Salto de cabeça (zagueiro tentando cortar o chapéu).
  jump: { dur: 0.9, keys: {
    hy: [[0, 1.0], [0.2, 0.9], [0.45, 1.65], [0.7, 1.2], [0.85, 0.95], [1, 1.03]],
    Kk: [[0, 0.1], [0.2, 0.7], [0.45, 0.5], [0.85, 0.5], [1, 0.1]], Sk: [[0, 0.1], [0.2, 0.7], [0.45, 0.8], [0.85, 0.5], [1, 0.1]],
    Kx: [[0, 0], [0.2, -0.4], [0.45, -0.2], [1, 0]], Sx: [[0, 0], [0.2, -0.4], [0.45, 0.2], [1, 0]],
    Ax: [[0, 0], [0.2, 0.6], [0.45, -2.6], [0.8, -0.8], [1, 0]], Bx: [[0, 0], [0.2, 0.6], [0.45, -2.4], [0.8, -0.8], [1, 0]],
    Az: [[0, 0.2], [0.45, 0.4], [1, 0.2]], Bz: [[0, 0.2], [0.45, 0.4], [1, 0.2]], Ae: -0.3, Be: -0.3,
    tx: [[0, 0.1], [0.2, 0.3], [0.45, -0.15], [1, 0.05]], nx: [[0, 0], [0.4, -0.5], [1, 0]],
  } },
};

// ───────────────────────── estados procedurais ─────────────────────────
function idlePose(V, t) {
  V.tx = Math.sin(t * 1.8) * 0.035; V.ty = Math.sin(t * 0.8) * 0.05;
  V.hy = 1.02 + Math.sin(t * 1.8) * 0.018;
  V.Sx = 0.04; V.Sz = 0.04; V.Sk = 0.06; V.Kx = -0.04; V.Kz = 0.04; V.Kk = 0.06;
  V.Ax = Math.sin(t * 1.4) * 0.06; V.Az = 0.2; V.Ae = -0.32;
  V.Bx = Math.sin(t * 1.4 + 1.3) * 0.06; V.Bz = 0.2; V.Be = -0.32;
}

// Corrida: as mesmas contas do animateHumanoid (perna esquerda = S, direita = K com ki = 1).
function runPose(V, c, dt) {
  const speed = c.speed;
  const sf = Math.min(1, Math.max(0, (speed - 7.0) / 5.0));
  c.runPhase = (c.runPhase + dt * (4.5 + speed * 1.25)) % (Math.PI * 2);
  const p = c.runPhase, b = 1;
  const lL = Math.sin(p), lR = Math.sin(p + Math.PI);
  V.hy = 1.05 - Math.abs(Math.sin(p)) * (0.045 + sf * 0.04) * b + Math.cos(2 * p) * 0.025 * b;
  V.hz = Math.sin(p) * (0.045 + sf * 0.035) * b;
  V.hr = -Math.sin(p) * (0.08 + sf * 0.045) * b;
  V.tx = (0.14 + sf * 0.18) * b; V.ty = Math.sin(p) * 0.14 * b; V.tz = -Math.sin(p) * 0.045 * b;
  V.Sx = lL * (0.85 + sf * 0.28) * b; V.Sz = 0.04 - lL * 0.035 * b;
  V.Sk = Math.max(0.08, -Math.sin(p - 0.40) * (1.30 + sf * 0.35)) * b;
  V.Sf = (Math.sin(p + 0.30) * (0.32 + sf * 0.14) - 0.09) * b;
  V.Kx = lR * (0.85 + sf * 0.28) * b; V.Kz = 0.04 + lR * 0.035 * b;
  V.Kk = Math.max(0.08, -Math.sin(p + Math.PI - 0.40) * (1.30 + sf * 0.35)) * b;
  V.Kf = (Math.sin(p + Math.PI + 0.30) * (0.32 + sf * 0.14) - 0.09) * b;
  V.Ax = -lL * (0.80 + sf * 0.30) * b; V.Az = 0.19 + Math.sin(p) * 0.07 * b;
  V.Ae = (-0.88 - Math.max(0, lL * 0.58) - sf * 0.22) * b;
  V.Bx = -lR * (0.80 + sf * 0.30) * b; V.Bz = 0.19 + Math.sin(p) * 0.07 * b;
  V.Be = (-0.88 - Math.max(0, lR * 0.58) - sf * 0.22) * b;
  V.ny = -Math.sin(p) * 0.07 * b; V.nx = (-0.05 - sf * 0.07) * b;
}

const PROC = {
  idle(V, c, t) { idlePose(V, t); },
  run(V, c, t, p, o, dt) {
    const b = clamp(c.speed / 2.2, 0, 1);
    if (b < 1) { idlePose(V, t); const R = { ...BASE }; runPose(R, c, dt); for (const k of CH) V[k] = lerp(V[k], R[k], b); }
    else runPose(V, c, dt);
    if (o.airplane) {             // aviãozinho de comemoração
      V.Az = 1.45; V.Bz = 1.45; V.Ax = -0.1; V.Bx = -0.1; V.Ae = -0.08; V.Be = -0.08;
      V.tz = (o.lean || 0) * 0.35; V.nx = -0.25;
    }
  },
  charge(V, c, t, p, o) {         // concentrando o super chute
    const lv = clamp(o.level ?? p, 0, 1);
    const vib = Math.sin(t * 46) * 0.006 * (0.3 + lv);
    V.hy = 0.93 - lv * 0.05 + vib; V.Kk = 0.5 + lv * 0.2; V.Sk = 0.55 + lv * 0.2;
    V.Kx = 0.25 + lv * 0.2; V.Sx = -0.2; V.Kz = 0.14; V.Sz = 0.16; V.Sf = -0.25; V.Kf = -0.15;
    V.tx = 0.32 + lv * 0.1; V.ty = 0.15 * lv; V.nx = -0.18;
    V.Az = 0.5 + lv * 0.35; V.Bz = 0.5 + lv * 0.35; V.Ax = 0.25; V.Bx = 0.25; V.Ae = -0.5; V.Be = -0.5;
  },
  keeper(V, c, t) {               // goleiro pronto, quicando na ponta dos pés
    const bob = Math.abs(Math.sin(t * 5.0)) * 0.025;
    V.hy = 0.9 + bob; V.Kk = 0.7; V.Sk = 0.7; V.Kx = -0.38; V.Sx = -0.38; V.Kf = -0.32; V.Sf = -0.32;
    V.Kz = 0.16; V.Sz = 0.16; V.tx = 0.38; V.nx = -0.3;
    V.Az = 0.55; V.Bz = 0.55; V.Ax = -0.5; V.Bx = -0.5; V.Ae = -0.75; V.Be = -0.75;
  },
  dive(V, c, t, p, o) {           // ponte: o diretor move o root, aqui só o corpo
    const d = o.dir || 1;          // +1 = para o lado +x local
    const roll = kf([[0, 0], [0.22, 1.05], [0.55, 1.42], [0.8, 1.5], [1, 1.5]], p);
    c.root.rotation.z = -d * roll;
    V.hy = kf([[0, 0.9], [0.18, 0.8], [0.45, 1.05], [0.75, 0.6], [1, 0.45]], p);
    // braços estendidos para o lado do pulo (acima da cabeça no referencial do corpo)
    V.Ax = kf([[0, -0.5], [0.3, -2.7], [1, -2.75]], p); V.Bx = V.Ax;
    V.Az = kf([[0, 0.55], [0.3, 0.3], [1, 0.25]], p); V.Bz = V.Az; V.Ae = -0.15; V.Be = -0.15;
    V.Kx = kf([[0, -0.38], [0.3, 0.1], [1, 0.2]], p); V.Kk = kf([[0, 0.7], [0.3, 0.2], [1, 0.3]], p);
    V.Sx = kf([[0, -0.38], [0.3, -0.5], [1, -0.4]], p); V.Sk = kf([[0, 0.7], [0.3, 1.0], [1, 0.9]], p);
    V.tx = kf([[0, 0.38], [0.3, 0.0], [1, -0.05]], p); V.nx = -0.2;
    o.rollSet = true;
  },
  cheer(V, c, t) {                // pulando e socando o ar
    const j = Math.abs(Math.sin(t * 6.5));
    V.hy = 1.0 + j * 0.3; V.Kk = 0.25 + (1 - j) * 0.5; V.Sk = V.Kk; V.Kx = -0.1 - (1 - j) * 0.3; V.Sx = V.Kx;
    V.Kf = 0.25 * j; V.Sf = V.Kf;
    V.Ax = -2.9; V.Az = 0.35; V.Ae = -0.1;
    V.Bx = -1.7 - Math.sin(t * 13) * 0.5; V.Bz = 0.3; V.Be = -1.6;
    V.tx = -0.15; V.nx = -0.45;
  },
};

// ───────────────────────── motor ─────────────────────────
function jointList(c) {
  const L = [];
  const add = (o, ks) => { for (const k of ks) L.push([o, k]); };
  add(c.hips.position, "y");
  add(c.hips.rotation, "xyz"); add(c.spine.rotation, "xyz"); add(c.chest.rotation, "xyz"); add(c.head.rotation, "xyz");
  add(c.root.rotation, "xz");
  for (const a of c.arms) { add(a.shoulder.rotation, "xyz"); add(a.elbow.rotation, "xyz"); }
  for (const l of c.legs) { add(l.hipJoint.rotation, "xyz"); add(l.kneeJoint.rotation, "xyz"); add(l.footGroup.rotation, "xyz"); }
  return L;
}

export function play(c, state, opt = {}) {
  if (!c.jl) { c.jl = jointList(c); c.snap = new Float32Array(c.jl.length); c.V = { ...BASE }; }
  for (let i = 0; i < c.jl.length; i++) c.snap[i] = c.jl[i][0][c.jl[i][1]];
  const mv = MOVES[state];
  c.anim = { state, t: 0, dur: opt.dur ?? (mv ? mv.dur : 1), opt, fired: {} };
  c.blendT = 0;
  c.blendDur = opt.blend ?? (mv ? 0.1 : 0.2);
}

function apply(c, V, ki) {
  const K = c.legs[ki], S = c.legs[1 - ki], A = c.arms[1 - ki], B = c.arms[ki];
  const sK = K.side, sS = S.side;
  K.hipJoint.rotation.set(V.Kx, V.Ky * sK, V.Kz * sK);
  K.kneeJoint.rotation.set(V.Kk, 0, 0);
  K.footGroup.rotation.set(V.Kf, 0, 0);
  S.hipJoint.rotation.set(V.Sx, V.Sy * sS, V.Sz * sS);
  S.kneeJoint.rotation.set(V.Sk, 0, 0);
  S.footGroup.rotation.set(V.Sf, 0, 0);
  A.shoulder.rotation.set(V.Ax, V.Ay * A.side, V.Az * A.side); A.elbow.rotation.set(V.Ae, 0, 0);
  B.shoulder.rotation.set(V.Bx, V.By * B.side, V.Bz * B.side); B.elbow.rotation.set(V.Be, 0, 0);
  c.hips.position.y = V.hy;
  c.hips.rotation.set(V.hx, V.hr * sK, V.hz * sK);
  c.spine.rotation.set(V.sx, 0, 0);
  c.chest.rotation.set(V.tx, V.ty * sK, V.tz * sK);
  c.head.rotation.set(V.nx, V.ny * sK, 0);
}

// Avança a animação; devolve a progressão [0..1] da jogada atual.
export function updateAnim(c, dt, time) {
  if (!c.jl) play(c, "idle");
  const a = c.anim;
  a.t += dt;
  const mv = MOVES[a.state];
  const p = clamp(a.t / a.dur, 0, 1);
  const V = c.V;
  Object.assign(V, BASE);
  let ki = 1;
  if (mv) {
    ki = c.foot === 1 ? 1 : 0;
    for (const k in mv.keys) V[k] = kf(mv.keys[k], p);
    if (mv.events) for (const ev in mv.events) {
      if (!a.fired[ev] && p >= mv.events[ev]) { a.fired[ev] = true; a.opt.on?.[ev]?.(c); }
    }
  } else {
    PROC[a.state]?.(V, c, time, p, a.opt, dt);
    if (a.state === "dive") ki = 1;
  }
  apply(c, V, ki);
  if (!(a.state === "dive")) { c.root.rotation.x = V.rx; c.root.rotation.z = V.rz; }
  else c.root.rotation.x = 0;

  // transição suave a partir da pose anterior
  if (c.blendT < c.blendDur) {
    c.blendT += dt;
    const w = clamp(c.blendT / c.blendDur, 0, 1);
    const s = w * w * (3 - 2 * w);
    for (let i = 0; i < c.jl.length; i++) {
      const [o, k] = c.jl[i];
      o[k] = lerp(c.snap[i], o[k], s);
    }
  }
  // fim de jogada de duração fixa
  if (mv && a.t >= a.dur && !a.opt.hold) play(c, a.opt.next || "idle", a.opt.nextOpt || {});
  return p;
}
