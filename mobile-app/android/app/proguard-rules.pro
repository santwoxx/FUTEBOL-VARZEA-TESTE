# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# ═══════════════════════════════════════════════════════════════════════════
# PONTE JAVASCRIPT -> ANDROID
#
# O login com o seletor nativo de contas do Google passa por uma classe anônima
# com @JavascriptInterface (`AndroidNativeGoogleAuth` em MainActivity). O R8 não
# tem como saber que ela é chamada — quem chama é uma string dentro do
# index.html. Sem estas regras, ligar o minify entrega um APK que compila,
# instala, abre... e o botão de entrar com o Google simplesmente não faz nada.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface
-keep class com.creativefootball.varzea.** { *; }

# Capacitor descobre plugins por reflexão (nome de classe vindo do JS).
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * extends com.getcapacitor.Plugin { *; }
-keep class org.apache.cordova.** { *; }

# Google Sign-In / Firebase: modelos serializados e callbacks por reflexão.
-keep class com.google.android.gms.auth.** { *; }
-keep class com.google.android.gms.common.** { *; }
-dontwarn com.google.android.gms.**

# Stack trace legível em crash de produção. Sem isto, um relatório de erro do
# jogo vem com nomes de uma letra e não serve para nada.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
