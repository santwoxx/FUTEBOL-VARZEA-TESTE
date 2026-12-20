package com.creativefootball.varzea;

import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.google.android.gms.auth.api.signin.GoogleSignIn;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.auth.api.signin.GoogleSignInClient;
import com.google.android.gms.auth.api.signin.GoogleSignInOptions;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.tasks.Task;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final int RC_SIGN_IN = 9001;
    private GoogleSignInClient mGoogleSignInClient;

    // Login pelo navegador. O seletor nativo do Google so funciona se o SHA-1
    // do certificado que assinou o APK estiver cadastrado no Firebase; sem isso
    // ele falha com o codigo 10 em todo aparelho. Entao o jogo abre o login no
    // Chrome (onde o Google funciona sempre), e o site devolve o token do Google
    // para este app por cfvarzea://login?token=...&estado=... — o "estado" e um
    // numero aleatorio que o jogo gerou antes de abrir o navegador e confere na
    // volta. O token fica aqui ate o jogo pedir (loginPendente).
    private String loginPendente = null;

    // Sala do MESMO WI-FI na rede local, sem internet (ponte CFRedeLocal).
    private RedeLocal redeLocal;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        telaDeErroNoCertificado();
        // O Android pode ter fechado o app enquanto o navegador estava na frente:
        // nesse caso a volta do login chega aqui, no intent que reabre o app.
        guardarLoginDoNavegador(getIntent());
        // Mantém a tela ligada durante o jogo e ativa aceleração gráfica por hardware
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED, WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);
        
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            getWindow().getAttributes().layoutInDisplayCutoutMode = 
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }

        // Otimização Senior: Destrava 90Hz / 120Hz / 144Hz nos celulares com telas de alta fluidez
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                android.view.Display display = getDisplay();
                if (display != null) {
                    android.view.Display.Mode[] modes = display.getSupportedModes();
                    android.view.Display.Mode maxMode = null;
                    for (android.view.Display.Mode mode : modes) {
                        if (maxMode == null || mode.getRefreshRate() > maxMode.getRefreshRate()) {
                            maxMode = mode;
                        }
                    }
                    if (maxMode != null && maxMode.getRefreshRate() > 60.0f) {
                        WindowManager.LayoutParams params = getWindow().getAttributes();
                        params.preferredDisplayModeId = maxMode.getModeId();
                        getWindow().setAttributes(params);
                    }
                }
            } catch (Exception ignored) {}
        }
        
        // Configura o seletor nativo de contas do Google do Android integrado com o Firebase
        GoogleSignInOptions gso = new GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
                .requestIdToken("104415793129-u1dgpmtu6qimncia8p3vgkjhajfv5ub4.apps.googleusercontent.com")
                .requestEmail()
                .requestProfile()
                .build();
        mGoogleSignInClient = GoogleSignIn.getClient(this, gso);

        hideSystemUI();
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    public void onStart() {
        super.onStart();
        try {
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                WebSettings settings = webView.getSettings();
                settings.setJavaScriptEnabled(true);
                settings.setDomStorageEnabled(true);
                settings.setDatabaseEnabled(true);

                // O jogo ocupa a tela inteira e nunca rola. Sem isto, cada
                // arrasto do dedo no joystick ainda paga o cálculo de rolagem e
                // pode acender o brilho de overscroll por cima da partida.
                webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
                webView.setHorizontalScrollBarEnabled(false);
                webView.setVerticalScrollBarEnabled(false);

                // Fundo preto em vez do branco padrão da WebView: enquanto o
                // primeiro quadro do WebGL não sai, o que aparece é um flash
                // branco na tela inteira.
                webView.setBackgroundColor(android.graphics.Color.BLACK);

                // A camada da WebView já é composta pela GPU; dizer isso
                // explicitamente evita que alguma ROM caia no caminho de
                // software durante as animações de tela cheia.
                webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);

                CookieManager cookieManager = CookieManager.getInstance();
                cookieManager.setAcceptCookie(true);
                cookieManager.setAcceptThirdPartyCookies(webView, true);

                // Ponte nativa JavaScript -> Android: login (navegador ou seletor nativo)
                webView.addJavascriptInterface(new Object() {
                    @android.webkit.JavascriptInterface
                    public void startGoogleSignIn() {
                        runOnUiThread(() -> {
                            mGoogleSignInClient.signOut().addOnCompleteListener(MainActivity.this, task -> {
                                Intent signInIntent = mGoogleSignInClient.getSignInIntent();
                                startActivityForResult(signInIntent, RC_SIGN_IN);
                            });
                        });
                    }

                    // Nome do pacote: o site precisa dele para devolver o login
                    // ao app certo (o de teste tem outro pacote).
                    @android.webkit.JavascriptInterface
                    public String pacote() {
                        return getPackageName();
                    }

                    // Abre a pagina de login no navegador. So endereco web: nada
                    // de intent://, file:// ou outro app por aqui.
                    @android.webkit.JavascriptInterface
                    public boolean abrirNavegador(String url) {
                        if (url == null) return false;
                        Uri u = Uri.parse(url);
                        boolean web = "https".equals(u.getScheme()) ||
                                ("http".equals(u.getScheme()) && "localhost".equals(u.getHost()));
                        if (!web) return false;
                        runOnUiThread(() -> abrirNoNavegador(u));
                        return true;
                    }

                    // Token que voltou do navegador (JSON {token, estado}) ou "".
                    // Entrega uma vez so.
                    @android.webkit.JavascriptInterface
                    public String loginPendente() {
                        String s = loginPendente;
                        loginPendente = null;
                        return s == null ? "" : s;
                    }
                }, "AndroidNativeGoogleAuth");

                // MESMO WI-FI sem internet: a sala e a busca na rede local (RedeLocal.java)
                if (redeLocal == null) redeLocal = new RedeLocal(this, webView);
                webView.addJavascriptInterface(redeLocal, "CFRedeLocal");
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onDestroy() {
        if (redeLocal != null) redeLocal.pararTudo();
        super.onDestroy();
    }

    @Override
    public void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == RC_SIGN_IN) {
            Task<GoogleSignInAccount> task = GoogleSignIn.getSignedInAccountFromIntent(data);
            try {
                GoogleSignInAccount account = task.getResult(ApiException.class);
                if (account != null) {
                    final String email = account.getEmail() != null ? account.getEmail() : "";
                    final String name = account.getDisplayName() != null ? account.getDisplayName() : "";
                    final String photo = account.getPhotoUrl() != null ? account.getPhotoUrl().toString() : "";
                    final String id = account.getId() != null ? account.getId() : "";
                    final String idToken = account.getIdToken() != null ? account.getIdToken() : "";

                    WebView webView = getBridge().getWebView();
                    if (webView != null) {
                        webView.post(() -> {
                            String js = String.format(
                                    "if(window.onNativeGoogleAuthSuccess) { window.onNativeGoogleAuthSuccess('%s', '%s', '%s', '%s', '%s'); }",
                                    escapeJs(email), escapeJs(name), escapeJs(photo), escapeJs(idToken), escapeJs(id)
                            );
                            webView.evaluateJavascript(js, null);
                        });
                    }
                    return;
                }
            } catch (Exception e) {
                int code = -1;
                if (e instanceof ApiException) {
                    code = ((ApiException) e).getStatusCode();
                }
                final int errCode = code;
                WebView webView = getBridge().getWebView();
                if (webView != null) {
                    webView.post(() -> {
                        String js = String.format("if(window.onNativeGoogleAuthFallback) { window.onNativeGoogleAuthFallback(%d); }", errCode);
                        webView.evaluateJavascript(js, null);
                    });
                }
            }
        }
    }

    // Prefere o Chrome: e nele que o login do Google e a volta para o app foram
    // testados. Sem Chrome, vai o navegador padrao do aparelho.
    private void abrirNoNavegador(Uri u) {
        Intent i = new Intent(Intent.ACTION_VIEW, u);
        i.addCategory(Intent.CATEGORY_BROWSABLE);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            Intent chrome = new Intent(i);
            chrome.setPackage("com.android.chrome");
            startActivity(chrome);
        } catch (ActivityNotFoundException semChrome) {
            try {
                startActivity(i);
            } catch (ActivityNotFoundException semNavegador) {
                avisarJs("if(window.cfLoginSemNavegador) window.cfLoginSemNavegador();");
            }
        }
    }

    // Volta do navegador com o app ja aberto (launchMode singleTask).
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (guardarLoginDoNavegador(intent)) {
            avisarJs("if(window.cfLoginDoNavegador) window.cfLoginDoNavegador();");
        }
    }

    private boolean guardarLoginDoNavegador(Intent intent) {
        if (intent == null) return false;
        Uri u = intent.getData();
        if (u == null || !"cfvarzea".equals(u.getScheme()) || !"login".equals(u.getHost())) return false;
        String token = u.getQueryParameter("token");
        String estado = u.getQueryParameter("estado");
        if (token == null || token.isEmpty() || estado == null || estado.isEmpty()) return false;
        try {
            JSONObject o = new JSONObject();
            o.put("token", token);
            o.put("estado", estado);
            loginPendente = o.toString();
        } catch (Exception e) {
            return false;
        }
        intent.setData(null);   // uma recriacao da tela nao entrega de novo
        return true;
    }

    // Quando o app carrega o jogo publicado (server.url), a falta de internet já
    // abre a página do server.errorPath (sem-internet.html, dentro do APK). Mas o
    // Capacitor não trata o certificado inválido: Wi-Fi com página de login
    // (hotel, rodoviária), relógio do celular errado ou um antivírus no meio. A
    // WebView ficava em branco. Aqui o certificado ruim do próprio site do jogo
    // leva à mesma página; a conexão insegura nunca é aceita.
    private void telaDeErroNoCertificado() {
        final Bridge bridge = getBridge();
        if (bridge == null) return;
        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                String erroUrl = bridge.getErrorUrl();
                String servidor = bridge.getServerUrl();
                String url = error != null ? error.getUrl() : null;
                if (erroUrl == null || servidor == null || url == null) return;
                String host = Uri.parse(url).getHost();
                if (host != null && host.equalsIgnoreCase(Uri.parse(servidor).getHost())) {
                    view.loadUrl(erroUrl);
                }
            }
        });
    }

    private void avisarJs(String js) {
        try {
            WebView webView = getBridge().getWebView();
            if (webView != null) webView.post(() -> webView.evaluateJavascript(js, null));
        } catch (Exception ignored) {}
    }

    private String escapeJs(String str) {
        if (str == null) return "";
        return str.replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ");
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            hideSystemUI();
        }
    }

    private void hideSystemUI() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(getWindow(), getWindow().getDecorView());
        controller.hide(WindowInsetsCompat.Type.systemBars());
        controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);

        // Fallback para versões mais antigas ou certas ROMs Android
        View decorView = getWindow().getDecorView();
        decorView.setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
            | View.SYSTEM_UI_FLAG_FULLSCREEN);
    }
}
