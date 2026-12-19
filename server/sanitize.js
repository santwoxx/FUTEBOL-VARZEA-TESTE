// Limpeza do que o cliente manda sobre si mesmo (nome e aparencia).
//
// Esses dados nao ficam so no servidor: vao no elenco para TODOS os jogadores
// da sala, que montam o boneco 3D e a carta FUT a partir deles. Antes iam como
// chegavam — um nome com HTML, uma tatuagem de 1 milhao de pixels ou uma cor
// que nao e cor podia derrubar a montagem da cena (ou pior) no navegador dos
// outros. Aqui so passa o formato esperado; o resto cai no padrao do jogo.
//
// A validacao e por FORMATO, nao por lista de valores: um corte de cabelo novo
// no frontend continua chegando aos outros sem precisar mexer no servidor.

const COR_HEX = /^#[0-9a-f]{3,8}$/i;
const COR_NOME = /^[a-z]{3,20}$/i;          // "transparent", "white"...
const ESTILO = /^[a-z0-9_-]{1,24}$/i;

const CORES = ["skinColor", "hairColor", "jerseyColor", "jerseySecColor", "shortsColor",
               "sockColor", "cleatColor", "cleatSecColor"];
// "personagem": o atleta do elenco (kaito, yuna, ryo, mika ou classico). O
// cliente confere se conhece o nome; aqui vale a mesma regra de formato.
const ESTILOS = ["hairStyle", "faceShape", "sleeveType", "tattooStyle", "jerseyStyle",
                 "cleatStyle", "bodyType", "personagem"];

function cor(v) {
  return typeof v === "string" && (COR_HEX.test(v) || COR_NOME.test(v)) ? v : undefined;
}

export function sanitizarConfig(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null;
  const out = {};
  for (const k of CORES) {
    const c = cor(cfg[k]);
    if (c) out[k] = c;
  }
  for (const k of ESTILOS) {
    if (typeof cfg[k] === "string" && ESTILO.test(cfg[k])) out[k] = cfg[k];
  }
  const acc = Number(cfg.accessory);
  if (Number.isInteger(acc) && acc >= 0 && acc <= 64) out.accessory = acc;
  const h = Number(cfg.heightScale);
  if (Number.isFinite(h)) out.heightScale = Math.max(0.8, Math.min(1.5, h));
  if (cfg.foot === -1 || cfg.foot === 1) out.foot = cfg.foot;
  // Tatuagem de pixel art: 16x16, uma cor por pixel. Qualquer coisa fora disso
  // some (o jogo trata ausencia como "sem tatuagem").
  if (Array.isArray(cfg.pixelTattoo) && cfg.pixelTattoo.length === 256) {
    const px = cfg.pixelTattoo.map((c) => cor(c) || "transparent");
    if (px.some((c) => c !== "transparent")) out.pixelTattoo = px;
  }
  return out;
}

// Nome exibido na plaquinha, na carta e na voz. Sem caracteres de controle e
// sem os sinais que o HTML interpreta: o jogo ja escapa, mas nome nao precisa
// deles.
export function sanitizarNome(v) {
  return String(v ?? "")
    .replace(/[\u0000-\u001f\u007f<>"'`&\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 14)
    .trim();
}

// Identificador da aba do navegador (aleatorio, gerado no cliente).
export function sanitizarAba(v) {
  return typeof v === "string" && /^[a-z0-9]{6,32}$/i.test(v) ? v : "";
}
