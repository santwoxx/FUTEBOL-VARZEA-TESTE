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
   Google (quem cria a sala não tem por que receber a credencial de ninguém).

   No app Android a apresentação também não usa a internet: o próprio app abre
   a sala na rede local e o convidado a acha pelo código (RedeLocal.java, ponte
   window.CFRedeLocal). Assim dá para jogar no roteador do celular sem dados
   móveis.

   PC com app: com internet, a sala aberta no app TAMBÉM se apresenta no
   backend, e o código que o backend der vira o código da sala (o app aceita os
   dois). Quem está no PC entra pelo site (WebRTC), quem está no app entra pela
   rede local, todos com o mesmo número. E o app, ao entrar, procura pelos dois
   caminhos ao mesmo tempo: a sala pode estar num celular ou num PC.

   O nome .local: o Chrome esconde o endereço do aparelho atrás de um nome
   (mDNS), e muita rede não resolve esse nome (Windows em rede "Pública" não
   resolve nem o próprio). Aí ninguém se acha. O app sabe o endereço de verdade
   (RedeLocal.java) e o põe na oferta e na resposta: basta UM lado com endereço
   para os dois se ligarem. E, quando o outro lado esconde o dele, o app tenta o
   roteador da rede — que é o PC quando o app roda num emulador, ou quando o
   notebook é o roteador.

   Se mesmo assim a ligação direta não fecha (roteador que isola os aparelhos,
   PC com PC), as mensagens passam pelo servidor, que só repassa: a partida
   continua no aparelho de quem criou, com mais atraso para o convidado. */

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
// Na mesma rede a ligação direta abre em menos de 1 s (medido: ~90 ms). Passou
// disto sem abrir, ela não vai abrir: vai pelo servidor.
const PRAZO_DIRETO_MS = 6000;
const PRAZO_REPASSE_MS = 10000;     // o anfitrião responder o pedido de repasse
const PEDACO_REPASSE = 6000;        // caracteres por mensagem repassada (o servidor aceita até 32 KB)
const QUEDA_MS = 8000;              // "disconnected" por mais que isto = caiu
const BACKLOG_MAX = 8 * 1024;       // mesmo teto do servidor (server.js)
const TENTATIVAS_SINAL = 12;        // ~48 s: cobre o Render acordando
const ABERTO = 1, FECHADO = 3;

const ERRO_LIGAR = "Não deu para ligar os dois aparelhos. Confira se os dois estão no MESMO Wi-Fi " +
  "(e não no 4G) e tente de novo. Alguns roteadores de visita isolam os aparelhos.";

// A ponte do app Android (RedeLocal.java). No navegador não existe.
const NATIVO = (typeof window !== "undefined" && window.CFRedeLocal &&
  typeof window.CFRedeLocal.hostAbrir === "function") ? window.CFRedeLocal : null;

export function suportado() {
  return !!NATIVO || typeof RTCPeerConnection === "function";
}

// O PRIMEIRO RTCPeerConnection da página leva ~2 s (o navegador levanta a pilha
// de rede do WebRTC). O lobby chama isto ao abrir: quando o jogador tocar em
// criar ou entrar, essa conta já está paga.
let aquecido = false;
export function aquecer() {
  // No app também: a sala dele recebe quem vem do PC por WebRTC.
  if (aquecido || typeof RTCPeerConnection !== "function") return;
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
        repasse: false,   // o servidor sabe repassar a partida (LAN_RELAY)
        enviar(t, d) { if (ws.readyState === 1) ws.send(encode(t, d)); },
        on(t, fn) { ouvintes.set(t, fn); },
        fechar() { try { ws.close(); } catch (e) { /* já fechado */ } },
        cheio() { return ws.bufferedAmount > BACKLOG_MAX; },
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
          sinal.repasse = rec.includes("wifiRepasse");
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

// ───────────────────── endereços de verdade (só no app) ─────────────────────
//
// Medido no Chrome do PC (Windows, rede "Pública"): com o nome .local, nem duas
// conexões da MESMA página se acham; com o endereço de verdade no lugar, ligam
// em ~90 ms. E o socket do WebRTC fica preso em 0.0.0.0: um pacote que chega
// por outro endereço do aparelho (127.0.0.1, o roteador do celular) também
// cai nele. Por isso dá para acrescentar endereços com a MESMA porta.

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const soIpv4 = (a) => Array.isArray(a)
  ? [...new Set(a.filter((x) => typeof x === "string" && IPV4.test(x) && !/^(127|169\.254|0)\./.test(x)))]
  : [];

// Os endereços deste aparelho nas redes locais e os roteadores dessas redes.
function redesNativas() {
  if (!NATIVO) return { ips: [], roteadores: [] };
  if (typeof NATIVO.redes === "function") {
    try {
      const r = JSON.parse(NATIVO.redes() || "{}");
      return { ips: soIpv4(r.ips), roteadores: soIpv4(r.roteadores) };
    } catch (e) { /* cai na ponte antiga */ }
  }
  return { ips: soIpv4(ipsNativos()), roteadores: [] };
}

const CANDIDATO_HOST = /^a=candidate:(\S+) (\d+) udp (\d+) (\S+) (\d+) typ host(.*)$/i;

// Ao lado de cada caminho "host" UDP, cópias com outros endereços e a mesma
// porta. `quais(endereco)` diz quais endereços acrescentar àquele caminho.
export function comEnderecos(sdp, quais) {
  if (typeof sdp !== "string") return sdp;
  const linhas = sdp.split("\r\n");
  const ja = new Set();
  for (const l of linhas) { const m = CANDIDATO_HOST.exec(l); if (m) ja.add(m[4] + " " + m[5]); }
  const saida = [];
  for (const l of linhas) {
    saida.push(l);
    const m = CANDIDATO_HOST.exec(l);
    if (!m) continue;
    let k = 0;
    for (const ip of quais(m[4])) {
      if (ja.has(ip + " " + m[5])) continue;
      ja.add(ip + " " + m[5]);
      k++;
      saida.push(`a=candidate:${m[1]}${k} ${m[2]} udp ${Math.max(1, Number(m[3]) - k)} ${ip} ${m[5]} typ host${m[6]}`);
    }
  }
  return saida.join("\r\n");
}

// O que este aparelho manda (oferta ou resposta): com o endereço de verdade.
function anunciarEnderecos(sdp) {
  if (!NATIVO) return sdp;
  const { ips } = redesNativas();
  return ips.length ? comEnderecos(sdp, () => ips) : sdp;
}

// O que chega do outro lado: se ele escondeu o endereço, tenta o roteador desta
// rede (no emulador, 10.0.2.2 é o PC; no roteador do notebook, é o notebook).
function procurarNoRoteador(sdp) {
  if (!NATIVO) return sdp;
  const { roteadores } = redesNativas();
  return roteadores.length ? comEnderecos(sdp, (end) => /\.local$/i.test(end) ? roteadores : []) : sdp;
}

// ───────────────────── repasse pelo servidor (o direto falhou) ─────────────────────

// Mensagem grande (a escalação com as aparências passa de 32 KB num 4v4) vai
// em pedaços; o último leva f ausente.
function enviarRepasse(sinal, para, texto) {
  if (texto.length <= PEDACO_REPASSE) { sinal.enviar(C2S.LAN_RELAY, { to: para, x: texto }); return; }
  for (let i = 0; i < texto.length; i += PEDACO_REPASSE) {
    const fim = i + PEDACO_REPASSE >= texto.length;
    sinal.enviar(C2S.LAN_RELAY, fim ? { to: para, x: texto.slice(i) } : { to: para, x: texto.slice(i, i + PEDACO_REPASSE), f: 1 });
  }
}

// Junta os pedaços. Devolve o texto inteiro, ou null enquanto falta pedaço.
function juntarPedacos() {
  let parte = "";
  return (d) => {
    if (typeof d.x !== "string") return null;
    if (d.f) {
      parte += d.x;
      if (parte.length > 2 * 1024 * 1024) parte = "";   // nada legítimo chega perto
      return null;
    }
    const t = parte ? parte + d.x : d.x;
    parte = "";
    return t;
  };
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
    const p = { pc, dc, client: null, nome, repasse: false, prazo: 0, largar: null, fecharDireto: null, juntar: null };
    this.pendentes.set(peer, p);
    p.fecharDireto = () => {
      dc.onopen = dc.onclose = dc.onmessage = null;
      try { dc.close(); } catch (e) { /* já fechado */ }
      try { pc.close(); } catch (e) { /* já fechado */ }
    };
    p.largar = () => {
      clearTimeout(p.prazo);
      if (this.pendentes.get(peer) !== p) return;
      this.pendentes.delete(peer);
      p.fecharDireto();
      if (p.client) this.caiu(p.client);
    };
    const largar = p.largar;
    // Depois que o convidado passou para o repasse, o fim do direto não derruba ninguém.
    const largarDireto = () => { if (!p.repasse) largar(); };
    p.prazo = setTimeout(() => { if (!p.client) largar(); }, PRAZO_LIGAR_MS);
    dc.onopen = () => {
      if (p.repasse) return;
      clearTimeout(p.prazo);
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
    dc.onclose = largarDireto;
    vigiarQueda(pc, largarDireto);
    try {
      const juntou = esperarCandidatos(pc);
      await pc.setLocalDescription(await pc.createOffer());
      await juntou;
      if (p.repasse || this.pendentes.get(peer) !== p) return;
      sinal.enviar(C2S.LAN_SIGNAL, { to: peer, tipo: "offer", sdp: anunciarEnderecos(pc.localDescription.sdp) });
    } catch (e) {
      console.warn("[wifi] a oferta falhou:", e);
      largarDireto();
    }
  }

  async respostaDe(peer, d) {
    const p = this.pendentes.get(peer);
    if (!p || p.repasse || d.tipo !== "answer" || typeof d.sdp !== "string") return;
    try { await p.pc.setRemoteDescription({ type: "answer", sdp: procurarNoRoteador(d.sdp) }); }
    catch (e) { console.warn("[wifi] resposta inválida:", e); }
  }

  // Mensagem repassada pelo servidor. "abrir": o convidado não conseguiu a
  // ligação direta e pede para seguir por ali.
  peloServidor(sinal, peer, d) {
    const p = this.pendentes.get(peer);
    if (d.c === "abrir") {
      if (!p || this.desligado) { sinal.enviar(C2S.LAN_RELAY, { to: peer, c: "fechar" }); return; }
      if (p.repasse) return;
      p.repasse = true;
      clearTimeout(p.prazo);
      p.fecharDireto();
      // O direto chegou a abrir deste lado, mas o convidado desistiu dele.
      if (p.client) { this.caiu(p.client); p.client = null; }
      p.juntar = juntarPedacos();
      sinal.enviar(C2S.LAN_RELAY, { to: peer, c: "ok" });
      let aberto = true;
      p.client = this.novoCliente({
        OPEN: ABERTO,
        get readyState() { return aberto && sinal.aberto ? ABERTO : FECHADO; },
        enviar(t) { if (aberto) enviarRepasse(sinal, peer, t); },
        cheio() { return sinal.cheio(); },
        close() {
          if (aberto) { aberto = false; sinal.enviar(C2S.LAN_RELAY, { to: peer, c: "fechar" }); }
          p.largar();
        }
      }, false);
      p.client.viaServidor = true;
      this.avisar();
      return;
    }
    if (!p || !p.repasse || !p.client) return;
    if (d.c === "fechar") { p.largar(); return; }
    const t = p.juntar(d);
    if (t !== null) this.mensagem(p.client, t);
  }

  // Caiu a apresentação no servidor: quem estava no repasse caiu junto.
  servidorCaiu() {
    for (const p of [...this.pendentes.values()]) if (p.repasse) p.largar();
  }

  jogadores() {
    if (!this.room) return [];
    return [...this.room.clients.values()].map((c) => ({ nome: c.name || "JOGADOR", local: !!c.local, viaServidor: !!c.viaServidor }));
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

/* O anfitrião se apresenta no backend: pede o código e recebe, por WebRTC, os
   convidados que digitam esse código no site. Se a apresentação cair, volta
   sozinha (com outro número). `ao` recebe codigo(c), aviso(t), erro(t) e
   caiu(). Devolve a função que encerra a apresentação. */
function apresentarNoBackend(url, srv, ao) {
  let sinal = null, parado = false, vivo = 0;
  const conectar = async () => {
    try {
      sinal = await abrirSinal(url, (t) => ao.aviso(t), () => parado);
    } catch (e) {
      if (!parado) ao.erro(e.message);
      return;
    }
    if (parado) { sinal.fechar(); return; }
    sinal.on(S2C.LAN_CODE, (d) => ao.codigo(String(d.code || "")));
    sinal.on(S2C.LAN_PEER, (d) => { srv.convidadoChegando(sinal, Number(d.peer), sanitizarNome(d.name) || "JOGADOR"); });
    sinal.on(S2C.LAN_SIGNAL, (d) => { srv.respostaDe(Number(d.from), d); });
    sinal.on(S2C.LAN_RELAY, (d) => { srv.peloServidor(sinal, Number(d.from), d); });
    sinal.on(S2C.ERROR, (d) => ao.erro(d.message || "Erro no servidor."));
    sinal.on("__fechou", () => {
      clearInterval(vivo);
      srv.servidorCaiu();
      if (parado) return;
      // Quem ligou direto continua jogando. Só o código some até a
      // apresentação voltar — e volta com outro número.
      ao.caiu();
      setTimeout(() => { if (!parado) conectar(); }, 3000);
    });
    sinal.enviar(C2S.LAN_HOST, {});
    // Mensagem de vez em quando: mantém o Render acordado e o código válido.
    clearInterval(vivo);
    vivo = setInterval(() => sinal.enviar(C2S.PING, { t: Date.now() }), 25000);
  };
  conectar();
  return () => {
    if (parado) return;
    parado = true;
    clearInterval(vivo);
    if (sinal) { sinal.enviar(C2S.LAN_STOP, {}); sinal.fechar(); }
  };
}

/* Abre a sala no próprio aparelho. Devolve na hora: o jogo do anfitrião usa
   `canal` como se fosse o WebSocket do servidor, e a sala já funciona sem a
   internet (dá para jogar contra os bots). O código para os amigos chega em
   `estado.codigo` quando o backend responder. */
export function criarSalaWifi({ url, aoMudar }) {
  if (NATIVO) return criarSalaNativa({ url, aoMudar });
  const estado = { codigo: "", aviso: "Pegando um código...", erro: "", jogadores: [], comecou: false };
  const mudou = () => {
    estado.jogadores = srv.jogadores();
    estado.comecou = !!(srv.room && srv.room.started);
    if (aoMudar) aoMudar(estado);
  };
  const srv = new MiniServidor(mudou);
  let parado = false;
  const pararApresentacao = apresentarNoBackend(url, srv, {
    codigo: (c) => { estado.codigo = c; estado.aviso = ""; estado.erro = ""; mudou(); },
    aviso: (t) => { estado.aviso = t; mudou(); },
    erro: (t) => { estado.erro = t; estado.aviso = ""; mudou(); },
    caiu: () => { estado.codigo = ""; estado.aviso = "Reconectando para receber mais amigos..."; mudou(); }
  });

  const parar = () => {
    if (parado) return;
    parado = true;
    pararApresentacao();
    srv.desligarTudo();
  };

  const canal = new CanalLocal(srv, parar);
  return { canal, estado, comecar: () => srv.comecar(), parar };
}

// Base dos "WebSockets" que chegam ABERTOS ao jogo (o anfitrião já manda o
// WELCOME): o que chegar antes de o jogo ligar o onmessage fica guardado e é
// entregue na ordem.
class CanalComFila {
  constructor() {
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.onopen = this.onclose = this.onerror = null;
    this._onmessage = null;
    this._guardadas = [];
    this._entregando = false;
  }
  get onmessage() { return this._onmessage; }
  set onmessage(fn) { this._onmessage = fn; this._agendar(); }
  _receber(x) {
    if (this._onmessage && !this._guardadas.length) this._onmessage({ data: x });
    else { this._guardadas.push(x); this._agendar(); }
  }
  _agendar() {
    if (this._entregando || !this._onmessage || !this._guardadas.length) return;
    this._entregando = true;
    setTimeout(() => {
      this._entregando = false;
      while (this._guardadas.length && this._onmessage && this.readyState === ABERTO) {
        this._onmessage({ data: this._guardadas.shift() });
      }
    }, 0);
  }
  _fechou() {
    if (this.readyState === FECHADO) return;
    this.readyState = FECHADO;
    this._aoFechar();
    setTimeout(() => { if (this.onclose) this.onclose({}); }, 0);
  }
  _aoFechar() { /* cada canal solta o que é dele */ }
}

// O "WebSocket" do convidado quando a ligação direta não fecha: as mensagens
// vão pelo servidor (LAN_RELAY), que só repassa ao anfitrião e de volta. O
// sinal do backend fica aberto: é ele a ligação.
class CanalPeloServidor extends CanalComFila {
  constructor(sinal, para) {
    super();
    this.sinal = sinal;
    this.para = para;
    this.viaServidor = true;
    this.aberto = new Promise((res, rej) => { this._abriu = res; this._falhou = rej; });
    this.aberto.catch(() => { /* quem esperar trata */ });
    const juntar = juntarPedacos();
    sinal.on(S2C.LAN_RELAY, (d) => {
      if (Number(d.from) !== para || this.readyState === FECHADO) return;
      if (d.c === "ok") {
        if (this.readyState === 0) { this.readyState = ABERTO; this._abriu(); }
        return;
      }
      if (d.c === "fechar") { this._fechou(); return; }
      const t = juntar(d);
      if (t !== null && this.readyState === ABERTO) this._receber(t);
    });
    sinal.on("__fechou", () => this._fechou());
    // O jogo só manda o ping dele durante a partida: no lobby, isto mantém o
    // Render acordado e a ligação viva.
    this._vivo = setInterval(() => sinal.enviar(C2S.PING, { t: Date.now() }), 25000);
    sinal.enviar(C2S.LAN_RELAY, { to: para, c: "abrir" });
  }
  send(t) {
    if (this.readyState === ABERTO && typeof t === "string") enviarRepasse(this.sinal, this.para, t);
  }
  close() {
    if (this.readyState === FECHADO) return;
    this.sinal.enviar(C2S.LAN_RELAY, { to: this.para, c: "fechar" });
    this._fechou();
  }
  _aoFechar() {
    clearInterval(this._vivo);
    this._falhou(new Error(ERRO_LIGAR));
    this.sinal.fechar();
  }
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
  if (NATIVO) return entrarSalaDupla({ url, codigo, nome, aviso, cancelado });
  return entrarPeloBackend({ url, codigo, nome, aviso, cancelado });
}

const ERRO_SALA_MUDA = "O aparelho da sala não respondeu. A sala ainda está aberta nele?";

async function entrarPeloBackend({ url, codigo, nome, aviso, cancelado }) {
  const sinal = await abrirSinal(url, aviso, cancelado);
  let pc = null, vigia = 0, sinalFica = false;
  // Desistiu (ou, no app, o outro caminho ganhou): para de esperar na hora.
  const desistencia = new Promise((_, reject) => {
    vigia = setInterval(() => { if (cancelado()) reject(new Error("cancelado")); }, 250);
  });
  desistencia.catch(() => { /* quem esperar trata */ });
  try {
    aviso(`Procurando a sala ${codigo}...`);
    const oferta = await Promise.race([desistencia, new Promise((resolve, reject) => {
      const prazo = setTimeout(() => reject(new Error(ERRO_SALA_MUDA)), PRAZO_LIGAR_MS);
      sinal.on(S2C.LAN_SIGNAL, (d) => { if (d.tipo === "offer" && typeof d.sdp === "string") { clearTimeout(prazo); resolve(d); } });
      sinal.on(S2C.ERROR, (d) => { clearTimeout(prazo); reject(new Error(d.message || "Erro no servidor.")); });
      sinal.on("__fechou", () => { clearTimeout(prazo); reject(new Error("Caiu a conexão com o servidor.")); });
      sinal.enviar(C2S.LAN_JOIN, { code: codigo, name: nome });
    })]);
    if (cancelado()) throw new Error("cancelado");
    aviso("Sala encontrada. Ligando os dois aparelhos...");
    pc = new RTCPeerConnection({ iceServers: ICE });
    const canal = new CanalRtc(pc);
    await pc.setRemoteDescription({ type: "offer", sdp: procurarNoRoteador(oferta.sdp) });
    const juntou = esperarCandidatos(pc);
    await pc.setLocalDescription(await pc.createAnswer());
    await juntou;
    sinal.enviar(C2S.LAN_SIGNAL, { to: oferta.from, tipo: "answer", sdp: anunciarEnderecos(pc.localDescription.sdp) });
    // Servidor que sabe repassar: o direto tem uns segundos; sem repasse, todo o prazo.
    let prazo = 0;
    const direto = await Promise.race([
      canal.aberto.then(() => true, () => false),
      desistencia,
      new Promise((ok) => { prazo = setTimeout(() => ok(false), sinal.repasse ? PRAZO_DIRETO_MS : PRAZO_LIGAR_MS); })
    ]).finally(() => clearTimeout(prazo));
    if (cancelado()) { canal.close(); throw new Error("cancelado"); }
    if (direto) return canal;
    canal.close();
    pc = null;
    if (!sinal.repasse || !sinal.aberto) throw new Error(ERRO_LIGAR);

    // A rede não deixou os dois se ligarem direto: a partida vai pelo servidor.
    aviso("A rede não deixou ligar direto. Ligando pela internet...");
    const r = new CanalPeloServidor(sinal, Number(oferta.from));
    let prazoR = 0;
    try {
      await Promise.race([
        r.aberto,
        desistencia,
        new Promise((_, reject) => { prazoR = setTimeout(() => reject(new Error(ERRO_LIGAR)), PRAZO_REPASSE_MS); })
      ]).finally(() => clearTimeout(prazoR));
    } catch (e) {
      r.close();
      throw e;
    }
    if (cancelado()) { r.close(); throw new Error("cancelado"); }
    sinalFica = true;   // agora o sinal É a ligação
    return r;
  } catch (e) {
    try { if (pc) pc.close(); } catch (e2) { /* já fechado */ }
    throw e;
  } finally {
    clearInterval(vigia);
    if (!sinalFica) sinal.fechar();
  }
}

/* No app, a sala pode estar noutro celular com o app (achada pela rede local,
   sem internet) ou no site, num PC (achada pelo backend, por WebRTC). Procura
   pelos dois caminhos ao mesmo tempo: o primeiro que ligar vale e o outro
   desiste. Sem internet, o caminho do backend só falha calado. */
function entrarSalaDupla({ url, codigo, nome, aviso, cancelado }) {
  if (!url || typeof RTCPeerConnection !== "function") return entrarSalaNativa({ codigo, aviso, cancelado });
  return new Promise((resolve, reject) => {
    let acabou = false, falhas = 0, erroRede = null, erroWeb = null;
    const desistiu = () => acabou || cancelado();
    const acabar = (erro, canal) => {
      if (acabou) { if (canal) { try { canal.close(); } catch (e) { /* já fechado */ } } return; }
      acabou = true;
      if (erro) reject(erro); else resolve(canal);
    };
    const falhou = (qual, e) => {
      if (qual === "rede") erroRede = e; else erroWeb = e;
      if (++falhas < 2) return;
      if (cancelado()) { acabar(new Error("cancelado")); return; }
      acabar(new Error(erroDasDuas(codigo, erroRede, erroWeb)));
    };
    entrarSalaNativa({ codigo, aviso, cancelado: desistiu })
      .then((c) => acabar(null, c), (e) => falhou("rede", e));
    // A rede local não achou e o backend nem respondeu ainda: é falta de
    // internet (sala de PC deixa o servidor acordado, e ele responde em ~1 s).
    // Não espera as ~48 s de tentativas dele para dar a resposta.
    let noServidor = false;
    const desistiuWeb = () => desistiu() || (erroRede !== null && !noServidor);
    // Do backend só interessa o "achei": "acordando o servidor" e afins não
    // dizem nada a quem pode estar sem internet de propósito.
    const avisoWeb = (t) => {
      if (/^Procurando a sala/.test(t)) noServidor = true;
      else if (/^(Sala encontrada|A rede não deixou)/.test(t)) aviso(t);
    };
    entrarPeloBackend({ url, codigo, nome, cancelado: desistiuWeb, aviso: avisoWeb })
      .then((c) => acabar(null, c), (e) => falhou("web", e));
  });
}

// Os dois caminhos falharam: diz o que mais ajuda.
function erroDasDuas(codigo, erroRede, erroWeb) {
  const w = erroWeb && erroWeb.message || "";
  // O backend achou a sala (é de um PC ou de um celular com internet), mas a
  // ligação direta não fechou: esse é o problema, não o código.
  if (w === ERRO_LIGAR || w === ERRO_SALA_MUDA) return w;
  const r = erroRede && erroRede.message || "";
  if (r === "Código inválido.") return r;
  return erroSemSala(codigo);
}

// ═══════════════════ MESMO WI-FI sem internet (app Android) ═══════════════════
//
// O app abre a sala na rede local e acha a sala dos outros pelo código, sem o
// backend (RedeLocal.java). As mensagens são as mesmas do WebRTC: o
// MiniServidor e o jogo não sabem a diferença.

const AVISO_REDE = "Sem internet também vale: os amigos entram pelo mesmo Wi-Fi ou pelo roteador deste celular (com o app). PC só entra com internet.";
const AVISO_REDE_PC = "Vale para quem está no app e para quem está no site, no PC: todos no mesmo Wi-Fi.";
const AVISO_REDE_PC_ESPERA = "Quem tem o app já pode entrar. Para o PC entrar, esperando o servidor...";
const AVISO_SEM_REDE = "Este celular não está em nenhuma rede: ligue o Wi-Fi ou o roteador do celular para os amigos entrarem.";
const erroSemSala = (codigo) => `Não achei a sala ${codigo}. Ela precisa estar aberta e os aparelhos no mesmo ` +
  "Wi-Fi (ou no roteador do celular de quem criou). Se a sala é de um PC, este celular também precisa de internet.";

const ouvintesNativos = new Map();   // id da ligação -> { msg(texto), caiu() }
const esperaNativa = { chegou: null, abriu: null, falhou: null };

if (NATIVO) {
  // O app entrega os eventos em lote (RedeLocal.avisar).
  window.__cfRede = (lote) => {
    if (!Array.isArray(lote)) return;
    for (const ev of lote) {
      if (!ev || typeof ev !== "object") continue;
      const id = Number(ev.id);
      if (ev.t === "msg") {
        const o = ouvintesNativos.get(id);
        if (o) o.msg(String(ev.x));
      } else if (ev.t === "caiu") {
        const o = ouvintesNativos.get(id);
        ouvintesNativos.delete(id);
        if (o) o.caiu();
      } else if (ev.t === "conexao") {
        if (esperaNativa.chegou) esperaNativa.chegou(id);
        else NATIVO.fechar(id);
      } else if (ev.t === "abriu") {
        if (esperaNativa.abriu) esperaNativa.abriu(id);
        else NATIVO.fechar(id);
      } else if (ev.t === "falhou") {
        if (esperaNativa.falhou) esperaNativa.falhou(ev.motivo);
      }
    }
  };
  // A página recarregou: o que ficou aberto do lado nativo não tem mais dono.
  try { NATIVO.pararTudo(); } catch (e) { /* ponte indisponível */ }
}

function ipsNativos() {
  try {
    const a = JSON.parse(NATIVO.ips() || "[]");
    return Array.isArray(a) ? a : [];
  } catch (e) { return []; }
}

function criarSalaNativa({ url, aoMudar }) {
  const estado = { codigo: "", aviso: "", erro: "", jogadores: [], comecou: false };
  const mudou = () => {
    estado.jogadores = srv.jogadores();
    estado.comecou = !!(srv.room && srv.room.started);
    if (aoMudar) aoMudar(estado);
  };
  const srv = new MiniServidor(mudou);
  let parado = false;
  // Situação do PC: "" = esta sala não recebe PC (app antigo, sem WebRTC);
  // "esperando" = falta o backend; "ok" = o código do backend vale; "sem" =
  // backend fora de alcance (sem internet): só quem tem o app entra.
  let pc = "";

  // Um convidado passou pelo código: vira um cliente da sala, igual ao do WebRTC.
  const chegou = (id) => {
    if (parado || srv.desligado) { NATIVO.fechar(id); return; }
    let aberta = true;
    const client = srv.novoCliente({
      OPEN: ABERTO,
      get readyState() { return aberta ? ABERTO : FECHADO; },
      enviar(t) { if (aberta) NATIVO.enviar(id, t); },
      cheio() { return NATIVO.cheio(id); },
      close() { if (aberta) { aberta = false; NATIVO.fechar(id); } }
    }, false);
    ouvintesNativos.set(id, {
      msg: (x) => srv.mensagem(client, x),
      caiu: () => { aberta = false; srv.caiu(client); }
    });
    srv.avisar();
  };
  esperaNativa.chegou = chegou;

  // 4 números, sem zero na frente.
  const codigo = String(1000 + Math.floor(Math.random() * 9000));
  let r = null;
  try { r = JSON.parse(NATIVO.hostAbrir(codigo) || "null"); } catch (e) { r = null; }
  if (r && r.ok) estado.codigo = codigo;
  else estado.erro = (r && r.erro) || "Não deu para abrir a sala na rede deste celular.";

  // Sem rede nenhuma a sala abre (dá para jogar contra os bots), mas ninguém
  // entra: avisa, e o aviso troca sozinho quando o Wi-Fi ou o roteador ligar.
  const avisoDaRede = () => {
    if (!ipsNativos().length) return AVISO_SEM_REDE;
    if (pc === "ok") return AVISO_REDE_PC;
    if (pc === "esperando") return AVISO_REDE_PC_ESPERA;
    return AVISO_REDE;
  };
  const reavisar = () => {
    const a = avisoDaRede();
    if (a !== estado.aviso) { estado.aviso = a; mudou(); }
  };

  // PC no mesmo Wi-Fi: com internet, a sala também se apresenta no backend, e
  // o código que ele der passa a ser O código da sala (o app aceita os dois:
  // quem já digitou o primeiro ainda entra). Sem internet a tentativa falha
  // calada e fica o código próprio, que só o app enxerga.
  let pararApresentacao = () => {};
  if (r && r.ok && url && typeof RTCPeerConnection === "function" && typeof NATIVO.hostCodigoExtra === "function") {
    pc = "esperando";
    pararApresentacao = apresentarNoBackend(url, srv, {
      codigo: (c) => {
        if (parado || !/^\d{4}$/.test(c)) return;
        let ok = false;
        try { ok = NATIVO.hostCodigoExtra(c) === true; } catch (e) { ok = false; }
        if (!ok) return;
        pc = "ok"; estado.codigo = c; estado.aviso = avisoDaRede(); mudou();
      },
      aviso: () => {},
      erro: () => { if (pc !== "ok") { pc = "sem"; reavisar(); } },
      // Caiu a apresentação: volta ao código próprio (vale para o app) até o
      // backend dar outro número
      caiu: () => { pc = "esperando"; estado.codigo = codigo; estado.aviso = avisoDaRede(); mudou(); }
    });
  }
  estado.aviso = avisoDaRede();
  const vigia = setInterval(reavisar, 3000);

  const parar = () => {
    if (parado) return;
    parado = true;
    clearInterval(vigia);
    pararApresentacao();
    if (esperaNativa.chegou === chegou) esperaNativa.chegou = null;
    try { NATIVO.hostParar(); } catch (e) { /* já fechada */ }
    srv.desligarTudo();
  };

  const canal = new CanalLocal(srv, parar);
  return { canal, estado, comecar: () => srv.comecar(), parar };
}

function entrarSalaNativa({ codigo, aviso, cancelado }) {
  return new Promise((resolve, reject) => {
    let acabou = false, vigia = 0;
    const fim = (erro, canal) => {
      if (acabou) return;
      acabou = true;
      clearInterval(vigia);
      if (esperaNativa.abriu === abriu) esperaNativa.abriu = null;
      if (esperaNativa.falhou === falhou) esperaNativa.falhou = null;
      if (erro) reject(erro); else resolve(canal);
    };
    const abriu = (id) => {
      if (acabou || cancelado()) { NATIVO.fechar(id); fim(new Error("cancelado")); return; }
      fim(null, new CanalNativo(id));
    };
    const falhou = (motivo) => fim(new Error(motivo === "codigo" ? "Código inválido." : erroSemSala(codigo)));
    esperaNativa.abriu = abriu;
    esperaNativa.falhou = falhou;
    vigia = setInterval(() => {
      if (!cancelado()) return;
      try { NATIVO.cancelarEntrada(); } catch (e) { /* já parou */ }
      fim(new Error("cancelado"));
    }, 250);
    aviso(`Procurando a sala ${codigo} nesta rede...`);
    try { NATIVO.entrar(codigo); } catch (e) { fim(new Error(erroSemSala(codigo))); }
  });
}

// O "WebSocket" do convidado no app: a ligação com o celular da sala. Chega
// aberta, e o anfitrião já manda o WELCOME (ver CanalComFila).
class CanalNativo extends CanalComFila {
  constructor(id) {
    super();
    this.id = id;
    this.readyState = ABERTO;
    ouvintesNativos.set(id, { msg: (x) => this._receber(x), caiu: () => this._fechou() });
  }
  send(t) {
    if (this.readyState === ABERTO) NATIVO.enviar(this.id, t);
  }
  close() {
    if (this.readyState === FECHADO) return;
    try { NATIVO.fechar(this.id); } catch (e) { /* já fechada */ }
    this._fechou();
  }
  _aoFechar() { ouvintesNativos.delete(this.id); }
}
