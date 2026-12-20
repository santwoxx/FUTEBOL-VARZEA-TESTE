// Backend do CREATIVE FOOTBALL: API HTTP mínima + WebSocket das partidas.
//
// Este processo NÃO serve mais o jogo — o frontend estático vive na Vercel
// (pasta ../frontend). Aqui ficam apenas:
//   GET /health  → keep-alive / wake-up do plano free do Render
//   GET /rooms   → lista de salas abertas (fallback do lobby)
//   WebSocket    → salas autoritativas (30 ticks/s, 30 snapshots/s)

import http from "node:http";
import { WebSocketServer } from "ws";

import "./env.js";                 // le server/.env em dev (no-op em producao)

import { MODES } from "./shared/constants.js";
import { C2S, S2C, encode, decode, RECURSOS } from "./shared/protocol.js";
import { Room } from "./room.js";
import { voiceConfig, voiceToken } from "./voice.js";
import { accessConfig, checkMultiplayerAccess } from "./auth.js";
import { sanitizarConfig, sanitizarNome, sanitizarAba } from "./sanitize.js";

const PORT = process.env.PORT || 8080;

// Teto de snapshots represados por cliente antes de comecar a descartar.
// Um snapshot de 4v4 tem ~500 bytes, entao 8 KB e da ordem de 16 pacotes —
// quase um segundo de jogo parado na fila. Passou disso, a conexao nao esta
// dando conta e insistir so aumenta o atraso.
const SNAPSHOT_BACKLOG_MAX = 8 * 1024;

// Maior mensagem aceita de um cliente. O HELLO e o maior pacote legitimo (a
// aparencia com a tatuagem de pixel art chega a ~4 KB); um input tem ~250
// bytes. Sem este teto valia o padrao do `ws`: 100 MB por mensagem.
const MAX_MSG_BYTES = 32 * 1024;

// Mensagens por segundo por conexao. O jogo manda 30 inputs + um ping a cada
// 2,5s; o teto da folga para rajadas (aba voltando do segundo plano) sem
// deixar um cliente modificado afogar o processo.
const MAX_MSGS_POR_SEG = 150;

// Repasse do Wi-Fi (LAN_RELAY): o anfitriao manda 30 snapshots/s PARA CADA
// convidado que nao ligou direto (num 4v4, ate 7), entao a conta e a parte.
// O teto de bytes segura um anfitriao modificado tentando usar o servidor de
// cano; o de fila, um convidado com a rede entupida (o atraso so cresceria).
const REPASSE_MSGS_POR_SEG = 600;
const REPASSE_BYTES_POR_SEG = 768 * 1024;
const REPASSE_FILA_MAX = 256 * 1024;
const PREFIXO_REPASSE = Buffer.from('{"t":"lan_relay"');
let lanRepassadas = 0;

// Quantos snapshots foram descartados por congestionamento desde que o
// processo subiu. Aparece em /health: se esse numero sobe rapido, o problema
// e a rede dos jogadores (ou o plano do Render), nao a simulacao.
let snapshotsDropped = 0;

// Origens autorizadas a falar com este backend. Em produção, defina
// ALLOWED_ORIGINS no Render com os domínios da Vercel separados por vírgula:
//   https://creative-football.vercel.app,https://seu-dominio.com
// Sem a variável definida, libera geral (útil em dev e em preview deploys).
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",").map(s => s.trim()).filter(Boolean);

// O app Android (Capacitor) serve o jogo de dentro do APK em https://localhost
// (o de iPhone seria capacitor://localhost). Com a allowlist ligada e sem estas
// origens, o servidor recusava o app com 401: o online e o MESMO WI-FI pela
// internet não abriam no celular. Não abre brecha para site nenhum: na internet
// ninguém tem essa origem (só um servidor na própria máquina da pessoa), e um
// cliente que não é navegador já manda a Origin que quiser.
const ORIGENS_DO_APP = ["https://localhost", "capacitor://localhost"];

function originAllowed(origin) {
  if (!ALLOWED_ORIGINS.length) return true;       // sem allowlist = liberado
  if (!origin) return true;                        // curl, apps nativos, health checks
  return ALLOWED_ORIGINS.includes(origin) || ORIGENS_DO_APP.includes(origin);
}

// Ecoa a origem em vez de "*": mantém a porta aberta para credenciais no futuro
// (o LiveKit token endpoint vai precisar) sem reescrever o CORS depois.
function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": originAllowed(origin) ? (origin || "*") : "null",
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400"
  };
}

// Salas que aparecem na lista: publicas, vivas e com vaga. Uma partida em
// andamento tambem entra — a vaga e de um bot, e quem entra assume o lugar dele
// sem atrapalhar ninguem (os outros nao recebem a cena de novo).
function listarSalas() {
  const list = [];
  for (const r of rooms.values()) {
    if (r.private || r.destroyed || r.isFull) continue;
    list.push(r.publicInfo());
  }
  // Esperando gente primeiro: e la que uma partida nova vai comecar.
  list.sort((a, b) => (a.started - b.started) || (b.players - a.players));
  return list;
}

// ───────────────────────────────── API HTTP ─────────────────────────────────

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  const cors = corsHeaders(origin);

  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  } catch (e) {
    pathname = req.url;
  }

  // Wake-up do free tier: o frontend bate aqui assim que a página abre, então
  // o Render acorda enquanto o jogador ainda está no menu.
  //
  // "/" responde igual a "/health" de propósito: antes da separação a raiz
  // servia o jogo e devolvia 200, então o health check do Render pode estar
  // apontado para lá. Devolver 404 na raiz reprovaria todo deploy.
  if (pathname === "/health" || pathname === "/") {
    res.writeHead(200, { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({
      ok: true,
      service: "creative-football-backend",   // o jogo em si vive na Vercel
      rooms: rooms.size,
      players: clients.size,
      voice: voiceConfig().enabled,
      betaClosed: accessConfig().enforced,    // multiplayer so para e-mails liberados
      betaList: accessConfig().source,        // de onde a lista foi lida (sem expor os e-mails)
      betaAllowed: accessConfig().allowed,    // QUANTOS e-mails o servidor aceita agora
      // ^ sem isto nao havia como saber, de fora, se a instancia no ar ja tinha
      //   visto o e-mail que acabou de ser acrescentado as regras. O numero nao
      //   revela quem esta na lista, mas responde "o convite chegou?".
      snapshotsDropped,
      lanSalas: lanSalas.size,                // salas do Wi-Fi esperando convidado
      lanRepassadas,                          // mensagens do Wi-Fi que precisaram passar por aqui
      uptime: Math.round(process.uptime())
    }));
    return;
  }

  if (pathname === "/rooms") {
    res.writeHead(200, { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(listarSalas()));
    return;
  }

  res.writeHead(404, { ...cors, "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not_found", hint: "backend só expõe /health, /rooms e o WebSocket" }));
});

// ──────────────────────────── WebSocket / salas ─────────────────────────────

// Agora que o frontend mora em outro dominio, o WebSocket deixa de ser
// same-origin: sem esta checagem qualquer site poderia abrir salas no seu
// servidor. Só vale quando ALLOWED_ORIGINS está definida.
const wss = new WebSocketServer({
  server,
  perMessageDeflate: false, // Desliga compressão para eliminar overhead de CPU e latência
  maxPayload: MAX_MSG_BYTES,
  verifyClient: ({ origin }) => originAllowed(origin)
});
const rooms = new Map();      // roomId -> Room
const clients = new Map();    // clientId -> client
let nextClientId = 1;

function findRoomById(id) {
  return rooms.get(Number(id)) || null;
}

// Codigo curto e unico para salas privadas (so numeros, facil de falar/digitar)
function newRoomCode() {
  for (let i = 0; i < 50; i++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    let clash = false;
    for (const r of rooms.values()) {
      if (r.private && r.code === code) { clash = true; break; }
    }
    if (!clash) return code;
  }
  return String(Math.floor(1000 + Math.random() * 9000));
}

// ─────────────────────────── mesmo Wi-Fi (P2P) ───────────────────────────
//
// A partida do Wi-Fi NAO roda aqui: roda no aparelho de quem criou a sala, e os
// amigos se ligam direto nele por WebRTC (na mesma rede o pacote nem sai de
// casa). O servidor so faz a apresentacao: guarda "codigo -> anfitriao" e
// repassa a oferta e a resposta do WebRTC entre os dois. Sao duas mensagens de
// poucos KB por convidado; depois disso ninguem mais passa por aqui.
//
// Quando a ligacao direta nao fecha (roteador que isola os aparelhos, dois PCs
// que nao se acham), o convidado pede o repasse: as mensagens da partida passam
// por aqui, sem abrir (a partida continua no aparelho de quem criou). Mais
// lento, mas joga.
//
// Nao pede login: nada aqui toca em conta, sala autoritativa ou voz.
const lanSalas = new Map();   // codigo -> client do anfitriao
const LAN_TENTATIVAS_POR_MIN = 8;   // codigo de 4 digitos: sem isto dava para varrer todos
const LAN_SDP_MAX = 16000;

function novoCodigoLan() {
  for (let i = 0; i < 80; i++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    if (!lanSalas.has(code)) return code;
  }
  return null;
}

function fecharLan(client) {
  if (client.lanCodigo && lanSalas.get(client.lanCodigo) === client) lanSalas.delete(client.lanCodigo);
  client.lanCodigo = null;
}

// So entre um anfitriao e quem digitou o codigo DELE, nos dois sentidos.
function parLan(a, b) {
  return !!((a.lanCodigo && lanSalas.get(a.lanCodigo) === a && b.lanAnfitriao === a.id)
         || (b.lanCodigo && lanSalas.get(b.lanCodigo) === b && a.lanAnfitriao === b.id));
}

// Caiu um lado do repasse: o outro fica sabendo na hora (sem isto, o convidado
// esperava 15 s de silencio para perceber).
function avisarFimDoRepasse(client) {
  if (!client.lanRepasse) return;
  for (const id of client.lanRepasse) {
    const outro = clients.get(id);
    if (outro) outro.send(S2C.LAN_RELAY, { from: client.id, c: "fechar" });
  }
  client.lanRepasse = null;
}

function novaSala(mode, opts = {}) {
  const room = new Room(mode, { ...opts, onEmpty: (r) => { if (rooms.get(r.id) === r) rooms.delete(r.id); } });
  rooms.set(room.id, room);
  return room;
}

// Porta da beta fechada. Criar sala, entrar em sala e entrar na fila so passam
// depois que o HELLO confirmou quem e o jogador. A conferencia do token bate
// nas chaves publicas do Google, entao e assincrona: a acao espera a promessa
// em vez de correr com ela — sem isso, quem cria a sala no mesmo instante em
// que se apresenta passaria pela porta antes de ela existir.
function withMpAccess(client, run) {
  const ready = client.authReady;
  if (!ready) {
    client.send(S2C.ERROR, { code: "login", message: "Entre com o Google para jogar online." });
    return;
  }
  ready.then((r) => {
    // Caiu enquanto o token era conferido: o "close" ja rodou com client.room
    // vazio, entao entrar agora deixaria um fantasma na sala para sempre.
    if (client.ws.readyState !== client.ws.OPEN) return;
    if (r && r.ok) { run(); return; }
    const beta = r && r.reason === "beta";
    client.send(S2C.ERROR, {
      code: beta ? "beta" : "login",
      message: beta
        ? "Multiplayer em beta fechada: seu e-mail ainda nao foi liberado."
        : "Sessao do Google expirou. Entre de novo para jogar online."
    });
  }).catch((e) => { console.error("acesso:", e && e.message); });
}

wss.on("connection", (ws) => {
  try {
    if (ws._socket) {
      ws._socket.setNoDelay(true); // Desativa algoritmo de Nagle (0ms buffer de pacotes)
      ws._socket.setKeepAlive(true, 10000);
    }
  } catch(e){}

  const client = {
    id: nextClientId++,
    ws,
    name: "JOGADOR",
    room: null,
    entId: 0,
    team: 0,
    // Fila de inputs (ver room.js): o ultimo recebido, o ultimo APLICADO (que e
    // o ack do snapshot) e os que ainda esperam o tick.
    lastRecvSeq: 0,
    ackSeq: 0,
    fila: [],
    alive: true,
    msgJanela: 0,
    msgConta: 0,
    send(type, data) {
      if (ws.readyState === ws.OPEN) {
        try { ws.send(encode(type, data)); } catch (e) { /* socket caindo */ }
      }
    },
    // Snapshot ja vem serializado (a sala monta um texto so para todo mundo).
    //
    // Se o socket deste cliente ja esta entupido, enfileirar mais snapshot so
    // aumenta o atraso dele: o pacote que chegaria depois de 2s ja nasce
    // velho. Pular e esperar o proximo — que carrega o estado mais novo — faz
    // quem esta com a rede ruim voltar ao presente em vez de assistir ao
    // passado em camera lenta.
    sendRaw(text) {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > SNAPSHOT_BACKLOG_MAX) { snapshotsDropped++; return; }
      try { ws.send(text); } catch (e) { /* socket caindo */ }
    }
  };
  clients.set(client.id, client);
  client.send(S2C.WELCOME, { id: client.id, modes: Object.keys(MODES), recursos: RECURSOS });

  ws.on("message", (raw, isBinary) => {
    client.alive = true;   // qualquer mensagem prova que a conexao vive

    // Limite de vazao: janela de 1s. Estourou um pouco, a mensagem e
    // ignorada; estourou muito (cliente modificado em loop), cai a conexao.
    // O repasse do Wi-Fi tem a conta dele (ver REPASSE_MSGS_POR_SEG).
    const agora = Date.now();
    const repasse = !isBinary && Buffer.isBuffer(raw) && raw.length > PREFIXO_REPASSE.length &&
      raw.subarray(0, PREFIXO_REPASSE.length).equals(PREFIXO_REPASSE);
    if (repasse) {
      if (agora - (client.repJanela || 0) >= 1000) { client.repJanela = agora; client.repConta = 0; client.repBytes = 0; }
      client.repBytes += raw.length;
      if (++client.repConta > REPASSE_MSGS_POR_SEG || client.repBytes > REPASSE_BYTES_POR_SEG) {
        if (client.repConta > REPASSE_MSGS_POR_SEG * 4 || client.repBytes > REPASSE_BYTES_POR_SEG * 4) { try { ws.terminate(); } catch (e) {} }
        return;
      }
    } else {
      if (agora - client.msgJanela >= 1000) { client.msgJanela = agora; client.msgConta = 0; }
      if (++client.msgConta > MAX_MSGS_POR_SEG) {
        if (client.msgConta > MAX_MSGS_POR_SEG * 4) { try { ws.terminate(); } catch (e) {} }
        return;
      }
    }
    if (isBinary) return;

    const msg = decode(raw.toString());
    if (!msg) return;
    // '{"t":"lan_relay","t":"input"...}': o JSON.parse fica com o ultimo "t".
    // Quem passou pela conta do repasse so pode ser repasse.
    if (repasse && msg.t !== C2S.LAN_RELAY) return;
    const d = msg.d && typeof msg.d === "object" ? msg.d : {};

    switch (msg.t) {
      case C2S.HELLO: {
        const n = sanitizarNome(d.name);
        if (n) client.name = n;
        if (d.customConfig !== undefined) client.customConfig = sanitizarConfig(d.customConfig);
        // O uid NAO vem do JSON. Ele e a identidade que a sala usa para
        // devolver o jogador ao mesmo boneco numa reconexao — e `addClient()`
        // tira da sala quem ja estiver la com a mesma identidade. Aceitar um
        // uid nao verificado dava a quem soubesse o uid alheio um botao de
        // expulsar. Ele so e preenchido pelo token conferido, logo abaixo.
        client.uid = null;
        client.identidade = null;
        // A aba (gerada pelo navegador e guardada na sessao da aba) entra na
        // identidade: duas abas da mesma conta sao dois jogadores — e o que
        // deixa testar o online sozinho —, e um F5 na mesma aba volta para o
        // mesmo boneco.
        client.aba = sanitizarAba(d.tab);
        const gols = Number(d.mpGoals);
        client.mpGoals = Number.isFinite(gols) ? Math.max(0, Math.min(1e6, Math.floor(gols))) : 0;
        // Funcao escolhida no lobby. So "keeper" muda alguma coisa; qualquer
        // outro valor cai na linha, que e o padrao.
        client.role = d.role === "keeper" ? "keeper" : "field";
        // Cliente que acerta o proprio ritmo de envio pelo "q" do snapshot. So
        // ele aguenta a fila fundindo tarde (ver FILA.dreno em room.js).
        client.ritmo = d.ritmo === true;
        client.cardTier = ["silver", "gold", "legend"].includes(d.cardTier) ? d.cardTier : "silver";

        // O lobby manda HELLO de novo antes de criar/entrar numa sala (o token
        // pode ter sido renovado no meio da sessao), entao reconferir aqui e
        // barato e evita que uma partida longa caia por token vencido.
        client.authReady = checkMultiplayerAccess(d.idToken).then((r) => {
          client.mpAllowed = r.ok;
          if (r.email) client.email = r.email;
          // Unica origem do uid: o token assinado pelo Google.
          client.uid = r.ok && r.uid ? r.uid : null;
          client.identidade = client.uid ? client.uid + (client.aba ? ":" + client.aba : "") : null;
          client.send(S2C.AUTH, { ok: r.ok, reason: r.reason, email: r.email || null });
          return r;
        }).catch((e) => {
          console.error("auth:", e.message);
          client.mpAllowed = false;
          client.send(S2C.AUTH, { ok: false, reason: "error" });
          return { ok: false, reason: "error" };
        });
        break;
      }
      case C2S.CREATE_ROOM: withMpAccess(client, () => {
        const mode = d.mode;
        if (!Object.prototype.hasOwnProperty.call(MODES, mode)) {
          client.send(S2C.ERROR, { message: "Modo invalido" });
          return;
        }
        const privateRoom = !!d.private;
        if (client.room) client.room.removeClient(client);
        const room = novaSala(mode, {
          private: privateRoom,
          code: privateRoom ? newRoomCode() : ""
        });
        if (!room.addClient(client)) {
          room.destroy();
          client.send(S2C.ERROR, { message: "Nao foi possivel entrar na sala" });
          return;
        }
        client.send(S2C.ROOM_CREATED, { ...room.publicInfo(), code: room.private ? room.code : undefined });
      });
      break;
      case C2S.JOIN_ROOM: withMpAccess(client, () => {
        const room = findRoomById(d.id);
        if (!room || room.destroyed) {
          client.send(S2C.ERROR, { code: "room_gone", message: "Sala nao encontrada" });
          return;
        }
        if (room.private && String(d.code || "") !== room.code) {
          client.send(S2C.ERROR, { message: "Codigo incorreto" });
          return;
        }
        // Clique duplo em ENTRAR (ou reconexao que ja tinha entrado): sair e
        // entrar de novo na mesma sala podia esvazia-la por um instante e
        // destrui-la. Basta reenviar o estado.
        if (client.room === room) {
          client.send(S2C.ROOM_JOINED, { ...room.publicInfo(), code: room.private ? room.code : undefined });
          client.send(S2C.MATCH_START, room.payloadPara(client, { started: room.started, reconexao: true }));
          return;
        }
        if (client.room) client.room.removeClient(client);
        if (!room.addClient(client)) {
          client.send(S2C.ERROR, { code: "full", message: "Sala cheia" });
          return;
        }
        client.send(S2C.ROOM_JOINED, {
          ...room.publicInfo(),
          code: room.private ? room.code : undefined
        });
      });
      break;
      case C2S.GET_ROOMS: {
        client.send(S2C.ROOM_LIST, { rooms: listarSalas() });
        break;
      }
      case C2S.QUEUE: withMpAccess(client, () => {
        const mode = d.mode;
        if (!Object.prototype.hasOwnProperty.call(MODES, mode)) {
          client.send(S2C.ERROR, { message: "Modo invalido" });
          return;
        }
        if (client.room) client.room.removeClient(client);
        // Fila: entra na Sala publica deste modo (auto-matchmaking)
        const room = findOpenOrCreate(mode);
        if (!room.addClient(client)) {
          client.send(S2C.ERROR, { message: "Sala cheia, tente de novo" });
          return;
        }
        client.send(S2C.QUEUED, {
          mode, players: room.playerCount, capacity: room.capacity
        });
      });
      break;
      case C2S.INPUT: {
        if (client.room) client.room.setInput(client, d);
        break;
      }
      case C2S.LEAVE: {
        if (client.room) client.room.removeClient(client, { explicito: true });
        break;
      }
      case C2S.VOICE_TOKEN: {
        // Sala e time saem do estado do servidor, NUNCA do que o cliente pediu:
        // e isso que impede alguem de forjar um token para a voz de outra
        // partida (ou do time adversario) so mexendo no JSON.
        if (!client.room || !client.entId) {
          client.send(S2C.VOICE_TOKEN, { error: "not_in_room" });
          return;
        }
        // No 1v1 cada jogador fica num time, entao voz de time nao tem com quem
        // falar. Melhor nao mostrar HUD nenhum do que mostrar "aperte T" para
        // quem esta sozinho no time.
        if (client.room.teamSize < 2) {
          client.send(S2C.VOICE_TOKEN, { error: "solo" });
          return;
        }
        // Assinar um JWT e barato, mas nao a ponto de aceitar spam do cliente.
        const now = Date.now();
        if (client.lastVoiceToken && now - client.lastVoiceToken < 3000) return;
        client.lastVoiceToken = now;

        voiceToken({
          roomId: client.room.id,
          team: client.team,
          entId: client.entId,
          name: client.name
        }).then((v) => {
          client.send(S2C.VOICE_TOKEN, v || { error: "voice_disabled" });
        }).catch((err) => {
          console.error("voice token:", err.message);
          client.send(S2C.VOICE_TOKEN, { error: "token_failed" });
        });
        break;
      }
      case C2S.PING: {
        const t = Number(d.t);
        client.send(S2C.PONG, { t: Number.isFinite(t) ? t : 0 });
        break;
      }
      case C2S.LAN_HOST: {
        // Pedir de novo (reconexao do aviso, segundo toque) devolve o mesmo codigo.
        if (!client.lanCodigo || lanSalas.get(client.lanCodigo) !== client) {
          const code = novoCodigoLan();
          if (!code) { client.send(S2C.ERROR, { code: "lan_cheio", message: "Muitas salas no Wi-Fi agora. Tente de novo." }); break; }
          client.lanCodigo = code;
          lanSalas.set(code, client);
        }
        client.send(S2C.LAN_CODE, { code: client.lanCodigo });
        break;
      }
      case C2S.LAN_JOIN: {
        const agora = Date.now();
        client.lanTentativas = (client.lanTentativas || []).filter((t) => agora - t < 60000);
        if (client.lanTentativas.length >= LAN_TENTATIVAS_POR_MIN) {
          client.send(S2C.ERROR, { code: "lan_limite", message: "Muitas tentativas. Espere um minuto e confira o codigo." });
          break;
        }
        client.lanTentativas.push(agora);
        const host = lanSalas.get(String(d.code || "").trim());
        if (!host || host === client || host.ws.readyState !== host.ws.OPEN) {
          client.send(S2C.ERROR, { code: "lan_nada", message: "Nenhuma sala com esse codigo. Confira o numero no celular de quem criou." });
          break;
        }
        client.lanAnfitriao = host.id;
        host.send(S2C.LAN_PEER, { peer: client.id, name: sanitizarNome(d.name) || "JOGADOR" });
        break;
      }
      case C2S.LAN_SIGNAL: {
        const alvo = clients.get(Number(d.to));
        if (!alvo || alvo === client || !parLan(client, alvo)) break;
        if (typeof d.sdp !== "string" || d.sdp.length > LAN_SDP_MAX) break;
        alvo.send(S2C.LAN_SIGNAL, { from: client.id, tipo: d.tipo === "answer" ? "answer" : "offer", sdp: d.sdp });
        break;
      }
      case C2S.LAN_RELAY: {
        const alvo = clients.get(Number(d.to));
        if (!alvo || alvo === client || !parLan(client, alvo)) break;
        const c = d.c === "abrir" || d.c === "ok" || d.c === "fechar" ? d.c : undefined;
        const x = typeof d.x === "string" ? d.x : undefined;
        if (c === undefined && x === undefined) break;
        // Convidado com a rede entupida: segurar mais so aumenta o atraso dele
        // (e a memoria daqui). O anfitriao pula snapshot quando a PROPRIA fila
        // enche; esta e a do outro lado.
        if (x !== undefined && alvo.ws.bufferedAmount > REPASSE_FILA_MAX) { snapshotsDropped++; break; }
        if (c === "fechar") {
          if (client.lanRepasse) client.lanRepasse.delete(alvo.id);
          if (alvo.lanRepasse) alvo.lanRepasse.delete(client.id);
        } else {
          (client.lanRepasse || (client.lanRepasse = new Set())).add(alvo.id);
          (alvo.lanRepasse || (alvo.lanRepasse = new Set())).add(client.id);
        }
        lanRepassadas++;
        alvo.send(S2C.LAN_RELAY, { from: client.id, c, x, f: d.f ? 1 : undefined });
        break;
      }
      case C2S.LAN_STOP: {
        fecharLan(client);
        break;
      }
    }
  });

  ws.on("pong", () => { client.alive = true; });

  // Queda (e nao saida pelo botao): a sala guarda o lugar para a reconexao.
  const caiu = () => {
    if (client.room) client.room.removeClient(client, { explicito: false });
    fecharLan(client);
    avisarFimDoRepasse(client);
    clients.delete(client.id);
  };
  ws.on("close", caiu);
  ws.on("error", caiu);
});

function findOpenOrCreate(mode) {
  // Prefere quem ainda esta esperando gente; partida em andamento so se nao
  // houver nenhuma assim.
  let rolando = null;
  for (const r of rooms.values()) {
    if (r.mode !== mode || r.isFull || r.private || r.destroyed) continue;
    if (!r.started) return r;
    rolando = rolando || r;
  }
  return rolando || novaSala(mode);
}

// Mata conexoes zumbis (importante em hospedagem gratuita, que derruba sockets).
// Qualquer mensagem do cliente tambem conta como sinal de vida — o jogo manda
// ping a cada 2,5s, entao uma conexao morta no meio da partida e percebida em
// no maximo dois ciclos, e o lugar dela fica guardado para a reconexao.
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) { try { c.ws.terminate(); } catch (e) {} continue; }
    c.alive = false;
    try { c.ws.ping(); } catch (e) { /* ignora */ }
  }
}, 15000);

server.listen(PORT, () => {
  console.log(`CREATIVE FOOTBALL — backend na porta ${PORT}`);
  console.log(`WebSocket: ws://localhost:${PORT}  ·  Health: http://localhost:${PORT}/health`);
  const v = voiceConfig();
  console.log(v.enabled
    ? `VoIP LiveKit ativo: ${v.url}`
    : `VoIP desligado (defina LIVEKIT_URL, LIVEKIT_API_KEY e LIVEKIT_API_SECRET)`);
  console.log(ALLOWED_ORIGINS.length
    ? `CORS restrito a: ${ALLOWED_ORIGINS.join(", ")}`
    : `CORS liberado (defina ALLOWED_ORIGINS em producao)`);
  const acc = accessConfig();
  console.log(acc.enforced
    ? `Multiplayer em BETA FECHADA: ${acc.allowed} e-mail(s) liberado(s), lista de ${acc.source}`
    : `Multiplayer ABERTO (lista: ${acc.source}) — ponha e-mails em betaEmails() no firestore.rules`);
});
