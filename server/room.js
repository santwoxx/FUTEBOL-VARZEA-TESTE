// Uma sala = uma partida. Roda a simulacao autoritativa em tick fixo e envia
// snapshots para os clientes conectados.

import { CFG, MODES, STATE } from "./shared/constants.js";
import { createWorld, step, serialize, getEnt, resetPositions, estadoProprio } from "./shared/sim.js";
import { S2C } from "./shared/protocol.js";

let nextRoomId = 1;

// Pedaco fixo do envelope do snapshot, montado uma vez so.
const SNAP_HEAD = `{"t":"${S2C.SNAPSHOT}","d":`;

// ─────────────────────────────── fila de inputs ───────────────────────────────
//
// Antes cada pacote SOBRESCREVIA o anterior e o tick usava so o mais novo; o
// `ack` devolvido era o ultimo input RECEBIDO. Com jitter de rede, dois pacotes
// caiam entre dois ticks: o primeiro nunca era simulado, mas era confirmado
// mesmo assim. O cliente, que refaz por conta propria os inputs ainda nao
// confirmados, ficava um passo a frente do servidor, era puxado para tras, no
// snapshot seguinte para a frente... a tremida do proprio boneco.
//
// Agora cada cliente tem uma fila: cada tick consome UM input, e o ack e o
// ultimo input de fato APLICADO. O estado que vai no snapshot e exatamente
// "tudo ate o ack" — a reconciliacao do cliente vira uma conta exata.
//
//   · fila vazia no tick (pacote atrasado): repete o ultimo input. Por alguns
//     ticks ele vale inteiro (quem segura a corrida continua correndo, sem
//     soquinho); depois o direcional solta e o boneco para; depois de 3s sem
//     nada, um bot assume ate o jogador voltar (aba em segundo plano, queda).
//   · fila crescendo (rajada depois de um engasgo): funde dois inputs num tick
//     para voltar ao presente, sem nunca perder um toque.
const FILA = {
  max: 10,      // teto absoluto (~330ms): passou disso, o mais velho sai
  // Com isto ou mais ainda esperando, consome dois no mesmo tick. Era 3, mas o
  // cliente novo acerta o proprio ritmo para manter a fila curta (campo "q"
  // do snapshot): fundir cedo so gerava um tranco a cada oscilacao normal da
  // rede. Fica para a rajada de verdade, depois de um engasgo.
  dreno: 6,
  // Cliente antigo (app instalado, aba que nao recarregou) nao acerta o ritmo:
  // sem fundir cedo, a fila dele ficava parada em 4-5 depois de um engasgo,
  // ~150ms de atraso a mais em todo comando. Quem acerta avisa no HELLO.
  drenoSemRitmo: 3,
  segurar: 6,   // ticks repetindo o ultimo input inteiro (~200ms)
  afk: 90       // ticks sem input (3s): bot joga no lugar ate o jogador voltar
};

// Botoes de toque (borda). Ao fundir dois inputs, o toque de qualquer um dos
// dois vale — senao um clique podia sumir justamente no momento de lag.
const TOQUES = ["dribble", "tackle", "steal", "jump", "callPass", "dance", "kick", "cruza"];

// Ultimo humano caiu no meio da partida (queda de rede, wifi -> 4G): a sala
// segura o jogo esse tempo esperando a volta. Saida pelo botao nao espera.
const ESPERA_RECONEXAO_MS = 20000;
// Depois do apito final, quem ficou na sala ganha revanche automatica.
const REVANCHE_MS = 8000;
// Sala que nao enche comeca com bots.
const ENCHER_MS = 12000;

function num(v, a, b) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < a ? a : n > b ? b : n;
}

// O cliente so manda direcao e botoes; velocidade, posse e tudo o mais e do
// servidor. Qualquer campo torto vira 0/false — um NaN aqui contaminaria a
// posicao do boneco e iria parar no snapshot de todo mundo.
function sanitizar(raw, seq) {
  let dx = num(raw.dx, -1, 1), dz = num(raw.dz, -1, 1);
  const dl = Math.hypot(dx, dz);
  if (dl > 1) { dx /= dl; dz /= dl; }
  return {
    seq, dx, dz,
    sprint: !!raw.sprint,
    shoot: !!raw.shoot,
    pass: !!raw.pass,
    tackle: !!raw.tackle,
    steal: !!raw.steal,
    dribble: !!raw.dribble,
    jump: !!raw.jump,
    dance: !!raw.dance,
    callPass: !!raw.callPass,
    kick: !!raw.kick,
    kickP: num(raw.kickP, 0, 1),
    cruza: !!raw.cruza,
    aimx: num(raw.aimx, -60, 60),
    aimy: num(raw.aimy, 0, 12),
    aimz: num(raw.aimz, -60, 60)
  };
}

function juntarToques(de, para) {
  if (!de || !para) return;
  // O chute de gesto leva a forca junto: sem isto o toque sobrevivia a fusao
  // mas saia com a forca do comando seguinte (zero = o chute mais fraco).
  if (de.kick && !para.kick) para.kickP = de.kickP;
  // ...e a mira junto: no chute de gesto e no cruzamento ela E o alvo (o canto,
  // o ponto onde o companheiro vai cabecear). Com a mira do comando seguinte,
  // que e so a da camera, o toque saia para outro lugar.
  if ((de.kick && !para.kick) || (de.cruza && !para.cruza)) {
    para.aimx = de.aimx; para.aimy = de.aimy; para.aimz = de.aimz;
  }
  for (let i = 0; i < TOQUES.length; i++) {
    const k = TOQUES[i];
    if (de[k]) para[k] = true;
  }
}

// So funde quando os botoes SEGURADOS nao mudam entre os dois: fundir um "solta
// o chute" com um "aperta de novo" apagaria o chute inteiro.
function podeFundir(a, b) {
  return !!b && a.shoot === b.shoot && a.pass === b.pass;
}

export class Room {
  constructor(mode, opts = {}) {
    this.id = nextRoomId++;
    this.mode = mode;                 // "1v1" | "2v2" | "3v3" | "4v4"
    this.teamSize = MODES[mode];
    this.private = !!opts.private;    // sala privada: exige codigo para entrar
    this.code = opts.code || "";      // codigo de 4 digitos (salas privadas)
    this.onEmpty = opts.onEmpty;
    // Sala do Wi-Fi (frontend/lan): quem decide a hora de comecar e o
    // anfitriao, no botao COMECAR. Sem isto a sala saia com bots em 12 s,
    // antes de o amigo terminar de digitar o codigo.
    this.esperarAnfitriao = !!opts.esperarAnfitriao;
    this.world = createWorld(this.teamSize, { aiKeeper: true });
    this.clients = new Map();         // client.id -> client
    this.inputs = new Map();          // entId -> input aplicado neste tick
    this.timer = null;
    this.fillTimer = null;
    this.fillDeadline = 0;
    this.restartTimer = null;
    this.restartDeadline = 0;
    this.graceTimer = null;
    this.started = false;
    this.destroyed = false;
    this.matchId = 0;                 // muda a cada apito inicial (revanche = partida nova)
    this.accum = 0;
    this.lastTime = 0;
    this.snapCounter = 0;
    this.snapPendente = false;
    this.capacity = this.teamSize * 2;
  }

  get playerCount() {
    return this.clients.size;
  }

  get isFull() {
    return this.clients.size >= this.capacity;
  }

  // Info publica exibida na lista de salas (nao expoe o codigo de privadas)
  publicInfo() {
    return {
      id: this.id,
      mode: this.mode,
      private: this.private,
      players: this.playerCount,
      capacity: this.capacity,
      started: this.started,
      timeLeft: this.started ? Math.ceil(this.world.timeLeft) : 0
    };
  }

  // Segundos ate a partida comecar sozinha (sala esperando encher ou revanche).
  comecaEm() {
    const prazos = [this.fillDeadline, this.restartDeadline].filter(Boolean);
    if (!prazos.length) return 0;
    return Math.max(0, Math.ceil((Math.min(...prazos) - Date.now()) / 1000));
  }

  // Distribui o novo jogador no time com menos gente
  pickSlot(client) {
    // Se o jogador ja tinha um boneco (reconectou), devolve ele
    if (client.identidade) {
      for (const e of this.world.ents) {
        if (e.identidade === client.identidade && e.isBot) return e;
      }
    }
    const count = [0, 0];
    for (const c of this.clients.values()) count[c.team]++;
    const team = count[0] <= count[1] ? 0 : 1;

    // Quem escolheu ser goleiro pega a meta do time, se ela ainda estiver livre.
    // Se ja tiver dono, cai para a linha em vez de recusar a entrada — ficar de
    // fora da partida seria pior do que jogar na linha.
    if (client.role === "keeper") {
      for (const e of this.world.ents) {
        if (e.team === team && e.role === "keeper" && e.isBot) return e;
      }
      for (const e of this.world.ents) {
        if (e.role === "keeper" && e.isBot) return e;
      }
    }

    // Uma entidade de linha desse time que ainda seja bot (de preferencia sem
    // dono: assim quem caiu ainda acha o proprio boneco ao voltar)
    for (const e of this.world.ents) {
      if (e.team === team && e.role === "field" && e.isBot && !e.identidade) return e;
    }
    // Fallback 1: qualquer entidade de linha do time (mesmo que fosse de outro jogador que caiu)
    for (const e of this.world.ents) {
      if (e.team === team && e.role === "field" && e.isBot) return e;
    }
    // Fallback 2: qualquer entidade de linha livre
    for (const e of this.world.ents) {
      if (e.role === "field" && e.isBot) return e;
    }
    return null;
  }

  addClient(client) {
    if (this.destroyed) return false;

    // A mesma conta, na mesma aba, ja esta aqui dentro: e uma reconexao em que
    // o servidor ainda nao percebeu a queda do socket antigo (comum quando o
    // celular troca de wifi para 4G). Antes isto passava por removeClient() —
    // e se ele era o unico humano, a sala ficava vazia por um instante, era
    // DESTRUIDA, e o jogador entrava numa sala morta, sem relogio. Agora o
    // boneco passa direto do socket velho para o novo.
    let ent = null;
    if (client.identidade) {
      for (const velho of [...this.clients.values()]) {
        if (velho === client || velho.identidade !== client.identidade) continue;
        ent = getEnt(this.world, velho.entId) || ent;
        this.desligar(velho);
        try { velho.send(S2C.ERROR, { code: "dup", message: "Sua conta entrou nesta sala por outra conexao." }); } catch (e) { /* ignora */ }
        try { velho.ws.close(4000, "substituido"); } catch (e) { /* ignora */ }
      }
    }
    if (!ent) ent = this.pickSlot(client);
    if (!ent) return false;

    const reconexao = !!client.identidade && ent.identidade === client.identidade;
    ent.isBot = false;
    ent.identidade = client.identidade || null;
    ent.name = client.name || "JOGADOR";
    ent.customConfig = client.customConfig || null;
    ent.mpGoals = client.mpGoals || 0;
    ent.cardTier = client.cardTier || "silver";
    client.entId = ent.id;
    client.team = ent.team;
    client.room = this;
    this.zerarFila(client);
    this.clients.set(client.id, client);
    this.cancelarEspera();

    if (this.started) {
      // Partida rolando: so quem chegou recebe o elenco completo (e monta a
      // cena). Os outros so precisam saber quem e humano agora — mandar
      // MATCH_START para todo mundo, como antes, refazia a cena inteira de
      // cada jogador no meio do lance, zerava o placar na tela e reprisava a
      // apresentacao das cartas.
      client.send(S2C.MATCH_START, this.payloadPara(client, { started: true, reconexao }));
      this.broadcastRoster(client);
    } else {
      this.agendarInicio();
      this.broadcastLobby();
      // Comeca assim que a sala enche; se nao encher em 12s, comeca com bots
      if (this.isFull) this.start();
    }
    return true;
  }

  // Tira o cliente da sala sem mexer no boneco (troca de socket).
  desligar(client) {
    this.clients.delete(client.id);
    if (client.entId) this.inputs.delete(client.entId);
    client.room = null;
    client.entId = 0;
    client.fila = [];
    client.ultimoInput = null;
  }

  // explicito = o jogador pediu para sair (botao). Queda de conexao nao e.
  removeClient(client, { explicito = true } = {}) {
    if (!this.clients.has(client.id)) return;
    const ent = getEnt(this.world, client.entId);
    this.desligar(client);
    if (ent) {
      // Vira bot para a partida continuar equilibrada. A identidade fica no
      // boneco: e por ela que o mesmo jogador recupera o lugar se voltar.
      ent.isBot = true;
      ent.name = "BOT";
    }

    if (this.clients.size === 0) {
      // Saiu pelo botao, ou a sala nem tinha comecado: acabou. Caiu no meio da
      // partida: segura o jogo alguns segundos esperando a volta — antes a
      // sala era destruida na hora e reconectar era impossivel.
      if (this.started && !explicito) this.iniciarEspera();
      else this.destroy();
      return;
    }
    this.broadcast(S2C.PLAYER_LEFT, { entId: ent ? ent.id : 0 });
    if (this.started) this.broadcastRoster();
    else this.broadcastLobby();
  }

  iniciarEspera() {
    this.cancelarEspera();
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      if (this.clients.size === 0) this.destroy();
    }, ESPERA_RECONEXAO_MS);
  }

  cancelarEspera() {
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = null; }
  }

  agendarInicio() {
    if (this.fillTimer || this.started || this.destroyed || this.esperarAnfitriao) return;
    this.fillDeadline = Date.now() + ENCHER_MS;
    this.fillTimer = setTimeout(() => {
      this.fillTimer = null;
      this.fillDeadline = 0;
      this.start();
    }, ENCHER_MS);
  }

  limparTimers() {
    if (this.fillTimer) { clearTimeout(this.fillTimer); this.fillTimer = null; }
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    this.fillDeadline = 0;
    this.restartDeadline = 0;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pararRelogio();
    this.limparTimers();
    this.cancelarEspera();
    this.started = false;
    this.onEmpty?.(this);
  }

  start() {
    if (this.started || this.destroyed) return;
    if (this.clients.size === 0) { this.destroy(); return; }
    this.started = true;
    this.matchId++;
    this.limparTimers();
    const w = this.world;
    w.running = true;
    w.timeLeft = CFG.MATCH;
    w.score = [0, 0];
    resetPositions(w, 1);
    w.kickoffFreeze = CFG.KICKOFF_START;
    // Partida nova (inclusive revanche): folego cheio e nenhum botao "lembrado"
    // da partida anterior — senao o primeiro input depois do saque podia ler
    // como "soltou o chute" e disparar sozinho.
    for (const e of w.ents) {
      e.stamina = 100; e.isExhausted = false;
      e.prev = null; e.kickCd = 0; e.vy = 0; e.y = 0;
      e.lastKickT = -1e9; e.lastDribT = -1e9; e.callT = -1e9; e.semBolaAte = -1e9;
      e.dribbleSlot = 0;
    }
    this.inputs.clear();
    for (const c of this.clients.values()) {
      this.zerarFila(c);
      c.send(S2C.MATCH_START, this.payloadPara(c, { started: true, reconexao: false }));
    }

    // Relogio com acumulador em vez de um passo por disparo do timer.
    //
    // setInterval NAO garante 33,3ms: sob carga (varias salas, GC, o plano free
    // do Render) ele dispara com 40, 50, as vezes 90ms. Rodando um passo fixo
    // por disparo, a partida simplesmente ANDAVA MAIS DEVAGAR do que o relogio
    // de parede — a bola ficava lenta, o cronometro atrasava e todo mundo
    // sentia "lag" sem perder um pacote sequer.
    //
    // Agora o passo continua fixo (a fisica precisa disso para ser
    // determinista), mas o numero de passos vem do tempo que passou de verdade.
    // O teto de 5 passos evita a espiral da morte: se o processo ficou parado
    // meio segundo, ele perde esse tempo em vez de tentar recuperar tudo de uma
    // vez e travar de novo.
    this.accum = 0;
    this.lastTime = Date.now();
    this.snapCounter = 0;
    this.snapPendente = false;
    this.pararRelogio();
    this.timer = setInterval(() => this.avancar(), 1000 / CFG.TICK_HZ);
  }

  avancar() {
    if (!this.started || this.destroyed) return;
    const dt = 1 / CFG.TICK_HZ;
    const agora = Date.now();
    let passado = (agora - this.lastTime) / 1000;
    this.lastTime = agora;
    if (!(passado > 0)) passado = 0;
    if (passado > 0.5) passado = 0.5;   // pausa longa: descarta em vez de acumular

    this.accum += passado;
    let passos = 0;
    while (this.accum >= dt && passos < 5) {
      this.accum -= dt;
      passos++;
      if (this.tick(dt) === false) return;   // partida acabou: para o relogio
    }
    // Fora do laco: no maximo um envio por disparo, ja com o estado final.
    this.enviarSnapshot();
    // Sobrou muito no acumulador depois do teto: o servidor nao esta dando
    // conta. Zerar mantem o jogo no presente (e melhor pular do que ficar
    // devendo tempo para sempre).
    if (this.accum > dt * 5) this.accum = 0;
  }

  pararRelogio() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  // Apito final: o relogio para e, quem continuar na sala, ganha revanche.
  fimDePartida() {
    this.pararRelogio();
    this.started = false;
    this.world.running = false;
    this.inputs.clear();
    for (const c of this.clients.values()) this.zerarFila(c);
    this.restartDeadline = Date.now() + REVANCHE_MS;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.restartDeadline = 0;
      if (this.destroyed) return;
      if (this.clients.size > 0) this.start();
      else this.destroy();
    }, REVANCHE_MS);
  }

  // Monta o input de cada humano para ESTE tick, a partir da fila dele.
  coletarInputs() {
    for (const c of this.clients.values()) {
      const e = getEnt(this.world, c.entId);
      if (!e) continue;
      let inp = null;
      if (c.fila.length) {
        inp = c.fila.shift();
        // Rajada (o cliente engasgou e mandou varios de uma vez): funde mais
        // um neste tick para a fila nao virar atraso permanente.
        if (c.fila.length >= (c.ritmo ? FILA.dreno : FILA.drenoSemRitmo) && podeFundir(inp, c.fila[0])) {
          const prox = c.fila.shift();
          juntarToques(inp, prox);
          inp = prox;
        }
        c.ackSeq = inp.seq;
        c.semInput = 0;
        c.ultimoInput = inp;
        // Folga da fila depois deste tick, a menor desde o ultimo snapshot. O
        // cliente usa para acertar o proprio ritmo de envio (ver "q" no snapshot).
        if (c.fila.length < (c.folgaMin ?? 99)) c.folgaMin = c.fila.length;
      } else if (c.ultimoInput) {
        c.semInput++;
        c.folgaMin = -1;   // faltou input: este tick repetiu o anterior
        if (c.semInput <= FILA.segurar) {
          // Repetir o mesmo objeto nao dispara nada de novo: as bordas sao
          // comparadas com e.prev, que ja viu esses botoes apertados.
          inp = c.ultimoInput;
        } else if (c.semInput <= FILA.afk) {
          // Sem noticia do jogador ha um tempo: solta o direcional (para de
          // correr) mas mantem os botoes segurados — soltar o chute aqui
          // dispararia um chute que ninguem pediu.
          if (c.paradoDe !== c.ultimoInput) {
            c.inputParado = { ...c.ultimoInput, dx: 0, dz: 0, sprint: false };
            c.paradoDe = c.ultimoInput;
          }
          inp = c.inputParado;
        }
        // Passou do limite: sem input, step() entrega o boneco ao bot.
      }
      if (inp && !e.isBot) this.inputs.set(e.id, inp);
      else this.inputs.delete(e.id);
    }
  }

  tick(dt) {
    this.coletarInputs();
    const event = step(this.world, dt, this.inputs);

    if (event?.type === "goal") {
      this.broadcast(S2C.GOAL, { team: event.team, score: this.world.score, scorerEntId: event.scorerEntId });
      // Comemoracao: time que marcou dança brevemente (até a bola voltar ao jogo)
      for (const e of this.world.ents) {
        if (e.role === "keeper" || e.team !== event.team) continue;
        if (e.act > 0) continue;
        e.state = STATE.DANCE;
        e.act = 0.9;
        e.cool = 1.0;
      }
    } else if (event?.type === "end") {
      this.broadcast(S2C.MATCH_END, { score: this.world.score, revancheEm: Math.round(REVANCHE_MS / 1000) });
      this.fimDePartida();
      return false;    // avisa o acumulador para nao dar mais passos neste ciclo
    }

    // Aqui o tick apenas MARCA que ha snapshot devido. Quem envia e avancar(),
    // uma vez so por disparo do timer — ver enviarSnapshot().
    this.snapCounter += CFG.SNAP_HZ;
    if (this.snapCounter >= CFG.TICK_HZ) {
      this.snapCounter -= CFG.TICK_HZ;
      this.snapPendente = true;
    }
  }

  // Envia UM snapshot com o estado mais recente.
  //
  // Antes isto vivia dentro do tick, ou seja, dentro do laco do acumulador.
  // Quando o timer atrasava (plano free do Render, GC, varias salas), o laco
  // dava 2 ou 3 passos de recuperacao de uma vez e disparava 2 ou 3 snapshots
  // NO MESMO MILISSEGUNDO, seguidos de um buraco do tamanho do atraso.
  //
  // Enviando uma vez por disparo, o cliente recebe um fluxo honesto (um pacote,
  // sempre o estado mais fresco). O numero do tick vai junto (campo k): e por
  // ele, e nao pela hora de chegada, que o cliente monta a linha do tempo da
  // interpolacao.
  enviarSnapshot() {
    if (!this.snapPendente) return;
    this.snapPendente = false;
    if (this.clients.size === 0) return;
    // O estado e o mesmo para todo mundo; so o ack e o estado interno do
    // proprio boneco ("m") mudam por cliente. Serializar uma vez e concatenar
    // evita repetir o JSON.stringify do mundo inteiro por jogador.
    const body = JSON.stringify(serialize(this.world));
    const head = SNAP_HEAD + body.slice(0, -1) + ',"ack":';
    for (const c of this.clients.values()) {
      const e = getEnt(this.world, c.entId);
      const m = e ? JSON.stringify(estadoProprio(this.world, e)) : "null";
      // "q": menor folga da fila de inputs desde o snapshot anterior (-1 = o
      // servidor ficou sem input e repetiu o ultimo). Cada repeticao — e cada
      // fusao de dois inputs para recuperar o atraso — vira um tranco no
      // boneco de quem joga, porque o servidor simulou um tick que o cliente
      // nao previu. Com o numero, o cliente adianta ou atrasa o proprio relogio
      // um pouco e mantem sempre um input de reserva na fila.
      const q = c.folgaMin ?? 0;
      c.folgaMin = undefined;
      c.sendRaw(head + (c.ackSeq || 0) + ',"q":' + q + ',"m":' + m + "}}");
    }
  }

  setInput(client, raw) {
    if (!client.entId || !this.started || !raw || typeof raw !== "object") return;
    const seq = Number(raw.seq);
    // Fora de ordem ou repetido: ja passou
    if (!Number.isSafeInteger(seq) || seq <= (client.lastRecvSeq || 0)) return;
    client.lastRecvSeq = seq;
    client.fila.push(sanitizar(raw, seq));
    if (client.fila.length > FILA.max) {
      // O mais velho sai, mas os toques dele passam para o seguinte: um clique
      // nunca some por causa de um engasgo de rede.
      const velho = client.fila.shift();
      juntarToques(velho, client.fila[0]);
    }
  }

  zerarFila(c) {
    c.fila = [];
    c.semInput = 0;
    c.ultimoInput = null;
    c.inputParado = null;
    c.paradoDe = null;
    c.ackSeq = c.lastRecvSeq || 0;
  }

  rosterPayload() {
    return this.world.ents.map((e) => ({
      id: e.id, team: e.team, role: e.role, foot: e.foot,
      keeper: e.role === "keeper",
      bot: e.isBot, name: e.name || (e.isBot ? "BOT" : "JOGADOR"),
      customConfig: e.customConfig || null,
      mpGoals: e.mpGoals || 0,
      cardTier: e.cardTier || "silver"
    }));
  }

  matchStatePayload() {
    return {
      room: this.id,
      mode: this.mode,
      private: this.private,
      code: this.private ? this.code : undefined,
      teamSize: this.teamSize,
      started: this.started,
      capacity: this.capacity,
      players: this.playerCount,
      match: CFG.MATCH,
      startsIn: this.started ? 0 : this.comecaEm(),
      roster: this.rosterPayload()
    };
  }

  payloadPara(c, { started = this.started, reconexao = false } = {}) {
    return {
      ...this.matchStatePayload(),
      started,
      reconexao,
      matchId: this.matchId,
      score: this.world.score,
      timeLeft: Math.ceil(this.world.timeLeft),
      youEnt: c.entId,
      youTeam: c.team
    };
  }

  // Sala esperando (encher ou revanche): todo mundo ve quem ja chegou.
  broadcastLobby() {
    for (const c of this.clients.values()) {
      c.send(S2C.MATCH_START, this.payloadPara(c, { started: false }));
    }
  }

  // Partida rolando e alguem entrou/saiu: so o elenco, sem refazer a cena.
  broadcastRoster(exceto = null) {
    const roster = this.rosterPayload();
    for (const c of this.clients.values()) {
      if (c !== exceto) c.send(S2C.ROSTER, { roster });
    }
  }

  broadcast(type, data) {
    for (const c of this.clients.values()) c.send(type, data);
  }
}
