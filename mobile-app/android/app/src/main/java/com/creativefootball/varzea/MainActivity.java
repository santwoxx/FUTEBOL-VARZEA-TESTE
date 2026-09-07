package com.creativefootball.varzea;

import android.annotation.SuppressLint;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.google.android.gms.auth.api.signin.GoogleSignIn;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.auth.api.signin.GoogleSignInClient;
import com.google.android.gms.auth.api.signin.GoogleSignInOptions;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.tasks.Task;

public class MainActivity extends BridgeActivity {
    private static final int RC_SIGN_IN = 9001;
    private GoogleSignInClient mGoogleSignInClient;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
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

                // Ponte nativa JavaScript -> Android para disparar o seletor nativo de contas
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
                }, "AndroidNativeGoogleAuth");
            }
        } catch (Exception ignored) {}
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
