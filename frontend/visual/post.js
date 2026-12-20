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

// ───────────────────────── caminho direto (celular) ─────────────────────────
// Numa GPU de celular (por blocos: Mali, Adreno, PowerVR) cada passada de tela
// cheia do composer é uma ida e volta à memória, e o bloom sozinho é uma dúzia
// delas. Medido no Redmi Note 14S (Mali-G57): o bloom custava ~9 ms por quadro.
//
// Aqui a cena vai direto para a tela, com o MSAA do próprio canvas (numa GPU por
// blocos ele resolve dentro do bloco, quase de graça) no lugar do FXAA, que
// borra. O que a passada Final fazia vira:
//  - grade de cor (curva em S + saturação) dentro do tone mapping de cada
//    material: renderer.toneMapping = CustomToneMapping, que é o AgX + a grade;
//  - shaders próprios que escreviam cor linear crua (a arena, os efeitos) ganham
//    o mesmo tone mapping e a codificação sRGB no fim, como os materiais do three;
//  - vinheta e clarão de gol num quadrado de tela cheia que só MISTURA com o que
//    já está na tela (sem ler a imagem como textura).
// Ficam de fora o soco radial, a aberração e o grão: precisam ler a imagem.

let gradeInstalada = null;
// Troca o CustomToneMapping do three (que por padrão não faz nada) pelo AgX
// seguido da mesma grade da passada Final, aplicada como lá: sobre a cor já
// codificada para a tela. Vale para todo programa compilado depois disto com
// renderer.toneMapping = CustomToneMapping. Devolve false se o trecho do shader
// mudou de cara (outra versão do three): aí o jogo fica no AgX puro.
export function instalarGrade(contraste = 0.42, saturacao = 1.18) {
  if (gradeInstalada !== null) return gradeInstalada;
  const alvo = "vec3 CustomToneMapping( vec3 color ) { return color; }";
  const chunk = THREE.ShaderChunk.tonemapping_pars_fragment;
  if (!chunk.includes(alvo)) return (gradeInstalada = false);
  const c = contraste.toFixed(4), s = saturacao.toFixed(4);
  THREE.ShaderChunk.tonemapping_pars_fragment = chunk.replace(alvo, /* glsl */`
vec3 cfParaTela( vec3 c ) { return mix( 1.055 * pow( c, vec3( 0.41666 ) ) - 0.055, 12.92 * c, vec3( lessThanEqual( c, vec3( 0.0031308 ) ) ) ); }
vec3 cfDaTela( vec3 c ) { return mix( pow( c * 0.9478672986 + 0.0521327014, vec3( 2.4 ) ), c * 0.0773993808, vec3( lessThanEqual( c, vec3( 0.04045 ) ) ) ); }
vec3 CustomToneMapping( vec3 color ) {
	vec3 c = cfParaTela( AgXToneMapping( color ) );
	c = mix( c, c * c * ( 3.0 - 2.0 * c ), ${c} );
	float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
	c = clamp( mix( vec3( l ), c, ${s} ), 0.0, 1.0 );
	return cfDaTela( c );
}`);
  return (gradeInstalada = true);
}

// Os ShaderMaterial da arena e dos efeitos escrevem cor linear em HDR e contam
// com o OutputPass do composer para o tone mapping e o sRGB. Sem composer, o
// main() original vira uma função e um main() novo aplica os dois no fim, como
// os materiais do three fazem. Quem já inclui <tonemapping_fragment> (o anime)
// e quem marca userData.cfCru (a vinheta) ficam como estão.
let shaderEnvolvido = false;
const RE_MAIN = /void\s+main\s*\(\s*(void)?\s*\)/;
export function envolverShaders() {
  if (shaderEnvolvido) return;
  shaderEnvolvido = true;
  const proto = THREE.ShaderMaterial.prototype;
  const antes = proto.onBeforeCompile;
  proto.onBeforeCompile = function (sh, r) {
    antes.call(this, sh, r);
    if (this.isRawShaderMaterial || this.userData.cfCru) return;
    const fs = sh.fragmentShader;
    if (fs.includes("tonemapping_fragment") || fs.includes("colorspace_fragment") || !RE_MAIN.test(fs)) return;
    sh.fragmentShader = fs.replace(RE_MAIN, "void cfMainOriginal()") +
      "\nvoid main() {\n\tcfMainOriginal();\n\t#include <tonemapping_fragment>\n\t#include <colorspace_fragment>\n}\n";
  };
}

export function createPostDireto(renderer, scene, camera) {
  const gradeOk = instalarGrade();
  envolverShaders();
  renderer.toneMapping = gradeOk ? THREE.CustomToneMapping : THREE.AgXToneMapping;

  // Mesmos nomes da passada Final: o jogo escreve neles sem saber o caminho.
  const U = {
    uTime: { value: 0 }, uAberr: { value: 0 }, uPunch: { value: 0 },
    uFlash: { value: 0 }, uFlashColor: { value: new THREE.Color(1, 1, 1) }, uVig: { value: 0.55 }, uGrain: { value: 0 },
    uRes: { value: new THREE.Vector2(1, 1) }, uContrast: { value: 0.42 }, uSat: { value: 1.18 },
  };
  // Uma mistura só faz as duas coisas: tela = clarão·f + tela·vinheta·(1−f).
  // A cor sai em rgb, o fator que multiplica a tela sai em alfa (ONE, SRC_ALPHA).
  const mat = new THREE.ShaderMaterial({
    uniforms: { uVig: U.uVig, uFlash: U.uFlash, uFlashColor: U.uFlashColor },
    vertexShader: /* glsl */`varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: /* glsl */`
      varying vec2 vUv; uniform float uVig, uFlash; uniform vec3 uFlashColor;
      void main(){
        vec2 c = vUv - 0.5;
        float v = smoothstep(0.9, 0.22, length(c * vec2(1.0, 0.82)));
        float f = clamp(uFlash, 0.0, 1.0);
        gl_FragColor = vec4(uFlashColor * f, mix(1.0, v, uVig) * (1.0 - f));
      }`,
    depthTest: false, depthWrite: false, transparent: true, toneMapped: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.SrcAlphaFactor,
    blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
  });
  mat.userData.cfCru = true;
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  const camada = new THREE.Scene();
  camada.add(quad);
  const camQuad = new THREE.Camera();

  const api = {
    direto: true, gradeOk,
    composer: null, gtao: null, bloom: null, final: { uniforms: U }, U,
    quality: 1,
    setQuality() {},
    configure() {},
    syncSize() {
      const pr = renderer.getPixelRatio();
      U.uRes.value.set(innerWidth * pr, innerHeight * pr);
    },
    resize() {
      renderer.setSize(innerWidth, innerHeight, false);
      api.syncSize();
    },
    render() {
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
      if (U.uVig.value > 0.001 || U.uFlash.value > 0.002) {
        const ac = renderer.autoClear;
        renderer.autoClear = false;
        renderer.render(camada, camQuad);
        renderer.autoClear = ac;
      }
    },
  };
  return api;
}
