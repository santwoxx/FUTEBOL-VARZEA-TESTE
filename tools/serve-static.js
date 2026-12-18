// Servidor estático de DESENVOLVIMENTO para a pasta frontend/.
// Existe só porque ES modules não carregam via file:// — em produção quem
// serve isso é a Vercel. Zero dependências de propósito.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "frontend");
const PORT = process.env.WEB_PORT || 5173;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".ico": "image/x-icon", ".webmanifest": "application/manifest+json",
  ".mjs": "text/javascript; charset=utf-8", ".webp": "image/webp",
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json",
  ".hdr": "application/octet-stream", ".bin": "application/octet-stream"
};

http.createServer((req, res) => {
  let pathname = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (pathname.endsWith("/")) pathname += "index.html";   // /preview/ -> /preview/index.html

  const file = path.normalize(path.join(ROOT, pathname));
  if (!file.startsWith(ROOT)) { res.writeHead(403).end("Forbidden"); return; }

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end("404"); return; }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-store"        // dev: sempre a versão fresca
    });
    fs.createReadStream(file).pipe(res);
  });
}).listen(PORT, () => {
  console.log(`frontend (dev) em http://localhost:${PORT}`);
});
