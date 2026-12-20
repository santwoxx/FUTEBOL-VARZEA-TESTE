// Protocolo de mensagens cliente <-> servidor.
// Tudo trafega como JSON: e mais simples de depurar e o volume de dados de um
// 4v4 (10 entidades a 30 snapshots/s) cabe folgado nesse formato.

export const C2S = {
  HELLO: "hello",         // cliente se apresenta (nome, aparencia, funcao, ID token, aba)
  QUEUE: "queue",         // entrar na fila de um modo (1v1..4v4)
  LEAVE: "leave",         // sair da sala / da partida (continua conectado)
  INPUT: "input",         // estado dos controles do jogador (enviado 30x/s)
  PING: "ping",
  CREATE_ROOM: "create_room",  // criar uma sala com modo especifico (e opcional privada)
  JOIN_ROOM: "join_room",      // entrar numa sala por ID (e codigo, se privada) — tambem e a reconexao
  GET_ROOMS: "get_rooms",      // pedir a lista de salas abertas
  VOICE_TOKEN: "voice_token",  // pedir credencial para entrar na voz do time
  // Mesmo Wi-Fi: a partida roda no aparelho de quem cria a sala, e os outros se
  // ligam DIRETO nele (WebRTC). O servidor so apresenta um ao outro pelo codigo.
  LAN_HOST: "lan_host",        // anfitriao pede um codigo de 4 digitos
  LAN_JOIN: "lan_join",        // convidado procura o anfitriao pelo codigo
  LAN_SIGNAL: "lan_signal",    // oferta/resposta do WebRTC, repassada ao outro lado
  LAN_STOP: "lan_stop",        // anfitriao fechou a sala: o codigo deixa de valer
  // A ligacao direta nao fechou (roteador que isola os aparelhos, PC com PC que
  // nao se acham): as mensagens da partida vao pelo servidor, que so repassa.
  // { to, c: "abrir"|"ok"|"fechar" } ou { to, x: pedaco do texto, f: 1 = continua }
  LAN_RELAY: "lan_relay"
};

export const S2C = {
  WELCOME: "welcome",     // id atribuido ao cliente
  AUTH: "auth",           // resultado da conferencia do login (beta fechada do multiplayer)
  QUEUED: "queued",       // entrou na fila, aguardando oponentes
  ROOM_CREATED: "room_created",  // sala criada (com id/codigo)
  ROOM_LIST: "room_list",        // lista de salas abertas
  ROOM_JOINED: "room_joined",    // entrou numa sala (aguardando encher)
  MATCH_START: "start",   // sala esperando (started:false) ou partida formada (started:true)
  ROSTER: "roster",       // quem e humano/bot mudou NO MEIO da partida — sem refazer a cena
  SNAPSHOT: "snap",       // estado autoritativo do mundo
  GOAL: "goal",           // gol marcado (para efeitos/replay no cliente)
  MATCH_END: "end",       // fim de partida com placar final
  PLAYER_LEFT: "left",    // alguem desconectou (virou bot)
  PONG: "pong",
  VOICE_TOKEN: "voice_token",    // credencial de voz (ou {error} se indisponivel)
  ERROR: "error",
  LAN_CODE: "lan_code",          // codigo da sala do Wi-Fi (para o anfitriao)
  LAN_PEER: "lan_peer",          // alguem digitou o codigo (para o anfitriao)
  LAN_SIGNAL: "lan_signal",      // oferta/resposta do WebRTC vinda do outro lado
  LAN_RELAY: "lan_relay"         // mensagem da partida repassada ({ from, c } ou { from, x, f })
};

export function encode(type, data) {
  return JSON.stringify({ t: type, d: data });
}

export function decode(raw) {
  try {
    const msg = JSON.parse(raw);
    if (!msg || typeof msg.t !== "string") return null;
    return msg;
  } catch (e) {
    return null;
  }
}

// Estrutura de um pacote de input. O servidor detecta as bordas (press/release)
// comparando com o input anterior, entao perder um pacote nunca deixa uma acao
// "presa" ligada — o proximo pacote ja corrige o estado.
export function makeInput() {
  return {
    seq: 0,
    dx: 0, dz: 0,      // direcao de movimento no espaco do mundo (ja normalizada)
    sprint: false,
    shoot: false,      // segurado = carregando chute
    pass: false,       // segurado = carregando passe
    tackle: false,
    steal: false,
    dribble: false,
    jump: false,
    dance: false,
    callPass: false,   // toque: pede a bola para quem estiver conduzindo
    kick: false,       // toque: chute de gesto (celular), ja com a forca
    kickP: 0,          // forca do chute de gesto (0.3..1)
    cruza: false,      // toque: cruzamento; o ponto de chegada vai na mira
    aimx: 0, aimy: 1, aimz: 0   // ponto de mira no mundo (crosshair)
  };
}

// Recursos que este servidor entende alem do protocolo base. Vai no WELCOME:
// o cliente novo so usa o que o servidor anunciar, e cai no caminho antigo
// (segurar e soltar o chute; passe comum no lugar do cruzamento) quando
// conversa com um servidor sem o recurso.
// "wifi": o servidor apresenta anfitriao e convidado (LAN_*). Sem ele, o botao
// MESMO WI-FI avisa que o servidor ainda nao foi atualizado.
// "wifiRepasse": quando a ligacao direta do Wi-Fi nao fecha, o servidor repassa
// as mensagens entre anfitriao e convidado (LAN_RELAY). Sem ele, so o direto.
// "goleiroAuto": goleiro humano com o direcional solto se posiciona sozinho, e
// o mergulho para o lado certo tem ima (sim.js). A predicao do cliente so faz
// essas contas quando o servidor anuncia: sem isso, puxaria o boneco de volta.
export const RECURSOS = ["chuteDireto", "cruzamento", "wifi", "goleiroAuto", "wifiRepasse"];

// ─────────────────────────── snapshot: campo "m" ───────────────────────────
//
// Cada cliente recebe, alem do mundo (igual para todos), o estado INTERNO do
// proprio boneco: os relogios das acoes, o folego e os botoes que o servidor
// considera "ja apertados". E o que falta no array da entidade para o cliente
// refazer exatamente a mesma conta do servidor ao reconciliar — sem isso ele
// chutava a duracao das acoes e o boneco dava um tranco a cada carrinho.
//
// A ordem e o protocolo (o cliente le por indice):
export const ME = {
  ACT: 0,          // tempo restante da acao corrente (s)
  COOL: 1,         // trava antes da proxima acao (s)
  STUN: 2,         // atordoamento (s)
  STAMINA: 3,      // folego 0..100
  EXAUSTO: 4,      // 1 = cansado (sem pique ate recuperar 28)
  PASS_CHARGE: 5,  // carga do passe
  KICK_CD: 6,      // trava de reposicao do goleiro
  DRIB_SLOT: 7,    // revezamento do repertorio de dribles
  IDADE_CHUTE: 8,  // ticks desde que o chute foi apertado (99 = faz tempo)
  IDADE_DRIBLE: 9, // ticks desde que o drible foi apertado (99 = faz tempo)
  PREV: 10,        // mascara dos botoes do ultimo input aplicado (BOTOES abaixo)
  VY: 11,          // velocidade vertical (pulo/cabeceio/mergulho)
  // Posicao e velocidade com 4 casas (o array da entidade leva so 2)
  X: 12, Y: 13, Z: 14, VX: 15, VZ: 16, YAW: 17,
  CHARGE: 18,      // carga do chute, exata
  TACKLE_OK: 19,   // 1 = o carrinho em andamento ja resolveu o contato
  SEM_BOLA: 20,    // ticks ate o pe que bateu poder reaver a bola
  CABECEIO_OK: 21  // 1 = o cabeceio em andamento ja tocou na bola
};

// Bits da mascara ME.PREV, na mesma ordem nos dois lados. Botao novo entra
// sempre NO FIM: os bits anteriores nao podem mudar de significado.
export const BOTOES = ["shoot", "pass", "steal", "tackle", "dribble", "jump", "dance", "callPass", "kick", "cruza"];
