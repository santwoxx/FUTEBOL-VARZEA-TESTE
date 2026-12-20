// Bola: casca de painéis hexagonais/pentagonais com costuras de energia,
// e uma física simples (gravidade, quique, atrito, rede).
import * as THREE from "three";
import { FIELD } from "./common.js";

// Só a aparência (geometria + material), para quem já tem a própria física — o jogo.
// Bola branca: painéis brancos, núcleos dos pentágonos em cinza claro e
// costuras cinza. A energia (cor do time) só acende com carga (super, chute
// forte). As bordas são suavizadas pela derivada da tela (fwidth): com largura
// fixa elas viravam um chuvisco brilhante quando a bola fica pequena na tela.
// `leve` (celular): o mesmo desenho em MeshStandardMaterial, sem a segunda
// camada de verniz do MeshPhysicalMaterial.
export function createBallLook(R = FIELD.BALL_R, { leve = false } = {}) {
  const geo = new THREE.IcosahedronGeometry(R, 12);
  const U = { uEnergy: { value: new THREE.Color(0.1, 0.75, 1) }, uCharge: { value: 0 }, uTime: { value: 0 } };
  const mat = leve
    ? new THREE.MeshStandardMaterial({ color: 0xf7f8fa, roughness: 0.3, metalness: 0.0 })
    : new THREE.MeshPhysicalMaterial({ color: 0xf7f8fa, roughness: 0.32, metalness: 0.0, clearcoat: 0.8, clearcoatRoughness: 0.12 });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vObjP;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvObjP = position;");
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", `#include <common>
        varying vec3 vObjP; uniform vec3 uEnergy; uniform float uCharge, uTime;
        // 12 vértices do icosaedro = centros dos pentágonos; o resto vira hexágono pela distância
        const float PHI = 1.6180339;
        vec3 icoV(int i){
          vec3 v = i < 4 ? vec3(0.0, float(i/2*2-1), float((i%2)*2-1)*PHI)
                 : i < 8 ? vec3(float((i-4)/2*2-1), float((i%2)*2-1)*PHI, 0.0)
                         : vec3(float((i-8)%2*2-1)*PHI, 0.0, float((i-8)/2*2-1));
          return normalize(v);
        }`)
      .replace("#include <map_fragment>", `#include <map_fragment>
        vec3 n = normalize(vObjP);
        float d1 = -1.0, d2 = -1.0;
        for (int i = 0; i < 12; i++){ float d = dot(n, icoV(i)); if (d > d1){ d2 = d1; d1 = d; } else if (d > d2) d2 = d; }
        // meia largura da borda em unidades de d, nunca menor que ~1 pixel
        float wP = max(fwidth(d1) * 0.75, 0.002);
        float wS = max(fwidth(d1 - d2) * 0.75, 0.004);
        float pent = smoothstep(0.966 - wP, 0.966 + wP, d1);                 // núcleo dos pentágonos
        float pRing = 1.0 - smoothstep(0.0, 0.0035 + wP, abs(d1 - 0.957));  // anel em volta
        float seam = 1.0 - smoothstep(0.0, 0.010 + wS, d1 - d2);           // costura entre painéis
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.74, 0.76, 0.8), pent * 0.85);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.42, 0.45, 0.5), max(seam * 0.75, pRing * 0.6));
        float glowMask = max(seam, pRing);`)
      .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>
        // em repouso a bola fica branca; a energia só acende com carga
        totalEmissiveRadiance += uEnergy * glowMask * uCharge * 7.0 * (0.85 + 0.15 * sin(uTime * 8.0));
        totalEmissiveRadiance += uEnergy * pent * uCharge * 1.5;`);
  };
  mat.customProgramCacheKey = () => (leve ? "cfBallLeve" : "cfBall");
  return { geo, mat, U };
}

export function createBall(scene) {
  const R = FIELD.BALL_R;
  const { geo, mat, U } = createBallLook(R);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = false;
  scene.add(mesh);

  const ball = {
    mesh, U, R,
    pos: mesh.position, vel: new THREE.Vector3(), spinAxis: new THREE.Vector3(1, 0, 0), spinRate: 0,
    mode: "held",          // held (o diretor posiciona) | free (física)
    inNet: false, onGoal: null, onBounce: null, lastBounce: 0,
  };

  const q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), tmp = new THREE.Vector3();
  ball.roll = (dx, dz) => {                // rolar no chão pelo deslocamento
    const d = Math.hypot(dx, dz);
    if (d < 1e-6) return;
    tmp.set(dz, 0, -dx).normalize();
    q.setFromAxisAngle(tmp, d / R);
    mesh.quaternion.premultiply(q);
  };

  ball.update = (dt) => {
    if (ball.mode !== "free") return;
    const v = ball.vel, p = ball.pos;
    v.y -= 9.8 * dt;
    // arrasto do ar (leve) e rede
    v.multiplyScalar(Math.exp(-0.05 * dt));
    p.addScaledVector(v, dt);
    // rede: passou da linha de gol dentro da boca -> amortece forte
    const gz = FIELD.HH;
    if (!ball.inNet && Math.abs(p.z) > gz + R && Math.abs(p.x) < FIELD.GHW && p.y < FIELD.GOAL_H) {
      ball.inNet = true;
      ball.onGoal?.(p.clone(), v.clone());
    }
    if (ball.inNet) {
      const back = gz + FIELD.GOAL_D - R * 1.2;
      if (Math.abs(p.z) > back) { p.z = Math.sign(p.z) * back; v.z *= -0.15; v.x *= 0.5; }
      v.x *= Math.exp(-3 * dt); v.z *= Math.exp(-4 * dt);
      if (Math.abs(p.x) > FIELD.GHW - R) { p.x = Math.sign(p.x) * (FIELD.GHW - R); v.x *= -0.2; }
      if (p.y > FIELD.GOAL_H * 0.9 - R) { p.y = FIELD.GOAL_H * 0.9 - R; v.y *= -0.2; }
    }
    if (p.y < R) {
      p.y = R;
      if (v.y < -1.2) { ball.onBounce?.(p.clone(), -v.y); }
      v.y = v.y < -0.6 ? -v.y * 0.55 : 0;
      const f = Math.exp(-1.6 * dt);
      v.x *= f; v.z *= f;
    }
    // rotação: rolando no chão, ou girando no ar
    if (p.y <= R + 0.01) ball.roll(v.x * dt, v.z * dt);
    else if (ball.spinRate) { q.setFromAxisAngle(ball.spinAxis, ball.spinRate * dt); mesh.quaternion.premultiply(q); }
  };

  // Velocidade inicial para chegar em `target` depois de T segundos (balística).
  ball.launch = (target, T, spin = 18) => {
    ball.mode = "free"; ball.inNet = false;
    ball.vel.set((target.x - ball.pos.x) / T, (target.y - ball.pos.y + 0.5 * 9.8 * T * T) / T, (target.z - ball.pos.z) / T);
    ball.spinAxis.set(ball.vel.z, 0, -ball.vel.x).normalize();
    ball.spinRate = spin;
    void up;
  };
  return ball;
}
