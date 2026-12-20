/* ═══════════════════════════ MESMO WI-FI ═══════════════════════════

   A partida roda no aparelho de quem cria a sala, com a MESMA simulação do
   servidor (frontend/lan/servidor é cópia de server/, ver tools/copiar-lan.js).
   Os amigos se ligam DIRETO nesse aparelho por WebRTC: na mesma rede o pacote
   nem sai de casa, e o atraso cai de ~200 ms (Render, EUA) para poucos ms.

   O backend só faz a apresentação: o anfitrião pede um código de 4 dígitos, o
   convidado digita, e o servidor repassa a oferta e a resposta do WebRTC entre
   os dois. Depois disso ninguém mais passa por lá.

   Para o jogo, os dois lados viram um objeto com cara de WebSocket (readyState,
   send, onopen, onmessage, onclose, close): o resto do cliente online —
   predição, interpolação, HUD — não sabe a diferença.

   Não pede login, e o HELLO que viaja para o anfitrião vai SEM o token do
   Google (quem cria a sala não tem por que receber a credencial de ninguém). */

import { Room } from "./servidor/room.js";
import { C2S, S2C, encode, decode, RECURSOS } from "./servidor/shared/protocol.js";
import { MODES } from "./servidor/shared/constants.js";
import { sanitizarConfig, sanitizarNome } from "./servidor/sanitize.js";

// STUN só ajuda quando os aparelhos não se acham pelo endereço local (roteador
// que bloqueia mDNS entre clientes). Na mesma rede o caminho direto ganha.
const ICE = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
// Juntar os caminhos possíveis antes de mandar a oferta. Medido no Chrome: o
// endereço local sai em ~10 ms e o do STUN em ~50 ms, mas o "terminei" só vem
// ~15 s depois (um servidor STUN que não responde por IPv6 segura tudo). Então
// a oferta vai quando os caminhos PARAM de chegar, com um teto.
const ESPERA_CANDIDATOS_MS = 2500;
const SILENCIO_CANDIDATOS_MS = 350;
const PRAZO_LIGAR_MS = 20000;       // do código digitado até o canal abrir
const QUEDA_MS = 8000;              // "disconnected" por mais que isto = caiu
const BACKLOG_MAX = 8 * 1024;       // mesmo teto do servidor (server.js)
const TENTATIVAS_SINAL = 12;        // ~48 s: cobre o Render acordando
const ABERTO = 1, FECHADO = 3;

const ERRO_LIGAR = "Não deu para ligar os dois aparelhos. Confira se os dois estão no MESMO Wi-Fi " +
  "(e não no 4G) e tente de novo. Alguns roteadores de visita isolam os aparelhos.";

export function suportado() {
  return typeof RTCPeerConnection === "function";
}

// O PRIMEIRO RTCPeerConnection da página leva ~2 s (o navegador levanta a pilha
// de rede do WebRTC). O lobby chama isto ao abrir: quando o jogador tocar em
// criar ou entrar, essa conta já está paga.
let aquecido = false;
export function aquecer() {
  if (aquecido || !suportado()) return;
  aquecido = true;
  try {
    const pc = new RTCPeerConnection({ iceServers: [] });
    pc.createDataChannel("aquecer");
    pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {}).finally(() => setTimeout(() => pc.close(), 1500));
  } catch (e) { /* sem WebRTC: o lobby avisa na hora de usar */ }
}

// ───────────────────── apresentação (WebSocket até o backend) ─────────────────────

function abrirSinal(url, aviso, cancelado) {
  return new Promise((resolve, reject) => {
    let tentativa = 0;
    const tentar = () => {
      if (cancelado()) { reject(new Error("cancelado")); return; }
      tentativa++;
      let ws;
      try { ws = new WebSocket(url); } catch (e) { reject(new Error("Endereço do servidor inválido.")); return; }
      let abriu = false, pronto = false;
      const ouvintes = new Map();
      const sinal = {
        enviar(t, d) { if (ws.readyState === 1) ws.send(encode(t, d)); },
        on(t, fn) { ouvintes.set(t, fn); },
        fechar() { try { ws.close(); } catch (e) { /* já fechado */ } },
        get aberto() { return ws.readyState === 1; }
      };
      const acordando = setTimeout(() => {
        if (!abriu) aviso("Acordando o servidor (plano grátis, até ~40 s)...");
      }, 2500);
      ws.onopen = () => { abriu = true; clearTimeout(acordando); };
      ws.onmessage = (ev) => {
        const msg = decode(typeof ev.data === "string" ? ev.data : "");
        if (!msg) return;
        if (msg.t === S2C.WELCOME) {
          const rec = msg.d && Array.isArray(msg.d.recursos) ? msg.d.recursos : [];
          if (!rec.includes("wifi")) {
            sinal.fechar();
            reject(new Error("O servidor ainda não tem o modo Wi-Fi: ele precisa ser atualizado."));
            return;
          }
          pronto = true;
          resolve(sinal);
          return;
        }
        const fn = ouvintes.get(msg.t);
        if (fn) fn(msg.d && typeof msg.d === "object" ? msg.d : {});
      };
      ws.onerror = () => { /* o onclose cuida */ };
      ws.onclose = () => {
        clearTimeout(acordando);
        if (pronto) { const fn = ouvintes.get("__fechou"); if (fn) fn(); return; }
        if (abriu) { reject(new Error("O servidor fechou a conexão.")); return; }
        // Nunca abriu: quase sempre é o plano grátis do Render acordando.
        if (tentativa < TENTATIVAS_SINAL && !cancelado()) {
          aviso(`Acordando o servidor... (tentativa ${tentativa}/${TENTATIVAS_SINAL})`);
          setTimeout(tentar, 4000);
        } else {
          reject(new Error("O servidor não respondeu. Confira a internet e tente de novo."));
        }
      };
    };
    tentar();
  });
}

// Espera o WebRTC juntar os caminhos (endereço local, endereço visto pelo STUN).
// A oferta vai inteira numa mensagem só (os caminhos vão dentro dela).
// Chamar ANTES do setLocalDescription: os primeiros caminhos saem logo nele.
function esperarCandidatos(pc) {
  return new Promise((resolve) => {
    let silencio = 0, acabou = false;
    const fim = () => {
      if (acabou) return;
      acabou = true;
      clearTimeout(prazo); clearTimeout(silencio);
      pc.removeEventListener("icegatheringstatechange", ver);
      pc.removeEventListener("icecandidate", cand);
      resolve();
    };
    const ver = () => { if (pc.iceGatheringState === "complete") fim(); };
    const cand = (e) => {
      if (!e.candidate) { fim(); return; }
      clearTimeout(silencio);
      // Já tem o endereço local e o do STUN (ou o local e nada mais vem): basta.
      silencio = setTimeout(fim, SILENCIO_CANDIDATOS_MS);
    };
    const prazo = setTimeout(fim, ESPERA_CANDIDATOS_MS);
    pc.addEventListener("icegatheringstatechange", ver);
    pc.addEventListener("icecandidate", cand);
  });
}

// "disconnected" pode voltar sozinho (o Wi-Fi oscilou); "failed" não volta.
function vigiarQueda(pc, aoCair) {
  let t = 0;
  pc.addEventListener("connectionstatechange", () => {
    const s = pc.connectionState;
    clearTimeout(t);
    if (s === "failed" || s === "closed") aoCair();
    else if (s === "disconnected") t = setTimeout(() => { if (pc.connectionState === "disconnected") aoCair(); }, QUEDA_MS);
  });
}

// ─────────────────────────── anfitrião: o "servidor" ───────────────────────────
//
// O mesmo papel do server.js, só com o que uma sala do Wi-Fi precisa: uma sala,
// sem login, sem lista de salas, sem voz.

class MiniServidor {
  constructor(aoMudar) {
    this.room = null;
    this.clientes = new Map();
    this.proximoId = 1;
    this.pendentes = new Map();     // peer do backend -> { pc, dc, client }
    this.aoMudar = aoMudar;
    this.desligado = false;
  }

  novoCliente(transporte, local) {
    const id = this.proximoId++;
    const client = {
      id, ws: transporte, local: !!local,
      name: "JOGADOR", room: null, entId: 0, team: 0,
      identidade: null, role: "field", ritmo: false,
      lastRecvSeq: 0, ackSeq: 0, fila: [],
      send(type, data) { transporte.enviar(encode(type, data)); },
      // Snapshot: se o canal do convidado está entupido, pula este e manda o
      // próximo (mais novo) — igual ao servidor.
      sendRaw(texto) { if (!transporte.cheio()) transporte.enviar(texto); }
    };
    this.clientes.set(id, client);
    client.send(S2C.WELCOME, { id, modes: Object.keys(MODES), recursos: RECURSOS });
    return client;
  }

  mensagem(client, raw) {
    if (this.desligado || !this.clientes.has(client.id)) return;
    const msg = decode(typeof raw === "string" ? raw : "");
    if (!msg) return;
    const d = msg.d && typeof msg.d === "object" ? msg.d : {};
    switch (msg.t) {
      case C2S.HELLO: {
        const n = sanitizarNome(d.name);
        if (n) client.name = n;
        if (d.customConfig !== undefined) client.customConfig = sanitizarConfig(d.customConfig);
        const gols = Number(d.mpGoals);
        client.mpGoals = Number.isFinite(gols) ? Math.max(0, Math.min(1e6, Math.floor(gols))) : 0;
        client.role = d.role === "keeper" ? "keeper" : "field";
        client.ritmo = d.ritmo === true;
        client.cardTier = ["silver", "gold", "legend"].includes(d.cardTier) ? d.cardTier : "silver";
        break;
      }
      case C2S.CREATE_ROOM: {
        // Só o próprio aparelho cria a sala do Wi-Fi.
        if (!client.local || this.room) break;
        const mode = Object.prototype.hasOwnProperty.call(MODES, d.mode) ? d.mode : "1v1";
        const room = new Room(mode, {
          private: true, code: "", esperarAnfitriao: true,
          onEmpty: (r) => { if (this.room === r) this.room = null; this.avisar(); }
        });
        this.room = room;
        if (!room.addClient(client)) {
          room.destroy();
          client.send(S2C.ERROR, { message: "Não foi possível abrir a sala." });
          break;
        }
        client.send(S2C.ROOM_CREATED, { ...room.publicInfo(), code: undefined });
        this.avisar();
        break;
      }
      case C2S.JOIN_ROOM: {
        const room = this.room;
        if (!room || room.destroyed) {
          client.send(S2C.ERROR, { code: "room_gone", message: "A sala do Wi-Fi foi fechada." });
          break;
        }
        if (client.room === room) {
          client.send(S2C.MATCH_START, room.payloadPara(client, { started: room.started, reconexao: true }));
          break;
        }
        if (!room.addClient(client)) {
          client.send(S2C.ERROR, { code: "full", message: "A sala do Wi-Fi está cheia." });
          break;
        }
        client.send(S2C.ROOM_JOINED, { ...room.publicInfo(), code: undefined });
        this.avisar();
        break;
      }
      case C2S.GET_ROOMS:
        client.send(S2C.ROOM_LIST, { rooms: [] });
        break;
      case C2S.INPUT:
        if (client.room) client.room.setInput(client, d);
        break;
      case C2S.LEAVE:
        if (client.room) client.room.removeClient(client, { explicito: true });
        this.avisar();
        break;
      case C2S.VOICE_TOKEN:
        client.send(S2C.VOICE_TOKEN, { error: "voice_disabled" });
        break;
      case C2S.PING: {
        const t = Number(d.t);
        client.send(S2C.PONG, { t: Number.isFinite(t) ? t : 0 });
        break;
      }
    }
  }

  caiu(client) {
    if (!this.clientes.has(client.id)) return;
    if (client.room) client.room.removeClient(client, { explicito: false });
    this.clientes.delete(client.id);
    this.avisar();
  }

  comecar() {
    if (this.room && !this.room.started && !this.room.destroyed) this.room.start();
    this.avisar();
  }

  // Alguém digitou o código: o anfitrião monta a oferta e manda pelo backend.
  async convidadoChegando(sinal, peer, nome) {
    if (this.desligado || !peer || this.pendentes.has(peer)) return;
    const pc = new RTCPeerConnection({ iceServers: ICE });
    const dc = pc.createDataChannel("jogo", { ordered: true });
    const p = { pc, dc, client: null, nome };
    this.pendentes.set(peer, p);
    const largar = () => {
      clearTimeout(prazo);
      this.pendentes.delete(peer);
      try { dc.close(); } catch (e) { /* já fechado */ }
      try { pc.close(); } catch (e) { /* já fechado */ }
      if (p.client) this.caiu(p.client);
    };
    const prazo = setTimeout(() => { if (!p.client) largar(); }, PRAZO_LIGAR_MS);
    dc.onopen = () => {
      clearTimeout(prazo);
      if (this.desligado) { largar(); return; }
      p.client = this.novoCliente({
        OPEN: ABERTO,
        get readyState() { return dc.readyState === "open" ? ABERTO : FECHADO; },
        enviar(t) { if (dc.readyState === "open") { try { dc.send(t); } catch (e) { /* caindo */ } } },
        cheio() { return dc.bufferedAmount > BACKLOG_MAX; },
        close() { largar(); }
      }, false);
      dc.onmessage = (ev) => this.mensagem(p.client, ev.data);
      this.avisar();
    };
    dc.onclose = largar;
    vigiarQueda(pc, largar);
    try {
      const juntou = esperarCandidatos(pc);
      await pc.setLocalDescription(await pc.createOffer());
      await juntou;
      sinal.enviar(C2S.LAN_SIGNAL, { to: peer, tipo: "offer", sdp: pc.localDescription.sdp });
    } catch (e) {
      console.warn("[wifi] a oferta falhou:", e);
      largar();
    }
  }

  async respostaDe(peer, d) {
    const p = this.pendentes.get(peer);
    if (!p || d.tipo !== "answer" || typeof d.sdp !== "string") return;
    try { await p.pc.setRemoteDescription({ type: "answer", sdp: d.sdp }); }
    catch (e) { console.warn("[wifi] resposta inválida:", e); }
  }

  jogadores() {
    if (!this.room) return [];
    return [...this.room.clients.values()].map((c) => ({ nome: c.name || "JOGADOR", local: !!c.local }));
  }

  avisar() { if (this.aoMudar) this.aoMudar(); }

  desligarTudo() {
    if (this.desligado) return;
    this.desligado = true;
    for (const p of [...this.pendentes.values()]) {
      try { p.dc.close(); } catch (e) { /* já fechado */ }
      try { p.pc.close(); } catch (e) { /* já fechado */ }
    }
    this.pendentes.clear();
    if (this.room) { try { this.room.destroy(); } catch (e) { /* já destruída */ } }
    this.room = null;
    this.clientes.clear();
  }
}

// O "WebSocket" do próprio anfitrião: as mensagens vão e voltam dentro da
// página, sem rede. Entrega numa microtarefa, como um socket faria (nunca no
// meio de quem enviou).
class CanalLocal {
  constructor(srv, aoFechar) {
    this.srv = srv;
    this.aoFechar = aoFechar;
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    this.client = null;
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = ABERTO;
      const canal = this;
      this.client = srv.novoCliente({
        OPEN: ABERTO,
        get readyState() { return canal.readyState; },
        enviar(t) {
          queueMicrotask(() => { if (canal.readyState === ABERTO && canal.onmessage) canal.onmessage({ data: t }); });
        },
        cheio() { return false; },
        close() { canal.close(); }
      }, true);
      if (this.onopen) this.onopen({});
    }, 0);
  }
  send(t) {
    if (this.readyState !== ABERTO) return;
    queueMicrotask(() => { if (this.client) this.srv.mensagem(this.client, t); });
  }
  close() {
    if (this.readyState === FECHADO) return;
    // O LEAVE que o jogo manda logo antes de fechar ainda está na fila de
    // microtarefas: deixa ele passar e só então desliga a sala.
    this.readyState = FECHADO;
    queueMicrotask(() => {
      if (this.client) this.srv.caiu(this.client);
      if (this.aoFechar) this.aoFechar();
      setTimeout(() => { if (this.onclose) this.onclose({}); }, 0);
    });
  }
}

/* Abre a sala no próprio aparelho. Devolve na hora: o jogo do anfitrião usa
   `canal` como se fosse o WebSocket do servidor, e a sala já funciona sem a
   internet (dá para jogar contra os bots). O código para os amigos chega em
   `estado.codigo` quando o backend responder. */
export function criarSalaWifi({ url, aoMudar }) {
  const estado = { codigo: "", aviso: "Pegando um código...", erro: "", jogadores: [], comecou: false };
  const mudou = () => {
    estado.jogadores = srv.jogadores();
    estado.comecou = !!(srv.room && srv.room.started);
    if (aoMudar) aoMudar(estado);
  };
  const srv = new MiniServidor(mudou);
  let sinal = null, parado = false, vivo = 0;

  const conectar = async () => {
    try {
      sinal = await abrirSinal(url, (t) => { estado.aviso = t; mudou(); }, () => parado);
    } catch (e) {
      if (!parado) { estado.erro = e.message; estado.aviso = ""; mudou(); }
      return;
    }
    if (parado) { sinal.fechar(); return; }
    sinal.on(S2C.LAN_CODE, (d) => { estado.codigo = String(d.code || ""); estado.aviso = ""; estado.erro = ""; mudou(); });
    sinal.on(S2C.LAN_PEER, (d) => { srv.convidadoChegando(sinal, Number(d.peer), sanitizarNome(d.name) || "JOGADOR"); });
    sinal.on(S2C.LAN_SIGNAL, (d) => { srv.respostaDe(Number(d.from), d); });
    sinal.on(S2C.ERROR, (d) => { estado.erro = d.message || "Erro no servidor."; mudou(); });
    sinal.on("__fechou", () => {
      clearInterval(vivo);
      if (parado) return;
      // Quem já entrou continua jogando (a ligação é direta). Só o código some
      // até a apresentação voltar — e volta com outro número.
      estado.codigo = ""; estado.aviso = "Reconectando para receber mais amigos..."; mudou();
      setTimeout(() => { if (!parado) conectar(); }, 3000);
    });
    sinal.enviar(C2S.LAN_HOST, {});
    // Mensagem de vez em quando: mantém o Render acordado e o código válido.
    clearInterval(vivo);
    vivo = setInterval(() => sinal.enviar(C2S.PING, { t: Date.now() }), 25000);
  };

  const parar = () => {
    if (parado) return;
    parado = true;
    clearInterval(vivo);
    if (sinal) { sinal.enviar(C2S.LAN_STOP, {}); sinal.fechar(); }
    srv.desligarTudo();
  };

  const canal = new CanalLocal(srv, parar);
  conectar();
  return { canal, estado, comecar: () => srv.comecar(), parar };
}

// O "WebSocket" do convidado: um canal de dados direto até o anfitrião.
class CanalRtc {
  constructor(pc) {
    this.pc = pc;
    this.dc = null;
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    this.aberto = new Promise((res, rej) => { this._abriu = res; this._falhou = rej; });
    this.aberto.catch(() => { /* quem esperar trata */ });
    pc.ondatachannel = (ev) => {
      const dc = ev.channel;
      this.dc = dc;
      dc.onopen = () => { this.readyState = ABERTO; this._abriu(); if (this.onopen) this.onopen({}); };
      dc.onmessage = (e) => { if (this.onmessage) this.onmessage({ data: e.data }); };
      dc.onclose = () => this._fechou();
    };
    vigiarQueda(pc, () => this._fechou());
  }
  send(t) {
    if (this.dc && this.dc.readyState === "open") { try { this.dc.send(t); } catch (e) { /* caindo */ } }
  }
  close() { this._fechou(); }
  _fechou() {
    if (this.readyState === FECHADO) return;
    this.readyState = FECHADO;
    this._falhou(new Error(ERRO_LIGAR));
    try { if (this.dc) this.dc.close(); } catch (e) { /* já fechado */ }
    try { this.pc.close(); } catch (e) { /* já fechado */ }
    setTimeout(() => { if (this.onclose) this.onclose({}); }, 0);
  }
}

/* Entra na sala de outro aparelho pelo código. Resolve com o canal JÁ ABERTO;
   rejeita com uma mensagem pronta para mostrar ao jogador. `cancelado()` deixa
   o lobby desistir no meio (o jogador fechou a janela). */
export async function entrarSalaWifi({ url, codigo, nome, aviso, cancelado = () => false }) {
  const sinal = await abrirSinal(url, aviso, cancelado);
  let pc = null;
  try {
    aviso(`Procurando a sala ${codigo}...`);
    const oferta = await new Promise((resolve, reject) => {
      const prazo = setTimeout(() => reject(new Error("O celular da sala não respondeu. A sala ainda está aberta nele?")), PRAZO_LIGAR_MS);
      sinal.on(S2C.LAN_SIGNAL, (d) => { if (d.tipo === "offer" && typeof d.sdp === "string") { clearTimeout(prazo); resolve(d); } });
      sinal.on(S2C.ERROR, (d) => { clearTimeout(prazo); reject(new Error(d.message || "Erro no servidor.")); });
      sinal.on("__fechou", () => { clearTimeout(prazo); reject(new Error("Caiu a conexão com o servidor.")); });
      sinal.enviar(C2S.LAN_JOIN, { code: codigo, name: nome });
    });
    if (cancelado()) throw new Error("cancelado");
    aviso("Sala encontrada. Ligando os dois aparelhos...");
    pc = new RTCPeerConnection({ iceServers: ICE });
    const canal = new CanalRtc(pc);
    await pc.setRemoteDescription({ type: "offer", sdp: oferta.sdp });
    const juntou = esperarCandidatos(pc);
    await pc.setLocalDescription(await pc.createAnswer());
    await juntou;
    sinal.enviar(C2S.LAN_SIGNAL, { to: oferta.from, tipo: "answer", sdp: pc.localDescription.sdp });
    let prazo = 0;
    await Promise.race([
      canal.aberto,
      new Promise((_, reject) => { prazo = setTimeout(() => reject(new Error(ERRO_LIGAR)), PRAZO_LIGAR_MS); })
    ]).finally(() => clearTimeout(prazo));
    if (cancelado()) { canal.close(); throw new Error("cancelado"); }
    return canal;
  } catch (e) {
    try { if (pc) pc.close(); } catch (e2) { /* já fechado */ }
    throw e;
  } finally {
    sinal.fechar();
  }
}
