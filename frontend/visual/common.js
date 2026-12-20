// Utilidades compartilhadas: paletas dos times, GLSL e helpers numéricos.
import * as THREE from "three";

// As mesmas cores do art/blender/cf_materials.py (lineares).
export const TEAMS = {
  neon:   { name: "NEON",  css: "#1a8cff", primary: [0.02, 0.30, 0.95], secondary: [0.95, 0.95, 1.00], shorts: [0.02, 0.03, 0.06],
            cleat: [0.95, 0.95, 1.00], socks: [0.02, 0.30, 0.95], energy: [0.10, 0.75, 1.00] },
  magma:  { name: "MAGMA", css: "#ff3b1f", primary: [0.85, 0.06, 0.04], secondary: [0.02, 0.02, 0.025], shorts: [0.85, 0.06, 0.04],
            cleat: [0.02, 0.02, 0.025], socks: [0.02, 0.02, 0.025], energy: [1.00, 0.35, 0.05] },
  volt:   { name: "VOLT",  css: "#c4ff1a", primary: [0.72, 0.95, 0.06], secondary: [0.02, 0.02, 0.03], shorts: [0.02, 0.02, 0.03],
            cleat: [0.72, 0.95, 0.06], socks: [0.72, 0.95, 0.06], energy: [0.75, 1.00, 0.10] },
  keeper: { name: "GOLEIRO", css: "#ffb31a", primary: [1.00, 0.55, 0.04], secondary: [0.02, 0.02, 0.025], shorts: [0.02, 0.02, 0.025],
            cleat: [1.00, 0.55, 0.04], socks: [1.00, 0.55, 0.04], energy: [1.00, 0.70, 0.15] },
};
export const rivalOf = (t) => (t === "magma" ? "neon" : "magma");
export const vec3 = (a) => new THREE.Vector3(a[0], a[1], a[2]);
export const col3 = (a) => new THREE.Color(a[0], a[1], a[2]);

// Medidas do jogo (server/shared/constants.js)
export const FIELD = { W: 46, H: 76, HW: 23, HH: 38, GOAL_W: 16, GHW: 8, GOAL_H: 4, GOAL_D: 3.2, CEIL: 14, BALL_R: 0.28 };

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const damp = (a, b, l, dt) => lerp(a, b, 1 - Math.exp(-l * dt));
export const smooth01 = (t) => t * t * (3 - 2 * t);
export const easeOut = (t) => 1 - Math.pow(1 - t, 3);
export const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const rand = (a = 0, b = 1) => a + Math.random() * (b - a);
// Diferença angular sempre em [-PI, PI): o % do JS mantém o sinal, e a conta
// antiga ((b-a+3PI) % 2PI) - PI ia pelo caminho longo com ângulo acumulado > 3PI.
export const angDiff = (a, b) => { let d = (b - a) % (Math.PI * 2); if (d >= Math.PI) d -= Math.PI * 2; else if (d < -Math.PI) d += Math.PI * 2; return d; };
export const angleLerp = (a, b, t) => a + angDiff(a, b) * t;

// GLSL: ruído, fbm, hexágonos.
export const GLSL_NOISE = /* glsl */`
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2  hash22(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * vec3(.1031,.1030,.0973)); p3 += dot(p3, p3.yzx+33.33); return fract((p3.xx+p3.yz)*p3.zy); }
float hash13(vec3 p3){ p3 = fract(p3 * .1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f);
  return mix(mix(hash12(i), hash12(i+vec2(1,0)), f.x), mix(hash12(i+vec2(0,1)), hash12(i+vec2(1,1)), f.x), f.y); }
float fbm(vec2 p){ float v = 0., a = .5; for(int i=0;i<5;i++){ v += a*vnoise(p); p = p*2.03 + 17.1; a *= .5; } return v; }
// Hexágono: x = distância à borda (0 no centro .. 0.5 na borda), yz = id da célula
vec3 hexCell(vec2 p){
  const vec2 s = vec2(1.0, 1.7320508);
  vec4 hc = floor(vec4(p, p - vec2(.5, 1.)) / s.xyxy) + .5;
  vec4 h = vec4(p - hc.xy*s, p - (hc.zw + .5)*s);
  vec4 r = dot(h.xy, h.xy) < dot(h.zw, h.zw) ? vec4(h.xy, hc.xy) : vec4(h.zw, hc.zw + .5);
  vec2 a = abs(r.xy);
  float d = max(dot(a, s*.5), a.x);
  return vec3(d, r.zw);
}
`;

// Material aditivo com fresnel por cima de um MeshStandardMaterial (funciona com skinning).
export function fresnelAdditive({ color = [0.2, 0.7, 1], power = 2.2, inflate = 0, base = 0.12 } = {}) {
  const m = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: true });
  const u = { uColor: { value: new THREE.Color(...color) }, uOpacity: { value: 1 }, uPower: { value: power }, uInflate: { value: inflate }, uTime: { value: 0 }, uBase: { value: base } };
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nuniform float uInflate;\nvarying vec3 vNView;\nvarying vec3 vPView;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\ntransformed += normal * uInflate;")
      .replace("#include <project_vertex>", `#include <project_vertex>
        #if defined( USE_SKINNING ) || defined( USE_ENVMAP )
          vec3 nn = objectNormal;   // já sai do skinnormal_vertex com o skinning aplicado
        #else
          vec3 nn = normal;
        #endif
        vNView = normalize(normalMatrix * nn);
        vPView = -mvPosition.xyz;`);
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform vec3 uColor; uniform float uOpacity, uPower, uTime, uBase;\nvarying vec3 vNView; varying vec3 vPView;")
      .replace("#include <dithering_fragment>", `#include <dithering_fragment>
        // max(): com a normal de frente para a câmera o arredondamento deixa o
        // |dot| um fio acima de 1, e pow() de base negativa dá NaN — que a
        // mistura aditiva grava no buffer HDR e o bloom espalha pela tela toda
        // (um quadro inteiro preto quando nasce um fantasma de drible).
        float fr = pow(max(1.0 - abs(dot(normalize(vNView), normalize(vPView))), 0.0), uPower);
        float scan = 0.75 + 0.25 * sin(vPView.y * 40.0 - uTime * 18.0);
        gl_FragColor = vec4(uColor * (uBase + fr * 1.6) * scan * uOpacity, 1.0);
        // Escrito depois do tone mapping do material: no composer (alvo linear)
        // os dois abaixo não fazem nada; no desenho direto (celular) eles levam
        // a cor para a tela como nos outros materiais.
        #if defined( TONE_MAPPING )
          gl_FragColor.rgb = toneMapping( gl_FragColor.rgb );
        #endif
        gl_FragColor = linearToOutputTexel( gl_FragColor );`);
  };
  m.customProgramCacheKey = () => "fresnelAdd";
  return m;
}
