// Efeitos de "poder" — todos só visuais. Partículas, ondas de choque,
// rastros de fita, círculo rúnico, raios e luzes de impacto.
import * as THREE from "three";
import { GLSL_NOISE, rand } from "./common.js";

const _v = new THREE.Vector3(), _w = new THREE.Vector3(), _c = new THREE.Color();

// ───────────────────────── partículas ─────────────────────────
export class Particles {
  constructor(scene, max = 4000) {
    this.max = max; this.n = 0;
    this.p = new Float32Array(max * 3); this.v = new Float32Array(max * 3); this.c = new Float32Array(max * 3);
    this.life = new Float32Array(max); this.life0 = new Float32Array(max); this.size = new Float32Array(max);
    this.drag = new Float32Array(max); this.grav = new Float32Array(max); this.flags = new Uint8Array(max);
    const g = new THREE.BufferGeometry();
    this.aP = new THREE.BufferAttribute(new Float32Array(max * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aC = new THREE.BufferAttribute(new Float32Array(max * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aS = new THREE.BufferAttribute(new Float32Array(max), 1).setUsage(THREE.DynamicDrawUsage);
    this.aA = new THREE.BufferAttribute(new Float32Array(max), 1).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute("position", this.aP); g.setAttribute("aColor", this.aC); g.setAttribute("aSize", this.aS); g.setAttribute("aAlpha", this.aA);
    g.setDrawRange(0, 0);
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uPx: { value: 800 } },
      vertexShader: /* glsl */`
        attribute vec3 aColor; attribute float aSize, aAlpha; uniform float uPx;
        varying vec3 vC; varying float vA;
        void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;
          float z = max(0.1, -mv.z);
          // teto proporcional à resolução (uPx = altura / 2tg(fov/2)) e sumindo
          // colado na lente: com a câmera em cima do jogador não vira borrão
          gl_PointSize = clamp(aSize * uPx / z, 1.0, max(8.0, uPx * 0.075));
          vC = aColor; vA = aAlpha * smoothstep(0.6, 2.8, z); }`,
      fragmentShader: /* glsl */`
        varying vec3 vC; varying float vA;
        void main(){ vec2 q = gl_PointCoord * 2.0 - 1.0; float r = dot(q, q); if (r > 1.0) discard;
          float core = exp(-r * 7.0), halo = (1.0 - r) * 0.35;
          gl_FragColor = vec4(vC * (core * 1.6 + halo) * vA, 1.0); }`,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(g, this.mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 10;
    scene.add(this.points);
  }
  emit(pos, vel, color, size = 0.2, life = 0.6, drag = 1.5, grav = -3, flags = 0) {
    let i = this.n < this.max ? this.n++ : (Math.random() * this.max) | 0;
    this.p.set([pos.x, pos.y, pos.z], i * 3); this.v.set([vel.x, vel.y, vel.z], i * 3);
    this.c.set([color.r, color.g, color.b], i * 3);
    this.life[i] = this.life0[i] = life; this.size[i] = size; this.drag[i] = drag; this.grav[i] = grav; this.flags[i] = flags;
  }
  burst(pos, n, color, { speed = 6, up = 0.3, size = 0.18, life = 0.7, drag = 2, grav = -6, spread = 1, dir = null } = {}) {
    for (let k = 0; k < n; k++) {
      _v.set(rand(-1, 1), rand(-1, 1) * spread + up, rand(-1, 1)).normalize();
      if (dir) _v.lerp(dir, 0.65).normalize();
      _v.multiplyScalar(speed * rand(0.35, 1));
      _c.copy(color).multiplyScalar(rand(0.6, 1.4));
      this.emit(pos, _v, _c, size * rand(0.5, 1.3), life * rand(0.6, 1.2), drag, grav);
    }
  }
  update(dt) {
    let w = 0;
    const P = this.aP.array, C = this.aC.array, S = this.aS.array, A = this.aA.array;
    for (let i = 0; i < this.n; i++) {
      this.life[i] -= dt;
      if (this.life[i] <= 0) continue;
      const i3 = i * 3, k = Math.exp(-this.drag[i] * dt);
      this.v[i3] *= k; this.v[i3 + 1] = this.v[i3 + 1] * k + this.grav[i] * dt; this.v[i3 + 2] *= k;
      this.p[i3] += this.v[i3] * dt; this.p[i3 + 1] += this.v[i3 + 1] * dt; this.p[i3 + 2] += this.v[i3 + 2] * dt;
      if (this.p[i3 + 1] < 0.02) { this.p[i3 + 1] = 0.02; this.v[i3 + 1] *= -0.3; }
      // compacta os vivos no início dos buffers
      if (w !== i) {
        const w3 = w * 3, p = this.p, v = this.v, c = this.c;
        p[w3] = p[i3]; p[w3 + 1] = p[i3 + 1]; p[w3 + 2] = p[i3 + 2];
        v[w3] = v[i3]; v[w3 + 1] = v[i3 + 1]; v[w3 + 2] = v[i3 + 2];
        c[w3] = c[i3]; c[w3 + 1] = c[i3 + 1]; c[w3 + 2] = c[i3 + 2];
        this.life[w] = this.life[i]; this.life0[w] = this.life0[i]; this.size[w] = this.size[i];
        this.drag[w] = this.drag[i]; this.grav[w] = this.grav[i]; this.flags[w] = this.flags[i];
      }
      const f = this.life[w] / this.life0[w];
      P[w * 3] = this.p[w * 3]; P[w * 3 + 1] = this.p[w * 3 + 1]; P[w * 3 + 2] = this.p[w * 3 + 2];
      C[w * 3] = this.c[w * 3]; C[w * 3 + 1] = this.c[w * 3 + 1]; C[w * 3 + 2] = this.c[w * 3 + 2];
      S[w] = this.size[w] * (0.4 + 0.6 * f);
      A[w] = Math.min(1, f * 2.2);
      w++;
    }
    this.n = w;
    this.points.geometry.setDrawRange(0, w);
    for (const a of [this.aP, this.aC, this.aS, this.aA]) a.needsUpdate = true;
  }
}

// ───────────────────────── ondas de choque ─────────────────────────
const RING_VS = /* glsl */`varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`;
const RING_FS = /* glsl */`
  uniform vec3 uColor; uniform float uK, uThick, uOpacity, uTicks; varying vec2 vUv;
  void main(){
    vec2 q = vUv * 2.0 - 1.0; float d = length(q);
    // t*t, não pow(t, 2.0): pow de base negativa é indefinido no GLSL (NaN em
    // várias GPUs, e o bloom espalha um NaN pela tela inteira)
    float t = (d - 0.92) / uThick;
    float ring = exp(-t * t);
    float a = atan(q.y, q.x);
    float ticks = mix(1.0, 0.55 + 0.45 * step(0.5, fract(a * uTicks / 6.2831853)), step(0.5, uTicks));
    float fill = smoothstep(1.0, 0.0, d) * 0.12 * (1.0 - uK);
    gl_FragColor = vec4(uColor * (ring * ticks + fill) * uOpacity, 1.0);
  }`;
export class Rings {
  constructor(scene, n = 16) {
    this.items = [];
    const g = new THREE.PlaneGeometry(2, 2);
    for (let i = 0; i < n; i++) {
      const m = new THREE.Mesh(g, new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color() }, uK: { value: 0 }, uThick: { value: 0.05 }, uOpacity: { value: 1 }, uTicks: { value: 0 } },
        vertexShader: RING_VS, fragmentShader: RING_FS, transparent: true, depthWrite: false,
        blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      }));
      m.visible = false; m.renderOrder = 9; m.frustumCulled = false;
      scene.add(m);
      this.items.push({ m, life: 0, life0: 1, r0: 0, r1: 1, face: null });
    }
    this.k = 0;
  }
  spawn(pos, { normal = null, camera = null, color, r0 = 0.2, r1 = 4, life = 0.5, thick = 0.06, ticks = 0, intensity = 3 } = {}) {
    const it = this.items[this.k]; this.k = (this.k + 1) % this.items.length;
    it.m.position.copy(pos);
    if (normal) it.m.quaternion.setFromUnitVectors(_w.set(0, 0, 1), normal);
    it.face = normal ? null : camera;
    it.life = it.life0 = life; it.r0 = r0; it.r1 = r1;
    const u = it.m.material.uniforms;
    u.uColor.value.copy(color).multiplyScalar(intensity); u.uThick.value = thick; u.uTicks.value = ticks;
    it.m.visible = true;
  }
  update(dt) {
    for (const it of this.items) {
      if (!it.m.visible) continue;
      it.life -= dt;
      if (it.life <= 0) { it.m.visible = false; continue; }
      const k = 1 - it.life / it.life0, e = 1 - Math.pow(1 - k, 3);
      it.m.scale.setScalar(it.r0 + (it.r1 - it.r0) * e);
      if (it.face) it.m.quaternion.copy(it.face.quaternion);
      const u = it.m.material.uniforms;
      u.uK.value = k; u.uOpacity.value = Math.pow(1 - k, 1.5);
    }
  }
}

// ───────────────────────── rastro em fita ─────────────────────────
export class Trail {
  constructor(scene, { n = 48, width = 0.35, color = new THREE.Color(0.2, 0.7, 1), intensity = 3, minDist = 0.05 } = {}) {
    this.n = n; this.width = width; this.minDist = minDist;
    this.pts = []; this.active = false;
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(n * 2 * 3); this.uv = new Float32Array(n * 2 * 2);
    const idx = [];
    for (let i = 0; i < n - 1; i++) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
    g.setIndex(idx);
    g.setAttribute("position", new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("uv", new THREE.BufferAttribute(this.uv, 2).setUsage(THREE.DynamicDrawUsage));
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uColor: { value: color.clone().multiplyScalar(intensity) }, uOpacity: { value: 1 }, uTime: { value: 0 } },
      vertexShader: RING_VS,
      fragmentShader: /* glsl */`
        uniform vec3 uColor; uniform float uOpacity, uTime; varying vec2 vUv;
        void main(){ float age = vUv.x; float edge = max(0.0, 1.0 - abs(vUv.y * 2.0 - 1.0));
          float core = pow(edge, 3.0); float glow = pow(edge, 1.2) * 0.45;
          float flick = 0.8 + 0.2 * sin(age * 40.0 - uTime * 30.0);
          vec3 c = mix(vec3(1.0), uColor, smoothstep(0.0, 0.35, age + (1.0 - core) * 0.6));
          gl_FragColor = vec4(c * (core + glow) * pow(max(1.0 - age, 0.0), 1.6) * flick * uOpacity, 1.0); }`,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 8; this.mesh.visible = false;
    scene.add(this.mesh);
  }
  setColor(c, intensity = 3) { this.mat.uniforms.uColor.value.copy(c).multiplyScalar(intensity); }
  start(p) { this.pts = [p.clone()]; this.active = true; this.mesh.visible = true; this.fade = 1; }
  stop() { this.active = false; }
  push(p) {
    if (!this.active) return;
    if (this.pts.length && this.pts[0].distanceToSquared(p) < this.minDist * this.minDist) { this.pts[0].copy(p); return; }
    this.pts.unshift(p.clone());
    if (this.pts.length > this.n) this.pts.length = this.n;
  }
  update(dt, camera, time) {
    if (!this.mesh.visible) return;
    if (!this.active) {                     // recolhe a cauda
      this.fade -= dt * 2.5;
      if (this.pts.length > 1) this.pts.pop();
      if (this.fade <= 0 || this.pts.length < 2) { this.mesh.visible = false; return; }
    }
    this.mat.uniforms.uOpacity.value = Math.max(0, this.fade);
    this.mat.uniforms.uTime.value = time;
    const m = this.pts.length;
    for (let i = 0; i < this.n; i++) {
      const j = Math.min(i, m - 1);
      const p = this.pts[j];
      const pa = this.pts[Math.max(0, j - 1)], pb = this.pts[Math.min(m - 1, j + 1)];
      _v.subVectors(pa, pb); if (_v.lengthSq() < 1e-8) _v.set(0, 0, 1);
      _w.subVectors(camera.position, p).cross(_v).normalize();
      const age = m > 1 ? j / (m - 1) : 1;
      const wdt = this.width * (1 - age * 0.85);
      this.pos.set([p.x + _w.x * wdt, p.y + _w.y * wdt, p.z + _w.z * wdt, p.x - _w.x * wdt, p.y - _w.y * wdt, p.z - _w.z * wdt], i * 6);
      this.uv.set([age, 0, age, 1], i * 4);
    }
    this.mesh.geometry.attributes.position.needsUpdate = true;
    this.mesh.geometry.attributes.uv.needsUpdate = true;
  }
}

// ───────────────────────── círculo rúnico (chão) ─────────────────────────
export function makeRune(scene) {
  const mat = new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(0.2, 0.7, 1) }, uI: { value: 0 }, uTime: { value: 0 }, uSpin: { value: 1 } },
    vertexShader: RING_VS,
    fragmentShader: /* glsl */`
      ${GLSL_NOISE}
      uniform vec3 uColor; uniform float uI, uTime, uSpin; varying vec2 vUv;
      void main(){
        vec2 q = vUv * 2.0 - 1.0; float d = length(q); if (d > 1.0) discard;
        float a = atan(q.y, q.x);
        float t1 = (d - 0.95) / 0.018, t2 = (d - 0.78) / 0.012;   // t*t, não pow(t, 2.0)
        float r1 = exp(-t1 * t1) + exp(-t2 * t2) * 0.8;
        float glyph = step(0.55, fract((a + uTime * 0.8 * uSpin) * 5.0 / 3.14159)) * smoothstep(0.012, 0.0, abs(d - 0.865) - 0.045);
        float spokes = smoothstep(0.03, 0.0, abs(fract((a - uTime * 0.4 * uSpin) * 6.0 / 6.28318) - 0.5) - 0.47) * smoothstep(0.75, 0.2, d) * step(0.18, d);
        vec3 h = hexCell(q * 7.0 + vec2(uTime * 0.1, 0.0));
        float hex = smoothstep(0.43, 0.5, h.x) * smoothstep(0.8, 0.1, d) * (0.4 + 0.6 * hash12(h.yz + floor(uTime * 6.0)));
        float core = exp(-d * d * 18.0) * 0.6;
        float v = (r1 + glyph * 0.9 + spokes * 0.6 + hex * 0.5 + core) * uI;
        gl_FragColor = vec4(uColor * v, 1.0);
      }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
  m.rotation.x = -Math.PI / 2;
  m.renderOrder = 7; m.visible = false;
  scene.add(m);
  return m;
}

// ───────────────────────── raios ─────────────────────────
export class Lightning {
  constructor(scene, bolts = 6, segs = 9) {
    this.bolts = bolts; this.segs = segs;
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(bolts * segs * 2 * 3);
    g.setAttribute("position", new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.mat = new THREE.LineBasicMaterial({ color: new THREE.Color(2, 4, 6), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
    this.lines = new THREE.LineSegments(g, this.mat);
    this.lines.frustumCulled = false; this.lines.visible = false; this.lines.renderOrder = 11;
    scene.add(this.lines);
    this.t = 0;
  }
  setColor(c, k = 5) { this.mat.color.copy(c).multiplyScalar(k); }
  update(dt, on, from, radius = 2.2) {
    this.lines.visible = on;
    if (!on) return;
    this.t -= dt;
    if (this.t > 0) return;
    this.t = 0.045;
    let o = 0;
    for (let b = 0; b < this.bolts; b++) {
      const a = Math.random() * Math.PI * 2, r = radius * rand(0.6, 1.1);
      const to = _w.set(from.x + Math.cos(a) * r, rand(0.02, 0.4), from.z + Math.sin(a) * r);
      let px = from.x + rand(-0.2, 0.2), py = from.y + rand(-0.4, 0.4), pz = from.z + rand(-0.2, 0.2);
      for (let s = 0; s < this.segs; s++) {
        const k = (s + 1) / this.segs, j = (1 - k) * 0.45;
        const nx = from.x + (to.x - from.x) * k + rand(-j, j), ny = from.y + (to.y - from.y) * k + rand(-j, j), nz = from.z + (to.z - from.z) * k + rand(-j, j);
        this.pos.set([px, py, pz, nx, ny, nz], o); o += 6;
        px = nx; py = ny; pz = nz;
      }
    }
    this.lines.geometry.attributes.position.needsUpdate = true;
  }
}

// ───────────────────────── luzes de impacto ─────────────────────────
export class FlashLights {
  constructor(scene, n = 2) {
    this.items = [];
    for (let i = 0; i < n; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 16, 2);
      l.castShadow = false;
      scene.add(l);
      this.items.push({ l, life: 0, life0: 1, peak: 0, follow: null });
    }
    this.k = 0;
  }
  flash(pos, color, peak = 60, life = 0.35, follow = null) {
    const it = this.items[this.k]; this.k = (this.k + 1) % this.items.length;
    it.l.position.copy(pos); it.l.color.copy(color); it.peak = peak; it.life = it.life0 = life; it.follow = follow;
  }
  hold(i, pos, color, intensity) {        // luz contínua (bola em chamas, carga)
    const it = this.items[i];
    it.life = 0; it.l.position.copy(pos); it.l.color.copy(color); it.l.intensity = intensity;
  }
  update(dt) {
    for (const it of this.items) {
      if (it.life <= 0) continue;
      it.life -= dt;
      if (it.follow) it.l.position.copy(it.follow);
      it.l.intensity = it.peak * Math.pow(Math.max(0, it.life / it.life0), 2);
    }
  }
}
