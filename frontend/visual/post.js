// Pós-processamento: AO (GTAO), bloom HDR, tone mapping AgX, antisserrilhado
// e uma passada final com vinheta, grão, aberração cromática e "soco" radial.
import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";
import { FXAAShader } from "three/addons/shaders/FXAAShader.js";

const FinalShader = {
  uniforms: {
    tDiffuse: { value: null }, uTime: { value: 0 }, uAberr: { value: 0 }, uPunch: { value: 0 },
    uFlash: { value: 0 }, uFlashColor: { value: new THREE.Color(1, 1, 1) }, uVig: { value: 0.55 }, uGrain: { value: 0.025 },
    uRes: { value: new THREE.Vector2(1, 1) }, uContrast: { value: 0.42 }, uSat: { value: 1.18 },
  },
  vertexShader: /* glsl */`varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse; uniform float uTime, uAberr, uPunch, uFlash, uVig, uGrain, uContrast, uSat; uniform vec3 uFlashColor; uniform vec2 uRes;
    varying vec2 vUv;
    void main(){
      vec2 c = vUv - 0.5;
      vec3 col;
      if (uPunch > 0.002){
        col = vec3(0.0);
        for (int i = 0; i < 10; i++){ float k = float(i) / 9.0; col += texture2D(tDiffuse, 0.5 + c * (1.0 - uPunch * 0.035 * k)).rgb; }
        col /= 10.0;
      } else col = texture2D(tDiffuse, vUv).rgb;
      if (uAberr > 0.002){
        float a = uAberr * 0.008 * length(c);
        vec2 dir = normalize(c + 1e-5);
        col.r = mix(col.r, texture2D(tDiffuse, vUv + dir * a).r, 0.85);
        col.b = mix(col.b, texture2D(tDiffuse, vUv - dir * a).b, 0.85);
      }
      // grade de cor: o AgX é neutro e "lavado"; uma curva em S leve + saturação dá o contraste de filme
      col = clamp(col, 0.0, 1.0);
      col = mix(col, col * col * (3.0 - 2.0 * col), uContrast);
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = max(mix(vec3(l), col, uSat), 0.0);
      float v = smoothstep(0.9, 0.22, length(c * vec2(1.0, 0.82)));
      col *= mix(1.0, v, uVig);
      float n = fract(sin(dot(vUv * uRes + fract(uTime) * 61.7, vec2(12.9898, 78.233))) * 43758.5453);
      col += (n - 0.5) * uGrain;
      col = mix(col, uFlashColor, clamp(uFlash, 0.0, 1.0));
      gl_FragColor = vec4(col, 1.0);
    }`,
};

// O GTAO só é criado quando pedido: ele aloca vários alvos de tela cheia e, nos
// presets que não o usam (o jogo só liga no Ultra), seria memória de vídeo à toa.
function makeGTAO(scene, camera, w, h) {
  const gtao = new GTAOPass(scene, camera, w, h);
  try {
    gtao.updateGtaoMaterial({ radius: 0.45, distanceExponent: 1, thickness: 1.2, scale: 1, samples: 16, distanceFallOff: 1 });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 16 });
  } catch (e) { /* parâmetros mudam entre versões; os padrões servem */ }
  gtao.blendIntensity = 0.85;

  // O GTAO renderiza a cena com material de normal: tudo que é transparente/aditivo
  // (campo de força, feixes, partículas, céu) tem que sumir nessa passada.
  const hidden = [];
  const origRender = gtao.render.bind(gtao);
  gtao.render = (...a) => {
    hidden.length = 0;
    scene.traverseVisible((o) => {
      const m = o.material;
      if (o.userData.noAO || (m && !Array.isArray(m) && (m.transparent || m.blending === THREE.AdditiveBlending)) || o.isPoints || o.isLine || o.isSprite) hidden.push(o);
    });
    for (const o of hidden) o.visible = false;
    origRender(...a);
    for (const o of hidden) o.visible = true;
  };
  return gtao;
}

export function createPost(renderer, scene, camera, { gtao: withGTAO = true } = {}) {
  const w = innerWidth, h = innerHeight;
  const composer = new EffectComposer(renderer);
  const render = new RenderPass(scene, camera);
  let gtao = withGTAO ? makeGTAO(scene, camera, w, h) : null;

  // raio pequeno: brilho em volta dos neons, sem névoa leitosa na tela inteira
  const bloom = new UnrealBloomPass(new THREE.Vector2(w, h), 0.55, 0.14, 1.35);
  const out = new OutputPass();
  const smaa = new SMAAPass();
  const fxaa = new ShaderPass(FXAAShader);
  // O FXAA do three amostra com texture() dentro de laços que param cedo; no
  // Windows (ANGLE/D3D) o compilador reclama de derivada indefinida. O alvo não
  // tem mipmap, então o nível é sempre 0: dizer isso explicitamente cala o aviso
  // sem mudar um pixel.
  fxaa.material.fragmentShader = fxaa.material.fragmentShader.replace("return texture( tex2D, uv );", "return textureLod( tex2D, uv, 0.0 );");
  const final = new ShaderPass(FinalShader);
  composer.addPass(render);
  if (gtao) composer.addPass(gtao);
  composer.addPass(bloom);
  composer.addPass(out);
  composer.addPass(smaa);
  composer.addPass(fxaa);
  composer.addPass(final);

  const api = {
    composer, gtao, bloom, final, U: final.uniforms,
    quality: 2,
    setQuality(q) {
      api.quality = q;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pr = [Math.min(dpr, 1) * 0.75, Math.min(dpr, 1), Math.min(dpr, 1.5), Math.min(dpr, 2)][q];
      renderer.setPixelRatio(pr);
      composer.setPixelRatio(pr);
      api.configure({ gtao: q >= 2, aa: q >= 1 ? "smaa" : "fxaa", bloom: q === 0 ? 0.45 : 0.55 });
      api.resize();
    },
    // Liga/desliga passadas sem mexer na resolução (o jogo tem governador próprio).
    configure({ gtao: wantGTAO = false, aa = "smaa", bloom: strength = 0.55 } = {}) {
      if (wantGTAO && !gtao) {
        const pr = renderer.getPixelRatio();
        gtao = api.gtao = makeGTAO(scene, camera, innerWidth * pr, innerHeight * pr);
        composer.insertPass(gtao, 1);
      }
      if (gtao) gtao.enabled = wantGTAO;
      smaa.enabled = aa === "smaa";
      fxaa.enabled = aa === "fxaa";
      bloom.strength = strength;
    },
    // Acompanha o tamanho e o pixel ratio que o renderer já tem.
    syncSize() {
      const W = innerWidth, H = innerHeight, pr = renderer.getPixelRatio();
      composer.setPixelRatio(pr);
      composer.setSize(W, H);
      fxaa.material.uniforms.resolution.value.set(1 / (W * pr), 1 / (H * pr));
      final.uniforms.uRes.value.set(W * pr, H * pr);
    },
    resize() {
      const W = innerWidth, H = innerHeight;
      renderer.setSize(W, H, false);
      api.syncSize();
    },
    render() { composer.render(); },
  };
  return api;
}
