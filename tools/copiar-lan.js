// Copia a sala do servidor para o navegador (modo MESMO WI-FI).
//
// No Wi-Fi a partida roda no aparelho de quem cria a sala, com a MESMA
// simulacao do servidor: server/room.js, server/sanitize.js e server/shared/.
// A Vercel so publica a pasta frontend/, entao os arquivos vao copiados para
// frontend/lan/servidor/, sem mudar uma linha (os imports relativos continuam
// valendo). Rode depois de mexer em qualquer um deles:
//
//   node tools/copiar-lan.js            copia
//   node tools/copiar-lan.js --conferir so confere; sai com erro se estiver velho
//
// Zero dependencias de proposito.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESTINO = path.join(ROOT, "frontend", "lan", "servidor");
const ARQUIVOS = [
  "room.js",
  "sanitize.js",
  "shared/constants.js",
  "shared/sim.js",
  "shared/protocol.js"
];

const conferir = process.argv.includes("--conferir");
let velhos = 0;
for (const rel of ARQUIVOS) {
  const de = path.join(ROOT, "server", rel);
  const para = path.join(DESTINO, rel);
  const texto = fs.readFileSync(de);
  const atual = fs.existsSync(para) ? fs.readFileSync(para) : null;
  if (atual && atual.equals(texto)) continue;
  velhos++;
  if (conferir) { console.log(`velho: frontend/lan/servidor/${rel}`); continue; }
  fs.mkdirSync(path.dirname(para), { recursive: true });
  fs.writeFileSync(para, texto);
  console.log(`copiado: server/${rel} -> frontend/lan/servidor/${rel}`);
}
if (conferir && velhos) {
  console.log("Rode: node tools/copiar-lan.js");
  process.exit(1);
}
if (!velhos) console.log("frontend/lan/servidor ja esta igual ao server/.");
