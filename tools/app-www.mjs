/* Monta a pasta www do app Android a partir de frontend/, pronta para abrir
   SEM internet.

   O site busca o three.js, o Firebase e as fontes nas CDNs (jsdelivr, gstatic,
   Google Fonts). Sem internet o jogo nem começa: um import que falha derruba o
   <script type="module"> inteiro. Aqui esses arquivos são baixados (cache em
   mobile-app/.vendor-cache) e vão para www/vendor/, e o mapa de importação da
   cópia do app passa a apontar para eles. O código do jogo não muda: o
   navegador só troca o endereço de onde cada módulo vem.

   A voz (livekit) continua na CDN: ela só funciona com internet mesmo.

   uso:  node --use-system-ca tools/app-www.mjs [pasta-www ...]
         padrão: mobile-app/www. O --use-system-ca faz o Node aceitar os
         certificados do sistema (antivírus que inspeciona HTTPS). */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FRONT = path.join(RAIZ, "frontend");
const CACHE = path.join(RAIZ, "mobile-app", ".vendor-cache");
const DESTINOS = (process.argv.length > 2 ? process.argv.slice(2) : [path.join(RAIZ, "mobile-app", "www")])
  .map((d) => path.resolve(d));
// Fora do app: as páginas de prévia, a config da Vercel e o atleta antigo (o
// jogo não o carrega mais, loadAthleteAsset não é chamado: ~5 MB a menos).
const FORA = ["preview", "vercel.json", path.join("assets", "visual", "athlete")];
// Chrome de celular: o Google Fonts responde woff2.
const UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

for (const d of DESTINOS) {
  // A pasta de destino é espelhada (o que não veio do frontend sai): só "www".
  if (path.basename(d) !== "www") throw new Error(`destino precisa ser uma pasta www: ${d}`);
}

function noCache(url) {
  const u = new URL(url);
  const partes = [u.host, ...u.pathname.split("/").filter(Boolean).map(decodeURIComponent)];
  if (u.search) partes[partes.length - 1] += "_" + crypto.createHash("sha1").update(u.search).digest("hex").slice(0, 10);
  return path.join(CACHE, ...partes);
}

async function baixar(url) {
  const arq = noCache(url);
  if (fs.existsSync(arq)) return fs.readFileSync(arq);
  const r = await fetch(url, { headers: { "user-agent": UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status} em ${url}`);
  const dados = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(path.dirname(arq), { recursive: true });
  fs.writeFileSync(arq, dados);
  return dados;
}

// Onde o arquivo de uma URL fica dentro do www (caminho de URL, com "/").
const vendorDe = (url) => { const u = new URL(url); return "vendor/" + u.host + decodeURIComponent(u.pathname); };
const ehModulo = (url) => /\.m?js$/.test(new URL(url).pathname);

const html = fs.readFileSync(path.join(FRONT, "index.html"), "utf8");
const RE_MAPA = /<script type="importmap">([\s\S]*?)<\/script>/;
const RE_FONTE = /<link href="(https:\/\/fonts\.googleapis\.com\/css2\?[^"]+)" rel="stylesheet">/;
const RE_PRECONNECT = /<link rel="preconnect" href="https:\/\/fonts\.(googleapis|gstatic)\.com"( crossorigin)?>\r?\n/g;
const mm = RE_MAPA.exec(html);
if (!mm) throw new Error("index.html sem o <script type=\"importmap\">");
const mapa = JSON.parse(mm[1]).imports || {};

// Especificador de import -> URL absoluta (ou null: arquivo do próprio jogo).
function resolver(spec, base) {
  if (/^https?:\/\//.test(spec)) return spec;
  if (/^\.{0,2}\//.test(spec)) return base ? new URL(spec, base).href : null;
  if (Object.prototype.hasOwnProperty.call(mapa, spec)) return mapa[spec];
  for (const [k, v] of Object.entries(mapa)) {
    if (k.endsWith("/") && spec.startsWith(k)) return v + spec.slice(k.length);
  }
  return null;
}

function especificadores(codigo) {
  const r = new Set();
  for (const re of [/\bfrom\s*["']([^"'\n]+)["']/g, /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g, /\bimport\s*["']([^"'\n]+)["']/g]) {
    for (const m of codigo.matchAll(re)) r.add(m[1]);
  }
  return [...r];
}

function listar(dir, rel = "", filtrar = true) {
  const r = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const p = path.join(rel, e.name);
    if (filtrar && FORA.some((f) => p === f || p.startsWith(f + path.sep))) continue;
    if (e.isDirectory()) r.push(...listar(dir, p, filtrar));
    else r.push(p);
  }
  return r;
}

// 1) Módulos de fora: os do mapa e os importados pelo jogo, e o que eles importam.
const arquivosFront = listar(FRONT);
const sementes = new Set();
const codigos = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
for (const f of arquivosFront) if (f.endsWith(".js")) codigos.push(fs.readFileSync(path.join(FRONT, f), "utf8"));
for (const c of codigos) {
  for (const s of especificadores(c)) {
    const u = resolver(s, null);
    if (u && /^https?:/.test(u)) sementes.add(u);
  }
}
for (const v of Object.values(mapa)) if (/^https?:/.test(v) && !v.endsWith("/")) sementes.add(v);

const vendor = new Map();   // url -> Buffer
const fila = [...sementes];
while (fila.length) {
  const url = fila.shift();
  if (vendor.has(url)) continue;
  let dados;
  try {
    dados = await baixar(url);
  } catch (e) {
    if (sementes.has(url)) throw e;
    console.warn(`  aviso: não baixou ${url} (${e.message}) — import citado em texto?`);
    continue;
  }
  vendor.set(url, dados);
  if (!ehModulo(url)) continue;
  for (const s of especificadores(dados.toString("utf8"))) {
    const alvo = resolver(s, url);
    if (alvo && /^https?:/.test(alvo) && !vendor.has(alvo)) fila.push(alvo);
  }
}

// 2) Fontes: o CSS do Google Fonts com os woff2 trocados por cópias locais.
const mf = RE_FONTE.exec(html);
if (!mf) throw new Error("index.html sem o <link> do Google Fonts");
let css = (await baixar(mf[1].replace(/&amp;/g, "&"))).toString("utf8");
const fontes = [];
css = css.replace(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/g, (_, u) => {
  fontes.push(u);
  return `url(${vendorDe(u).slice("vendor/".length)})`;
});
for (const u of fontes) vendor.set(u, await baixar(u));

// 3) O index.html do app.
const novoMapa = {};
for (const [k, v] of Object.entries(mapa)) novoMapa[k] = /^https?:/.test(v) ? "./" + vendorDe(v) : v;
for (const url of vendor.keys()) if (ehModulo(url)) novoMapa[url] = "./" + vendorDe(url);
let saida = html.replace(RE_MAPA, () =>
  "<!-- App: three.js e Firebase vêm de www/vendor (tools/app-www.mjs), para abrir sem internet. -->\n" +
  `<script type="importmap">\n${JSON.stringify({ imports: novoMapa }, null, 2)}\n</script>`);
const antes = saida.length;
saida = saida.replace(RE_PRECONNECT, "");
if (saida.length === antes) throw new Error("index.html sem os <link rel=preconnect> das fontes");
saida = saida.replace(RE_FONTE, '<link href="vendor/fonts.css" rel="stylesheet">');

// 4) Espelha em cada destino.
for (const destino of DESTINOS) {
  const fica = new Set();
  const gravar = (rel, dados) => {
    const arq = path.join(destino, rel);
    fica.add(path.normalize(rel));
    if (fs.existsSync(arq) && fs.readFileSync(arq).equals(dados)) return;
    fs.mkdirSync(path.dirname(arq), { recursive: true });
    fs.writeFileSync(arq, dados);
  };
  for (const f of arquivosFront) if (f !== "index.html") gravar(f, fs.readFileSync(path.join(FRONT, f)));
  gravar("index.html", Buffer.from(saida, "utf8"));
  for (const [url, dados] of vendor) gravar(vendorDe(url).split("/").join(path.sep), dados);
  gravar(path.join("vendor", "fonts.css"), Buffer.from(css, "utf8"));

  const sobras = listar(destino, "", false).filter((f) => !fica.has(path.normalize(f)));
  for (const f of sobras) fs.rmSync(path.join(destino, f));
  const tamanho = [...fica].reduce((s, f) => s + fs.statSync(path.join(destino, f)).size, 0);
  console.log(`${destino}: ${fica.size} arquivos, ${(tamanho / 1048576).toFixed(1)} MB` +
    (sobras.length ? `; removidos: ${sobras.join(", ")}` : ""));
}
const kb = [...vendor.values()].reduce((s, b) => s + b.length, 0) / 1024;
console.log(`vendor: ${vendor.size} arquivos (${kb.toFixed(0)} KB) — ${[...vendor.keys()].filter(ehModulo).length} módulos, ${fontes.length} fontes`);
