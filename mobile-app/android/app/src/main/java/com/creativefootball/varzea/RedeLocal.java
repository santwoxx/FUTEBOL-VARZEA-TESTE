package com.creativefootball.varzea;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;
import android.net.wifi.WifiManager;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/*
 * MESMO WI-FI sem internet.
 *
 * No site, os dois aparelhos se apresentam pelo servidor (Render) e depois se
 * ligam por WebRTC: sem internet, a apresentação não acontece e ninguém entra.
 * No app, quem cria a sala abre uma porta TCP na rede local e anuncia o código
 * por broadcast UDP; o convidado procura a sala no roteador da rede (quem liga
 * o roteador do celular É o roteador) e pelo anúncio, e se liga direto. Nada
 * passa pela internet: dá para jogar no roteador do celular com os dados
 * móveis desligados.
 *
 * Protocolo: uma linha de texto UTF-8 por mensagem (o jogo manda JSON, que
 * nunca tem quebra de linha). Ao ligar, o convidado manda "CFLAN1 <código>" e
 * o anfitrião responde "OK" (ou "ERRO ..." e fecha). Linha vazia é sinal de
 * vida: a queda da rede aparece mesmo com o jogo parado no lobby.
 *
 * Para o JavaScript (frontend/lan/lan.js), os eventos chegam em lote por
 * window.__cfRede([...]): conexao (um convidado entrou na sala deste
 * aparelho), abriu (este aparelho entrou na sala de outro), msg, caiu, falhou.
 */
public class RedeLocal {
    static final int PORTA_JOGO = 47810;
    static final int PORTA_BUSCA = 47811;
    private static final String VERSAO = "CFLAN1";
    private static final int FILA_MAX = 16 * 1024;      // caracteres esperando para sair, por conexão
    private static final int LINHA_MAX = 512 * 1024;    // a maior mensagem aceita
    private static final int SILENCIO_MAX_MS = 15000;   // nada recebido por isso = a ligação caiu
    private static final int VIDA_MS = 4000;            // sem nada para mandar, vai uma linha vazia
    private static final int BUSCA_MS = 10000;          // quanto tempo o convidado procura a sala
    // Marca de saída da fila de envio, comparada pela referência.
    @SuppressWarnings("StringOperationCanBeSimplified")
    private static final String FIM = new String("fim");

    private final Context ctx;
    private final WebView webView;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ConcurrentLinkedQueue<JSONObject> eventos = new ConcurrentLinkedQueue<>();
    private final AtomicBoolean entregaMarcada = new AtomicBoolean(false);
    private final Map<Integer, Conexao> conexoes = new ConcurrentHashMap<>();
    private final AtomicInteger proximoId = new AtomicInteger(1);

    private volatile ServerSocket servidor;
    private volatile DatagramSocket anunciador;
    private volatile String codigoSala;
    // O código que o servidor deu a esta mesma sala (com internet). Com ele, quem
    // está no PC entra pelo site (WebRTC) e quem está no app entra por aqui, os
    // dois digitando o MESMO número. O código próprio continua valendo.
    private volatile String codigoExtra;
    private volatile int portaSala;
    private volatile Busca busca;
    private WifiManager.MulticastLock trava;

    RedeLocal(Context ctx, WebView webView) {
        this.ctx = ctx.getApplicationContext();
        this.webView = webView;
    }

    // ─────────────────────────── chamadas do JavaScript ───────────────────────────

    /** 2 = aceita o código do servidor também (hostCodigoExtra). 3 = redes(). */
    @JavascriptInterface
    public String versao() {
        return "3";
    }

    /**
     * {ips, roteadores}: os endereços deste aparelho nas redes locais e os
     * roteadores delas. O WebRTC do WebView esconde o endereço atrás de um nome
     * .local, que muita rede não resolve; o JS põe estes no lugar (lan.js).
     */
    @JavascriptInterface
    public String redes() {
        Set<String> roteadores = new LinkedHashSet<>();
        for (Alvo g : gateways()) roteadores.add(g.ip.getHostAddress());
        return ev("ips", new JSONArray(ipsLocais()), "roteadores", new JSONArray(roteadores)).toString();
    }

    /** A sala aberta passa a aceitar (e anunciar) também este código. */
    @JavascriptInterface
    public boolean hostCodigoExtra(String codigo) {
        if (servidor == null || codigo == null || !codigo.matches("\\d{4}")) return false;
        codigoExtra = codigo;
        return true;
    }

    /** Abre a sala neste aparelho. Devolve JSON {ok, porta, ips} ou {ok:false, erro}. */
    @JavascriptInterface
    public String hostAbrir(String codigo) {
        hostParar();
        if (codigo == null || !codigo.matches("\\d{4}")) {
            return ev("ok", false, "erro", "Código inválido.").toString();
        }
        ServerSocket ss;
        try {
            ss = abrirServidor(PORTA_JOGO);
        } catch (IOException ocupada) {
            try {
                ss = abrirServidor(0);   // a porta de sempre ocupada: qualquer uma (o anúncio leva o número)
            } catch (IOException e) {
                return ev("ok", false, "erro", "Não deu para abrir a sala neste aparelho.").toString();
            }
        }
        codigoSala = codigo;
        portaSala = ss.getLocalPort();
        servidor = ss;
        final ServerSocket alvo = ss;
        iniciar("cf-lan-sala", () -> aceitar(alvo));
        abrirAnunciador();
        atualizarTrava();
        return ev("ok", true, "porta", portaSala, "ips", new JSONArray(ipsLocais())).toString();
    }

    @JavascriptInterface
    public void hostParar() {
        ServerSocket ss = servidor;
        servidor = null;
        codigoSala = null;
        codigoExtra = null;
        if (ss != null) {
            try { ss.close(); } catch (IOException ignored) { }
        }
        DatagramSocket ds = anunciador;
        anunciador = null;
        if (ds != null) ds.close();
        for (Conexao c : new ArrayList<>(conexoes.values())) {
            if (c.daSala) c.fechar();
        }
        atualizarTrava();
    }

    /** Procura a sala do código nesta rede. Responde depois, com o evento abriu ou falhou. */
    @JavascriptInterface
    public void entrar(String codigo) {
        cancelarEntrada();
        if (codigo == null || !codigo.matches("\\d{4}")) {
            avisar(ev("t", "falhou", "motivo", "codigo"));
            return;
        }
        Busca b = new Busca(codigo);
        busca = b;
        atualizarTrava();
        iniciar("cf-lan-busca", b);
    }

    @JavascriptInterface
    public void cancelarEntrada() {
        Busca b = busca;
        busca = null;
        if (b != null) b.cancelar();
        atualizarTrava();
    }

    @JavascriptInterface
    public boolean enviar(int id, String texto) {
        Conexao c = conexoes.get(id);
        return c != null && texto != null && c.enviar(texto);
    }

    /** A fila de saída desta conexão está grande: o anfitrião pula o snapshot (igual ao servidor). */
    @JavascriptInterface
    public boolean cheio(int id) {
        Conexao c = conexoes.get(id);
        return c == null || c.cheia();
    }

    @JavascriptInterface
    public void fechar(int id) {
        Conexao c = conexoes.get(id);
        if (c != null) c.fechar();
    }

    @JavascriptInterface
    public void pararTudo() {
        cancelarEntrada();
        hostParar();
        for (Conexao c : new ArrayList<>(conexoes.values())) c.fechar();
    }

    /** Os endereços deste aparelho nas redes locais (vazio = sem Wi-Fi e sem roteador ligado). */
    @JavascriptInterface
    public String ips() {
        return new JSONArray(ipsLocais()).toString();
    }

    // ─────────────────────────── eventos para o JavaScript ───────────────────────────

    private static JSONObject ev(Object... chaveValor) {
        JSONObject o = new JSONObject();
        try {
            for (int i = 0; i + 1 < chaveValor.length; i += 2) o.put((String) chaveValor[i], chaveValor[i + 1]);
        } catch (JSONException ignored) { }
        return o;
    }

    // Junta os eventos e entrega de uma vez na thread da tela: com o jogo
    // rodando chegam dezenas por segundo, e cada evaluateJavascript custa.
    private void avisar(JSONObject e) {
        eventos.add(e);
        if (entregaMarcada.compareAndSet(false, true)) ui.post(this::entregar);
    }

    private void entregar() {
        entregaMarcada.set(false);
        JSONArray lote = new JSONArray();
        JSONObject e;
        while ((e = eventos.poll()) != null) lote.put(e);
        if (lote.length() == 0) return;
        try {
            webView.evaluateJavascript("window.__cfRede&&window.__cfRede(" + lote + ")", null);
        } catch (Exception ignored) { }
    }

    // ─────────────────────────── anfitrião ───────────────────────────

    private static ServerSocket abrirServidor(int porta) throws IOException {
        ServerSocket ss = new ServerSocket();
        try {
            ss.setReuseAddress(true);
            ss.bind(new InetSocketAddress(porta));
            return ss;
        } catch (IOException e) {
            try { ss.close(); } catch (IOException ignored) { }
            throw e;
        }
    }

    private void aceitar(ServerSocket ss) {
        while (!ss.isClosed()) {
            final Socket s;
            try {
                s = ss.accept();
            } catch (IOException e) {
                break;
            }
            iniciar("cf-lan-chegada", () -> receberConvidado(ss, s));
        }
    }

    private void receberConvidado(ServerSocket ss, Socket s) {
        try {
            s.setTcpNoDelay(true);
            s.setSoTimeout(5000);
            BufferedReader r = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
            String pedido = lerLinha(r, 64);
            OutputStream out = s.getOutputStream();
            String codigo = codigoSala, extra = codigoExtra;
            String p = pedido == null ? "" : pedido.trim();
            boolean vale = codigo != null && (p.equals(VERSAO + " " + codigo) || (extra != null && p.equals(VERSAO + " " + extra)));
            if (servidor != ss || !vale) {
                out.write("ERRO codigo\n".getBytes(StandardCharsets.UTF_8));
                out.flush();
                s.close();
                return;
            }
            out.write("OK\n".getBytes(StandardCharsets.UTF_8));
            out.flush();
            new Conexao(s, true).comecar(r);
        } catch (IOException e) {
            try { s.close(); } catch (IOException ignored) { }
        }
    }

    private void abrirAnunciador() {
        DatagramSocket ds;
        try {
            ds = new DatagramSocket(null);
            ds.setReuseAddress(true);
            ds.setBroadcast(true);
            ds.bind(new InetSocketAddress(PORTA_BUSCA));
            ds.setSoTimeout(300);
        } catch (IOException e) {
            return;   // sem anúncio, o convidado ainda acha a sala pelo roteador
        }
        anunciador = ds;
        final DatagramSocket alvo = ds;
        iniciar("cf-lan-anuncio", () -> anunciar(alvo));
    }

    // A cada segundo diz "CFLAN1 SALA <código> <porta>" em todas as redes (um
    // pacote por código aceito), e responde na hora a quem perguntar
    // "CFLAN1 BUSCA <código>".
    private void anunciar(DatagramSocket ds) {
        byte[] buf = new byte[256];
        long proximo = 0;
        while (anunciador == ds && !ds.isClosed()) {
            String codigo = codigoSala, extra = codigoExtra;
            if (codigo == null) break;
            byte[] msg = (VERSAO + " SALA " + codigo + " " + portaSala).getBytes(StandardCharsets.UTF_8);
            byte[] msgExtra = extra == null ? null : (VERSAO + " SALA " + extra + " " + portaSala).getBytes(StandardCharsets.UTF_8);
            long agora = System.currentTimeMillis();
            if (agora >= proximo) {
                proximo = agora + 1000;
                // Calculado de novo a cada volta: o roteador do celular pode ter
                // sido ligado depois de a sala abrir.
                for (InetAddress destino : destinosBroadcast()) {
                    try { ds.send(new DatagramPacket(msg, msg.length, destino, PORTA_BUSCA)); } catch (IOException ignored) { }
                    if (msgExtra != null) {
                        try { ds.send(new DatagramPacket(msgExtra, msgExtra.length, destino, PORTA_BUSCA)); } catch (IOException ignored) { }
                    }
                }
            }
            try {
                DatagramPacket p = new DatagramPacket(buf, buf.length);
                ds.receive(p);
                String s = new String(p.getData(), 0, p.getLength(), StandardCharsets.UTF_8).trim();
                if (s.equals(VERSAO + " BUSCA " + codigo)) {
                    ds.send(new DatagramPacket(msg, msg.length, p.getAddress(), p.getPort()));
                } else if (msgExtra != null && s.equals(VERSAO + " BUSCA " + extra)) {
                    ds.send(new DatagramPacket(msgExtra, msgExtra.length, p.getAddress(), p.getPort()));
                }
            } catch (SocketTimeoutException ignored) {
            } catch (IOException e) {
                if (ds.isClosed()) break;
            }
        }
    }

    // ─────────────────────────── convidado ───────────────────────────

    private final class Busca implements Runnable {
        final String codigo;
        final AtomicBoolean resolvida = new AtomicBoolean(false);   // achou, desistiu ou foi cancelada
        final Set<String> tentados = Collections.synchronizedSet(new HashSet<>());
        final List<Socket> ligando = Collections.synchronizedList(new ArrayList<>());
        final AtomicInteger emCurso = new AtomicInteger();
        volatile DatagramSocket ds;

        Busca(String codigo) {
            this.codigo = codigo;
        }

        void cancelar() {
            resolvida.set(true);
            DatagramSocket d = ds;
            if (d != null) d.close();
            synchronized (ligando) {
                for (Socket s : ligando) {
                    try { s.close(); } catch (IOException ignored) { }
                }
            }
        }

        @Override
        public void run() {
            long fim = System.currentTimeMillis() + BUSCA_MS;
            // 1) O roteador da rede. No roteador do celular, é o próprio celular
            //    de quem criou a sala: acha mesmo se a rede não passar broadcast.
            for (Alvo g : gateways()) tentar(g.ip, PORTA_JOGO, g.rede);
            // 2) O anúncio da sala, e a pergunta (para o anfitrião responder na hora).
            DatagramSocket d = null;
            try {
                d = new DatagramSocket(null);
                d.setReuseAddress(true);
                d.setBroadcast(true);
                Network wifi = redeWifi();
                if (wifi != null) {
                    try { wifi.bindSocket(d); } catch (IOException ignored) { }
                }
                d.bind(new InetSocketAddress(PORTA_BUSCA));
                d.setSoTimeout(300);
                ds = d;
            } catch (IOException e) {
                if (d != null) d.close();
                d = null;
            }
            byte[] buf = new byte[256];
            byte[] pergunta = (VERSAO + " BUSCA " + codigo).getBytes(StandardCharsets.UTF_8);
            long proximaPergunta = 0;
            while (!resolvida.get() && System.currentTimeMillis() < fim) {
                if (d == null) {
                    dormir(300);
                    continue;
                }
                long agora = System.currentTimeMillis();
                if (agora >= proximaPergunta) {
                    proximaPergunta = agora + 1000;
                    for (InetAddress destino : destinosBroadcast()) {
                        try { d.send(new DatagramPacket(pergunta, pergunta.length, destino, PORTA_BUSCA)); } catch (IOException ignored) { }
                    }
                }
                try {
                    DatagramPacket p = new DatagramPacket(buf, buf.length);
                    d.receive(p);
                    String[] partes = new String(p.getData(), 0, p.getLength(), StandardCharsets.UTF_8).trim().split(" ");
                    if (partes.length == 4 && VERSAO.equals(partes[0]) && "SALA".equals(partes[1]) && codigo.equals(partes[2])) {
                        tentar(p.getAddress(), Integer.parseInt(partes[3]), redePara(p.getAddress()));
                    }
                } catch (SocketTimeoutException | NumberFormatException ignored) {
                } catch (IOException e) {
                    if (d.isClosed()) break;
                }
            }
            if (d != null) d.close();
            // Uma tentativa ainda pode estar no meio (cada uma tem prazo curto).
            while (!resolvida.get() && emCurso.get() > 0) dormir(100);
            if (resolvida.compareAndSet(false, true)) avisar(ev("t", "falhou", "motivo", "nao_achou"));
            if (busca == this) busca = null;
            atualizarTrava();
        }

        void tentar(InetAddress ip, int porta, Network rede) {
            if (ip == null || porta <= 0 || porta > 65535 || resolvida.get()) return;
            if (!tentados.add(ip.getHostAddress() + ":" + porta)) return;
            emCurso.incrementAndGet();
            iniciar("cf-lan-tenta", () -> {
                try {
                    ligar(ip, porta, rede);
                } finally {
                    emCurso.decrementAndGet();
                }
            });
        }

        void ligar(InetAddress ip, int porta, Network rede) {
            if (resolvida.get()) return;
            Socket s = new Socket();
            ligando.add(s);
            try {
                // Com os dados móveis ligados, o Android manda tudo pelo 4G se a
                // rede Wi-Fi não tem internet: o pacote para o celular da sala tem
                // que sair pelo Wi-Fi.
                if (rede != null) {
                    try { rede.bindSocket(s); } catch (IOException ignored) { }
                }
                s.setTcpNoDelay(true);
                s.connect(new InetSocketAddress(ip, porta), 2500);
                s.setSoTimeout(3000);
                OutputStream out = s.getOutputStream();
                out.write((VERSAO + " " + codigo + "\n").getBytes(StandardCharsets.UTF_8));
                out.flush();
                BufferedReader r = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
                String resposta = lerLinha(r, 64);
                if (resposta == null || !"OK".equals(resposta.trim())) throw new IOException("a sala recusou");
                if (!resolvida.compareAndSet(false, true)) throw new IOException("já entrou por outro caminho");
                ligando.remove(s);
                new Conexao(s, false).comecar(r);
            } catch (IOException e) {
                try { s.close(); } catch (IOException ignored) { }
            } finally {
                ligando.remove(s);
            }
        }
    }

    // ─────────────────────────── uma ligação aberta ───────────────────────────

    private final class Conexao {
        final int id;
        final Socket sock;
        final String ip;
        final boolean daSala;   // true: um convidado na sala deste aparelho
        final LinkedBlockingQueue<String> fila = new LinkedBlockingQueue<>();
        final AtomicLong naFila = new AtomicLong();
        final AtomicBoolean fechada = new AtomicBoolean(false);

        Conexao(Socket sock, boolean daSala) {
            this.id = proximoId.getAndIncrement();
            this.sock = sock;
            this.daSala = daSala;
            InetAddress a = sock.getInetAddress();
            this.ip = a != null ? a.getHostAddress() : "";
        }

        void comecar(BufferedReader leitor) {
            conexoes.put(id, this);
            // Antes de começar a ler: o JS precisa saber da ligação antes da primeira mensagem.
            avisar(ev("t", daSala ? "conexao" : "abriu", "id", id, "ip", ip));
            iniciar("cf-lan-envia-" + id, this::escrever);
            iniciar("cf-lan-recebe-" + id, () -> ler(leitor));
        }

        void ler(BufferedReader r) {
            try {
                sock.setSoTimeout(SILENCIO_MAX_MS);
                String linha;
                while (!fechada.get() && (linha = lerLinha(r, LINHA_MAX)) != null) {
                    if (linha.isEmpty()) continue;   // sinal de vida
                    avisar(ev("t", "msg", "id", id, "x", linha));
                }
            } catch (IOException ignored) {
                // a rede caiu, ficou muda tempo demais, ou a ligação foi fechada daqui
            }
            fechar();
        }

        void escrever() {
            try {
                OutputStream out = new BufferedOutputStream(sock.getOutputStream(), 16 * 1024);
                while (!fechada.get()) {
                    String s = fila.poll(VIDA_MS, TimeUnit.MILLISECONDS);
                    if (s == FIM) break;
                    if (s == null) {
                        out.write('\n');
                    } else {
                        naFila.addAndGet(-s.length());
                        out.write(s.getBytes(StandardCharsets.UTF_8));
                        out.write('\n');
                    }
                    // Várias mensagens na fila saem num pacote só.
                    if (fila.isEmpty()) out.flush();
                }
            } catch (IOException | InterruptedException ignored) {
            }
            fechar();
        }

        boolean enviar(String texto) {
            if (fechada.get()) return false;
            String s = texto.indexOf('\n') >= 0 || texto.indexOf('\r') >= 0
                    ? texto.replace('\n', ' ').replace('\r', ' ')
                    : texto;
            naFila.addAndGet(s.length());
            fila.offer(s);
            return true;
        }

        boolean cheia() {
            return naFila.get() > FILA_MAX;
        }

        void fechar() {
            if (!fechada.compareAndSet(false, true)) return;
            conexoes.remove(id);
            fila.offer(FIM);
            try { sock.close(); } catch (IOException ignored) { }
            avisar(ev("t", "caiu", "id", id));
        }
    }

    // ─────────────────────────── rede ───────────────────────────

    private static final class Alvo {
        final InetAddress ip;
        final Network rede;

        Alvo(InetAddress ip, Network rede) {
            this.ip = ip;
            this.rede = rede;
        }
    }

    private ConnectivityManager cm() {
        return (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
    }

    private static boolean celular(ConnectivityManager cm, Network n) {
        NetworkCapabilities nc = cm.getNetworkCapabilities(n);
        return nc != null && nc.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR);
    }

    // Os roteadores das redes locais (o 4G fica de fora: lá não tem sala).
    private List<Alvo> gateways() {
        List<Alvo> r = new ArrayList<>();
        ConnectivityManager cm = cm();
        if (cm != null) {
            try {
                for (Network n : cm.getAllNetworks()) {
                    if (celular(cm, n)) continue;
                    LinkProperties lp = cm.getLinkProperties(n);
                    if (lp == null) continue;
                    for (RouteInfo rota : lp.getRoutes()) {
                        InetAddress g = rota.getGateway();
                        if (g instanceof Inet4Address && !g.isAnyLocalAddress()) r.add(new Alvo(g, n));
                    }
                }
            } catch (Exception ignored) { }
        }
        // Reserva: o DHCP do Wi-Fi (API antiga, mas responde em todo aparelho).
        try {
            WifiManager wm = (WifiManager) ctx.getSystemService(Context.WIFI_SERVICE);
            if (wm != null && wm.getDhcpInfo() != null && wm.getDhcpInfo().gateway != 0) {
                int g = wm.getDhcpInfo().gateway;
                byte[] b = { (byte) g, (byte) (g >> 8), (byte) (g >> 16), (byte) (g >> 24) };
                r.add(new Alvo(InetAddress.getByAddress(b), redeWifi()));
            }
        } catch (Exception ignored) { }
        return r;
    }

    private Network redeWifi() {
        ConnectivityManager cm = cm();
        if (cm == null) return null;
        try {
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities nc = cm.getNetworkCapabilities(n);
                if (nc != null && nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return n;
            }
        } catch (Exception ignored) { }
        return null;
    }

    // A rede (Wi-Fi) que contém o endereço. null = nenhuma: é a rede do roteador
    // deste próprio celular, que o Android já alcança sem escolher rede.
    private Network redePara(InetAddress ip) {
        ConnectivityManager cm = cm();
        if (cm == null || !(ip instanceof Inet4Address)) return null;
        try {
            for (Network n : cm.getAllNetworks()) {
                if (celular(cm, n)) continue;
                LinkProperties lp = cm.getLinkProperties(n);
                if (lp == null) continue;
                for (LinkAddress la : lp.getLinkAddresses()) {
                    if (mesmaSubrede(la.getAddress(), ip, la.getPrefixLength())) return n;
                }
            }
        } catch (Exception ignored) { }
        return null;
    }

    private static boolean mesmaSubrede(InetAddress a, InetAddress b, int prefixo) {
        if (!(a instanceof Inet4Address) || !(b instanceof Inet4Address)) return false;
        byte[] x = a.getAddress(), y = b.getAddress();
        int bits = Math.max(0, Math.min(32, prefixo));
        for (int i = 0; i < 4; i++, bits -= 8) {
            int m = bits >= 8 ? 0xFF : bits <= 0 ? 0 : (0xFF << (8 - bits)) & 0xFF;
            if ((x[i] & m) != (y[i] & m)) return false;
        }
        return true;
    }

    // O broadcast de cada rede local deste aparelho (Wi-Fi, roteador do celular), mais o geral.
    private static List<InetAddress> destinosBroadcast() {
        Set<InetAddress> s = new LinkedHashSet<>();
        for (InterfaceAddress ia : enderecosLocais()) s.add(ia.getBroadcast());
        try { s.add(InetAddress.getByName("255.255.255.255")); } catch (Exception ignored) { }
        return new ArrayList<>(s);
    }

    private static List<String> ipsLocais() {
        List<String> r = new ArrayList<>();
        for (InterfaceAddress ia : enderecosLocais()) r.add(ia.getAddress().getHostAddress());
        return r;
    }

    // Endereços IPv4 com broadcast: as redes locais. O 4G (ponto a ponto) não tem.
    private static List<InterfaceAddress> enderecosLocais() {
        List<InterfaceAddress> r = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> it = NetworkInterface.getNetworkInterfaces();
            while (it != null && it.hasMoreElements()) {
                NetworkInterface ni = it.nextElement();
                try {
                    if (!ni.isUp() || ni.isLoopback()) continue;
                } catch (Exception e) {
                    continue;
                }
                for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                    if (ia.getAddress() instanceof Inet4Address && ia.getBroadcast() != null) r.add(ia);
                }
            }
        } catch (Exception ignored) { }
        return r;
    }

    // Segura o Wi-Fi ouvindo broadcast enquanto há sala aberta ou busca: em
    // economia de energia, alguns aparelhos descartam o anúncio sem isto.
    private synchronized void atualizarTrava() {
        boolean precisa = servidor != null || busca != null;
        try {
            if (precisa && trava == null) {
                WifiManager wm = (WifiManager) ctx.getSystemService(Context.WIFI_SERVICE);
                if (wm != null) {
                    trava = wm.createMulticastLock("cf-mesmo-wifi");
                    trava.setReferenceCounted(false);
                    trava.acquire();
                }
            } else if (!precisa && trava != null) {
                trava.release();
                trava = null;
            }
        } catch (Exception ignored) { }
    }

    // ─────────────────────────── utilidades ───────────────────────────

    // Lê uma linha (sem o \n). null = a ligação acabou. Linha grande demais = erro.
    private static String lerLinha(BufferedReader r, int max) throws IOException {
        StringBuilder sb = new StringBuilder();
        while (true) {
            int c = r.read();
            if (c < 0) return null;
            if (c == '\n') return sb.toString();
            if (c == '\r') continue;
            if (sb.length() >= max) throw new IOException("mensagem grande demais");
            sb.append((char) c);
        }
    }

    private static void iniciar(String nome, Runnable r) {
        Thread t = new Thread(r, nome);
        t.setDaemon(true);
        t.start();
    }

    private static void dormir(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) { }
    }
}
