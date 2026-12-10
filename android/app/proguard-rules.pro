# =============================================================================
# Butler Android R8 / ProGuard Rules (Production Release Hardening)
# =============================================================================

# Preserve readable file names & line numbers for Firebase Crashlytics stack traces
-keepattributes SourceFile,LineNumberTable,*Annotation*,Signature,InnerClasses,EnclosingMethod

# Keep all Capacitor core & plugin bridge annotations/methods (invoked via reflection)
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
    @android.webkit.JavascriptInterface <methods>;
}

# Keep all Butler native Kotlin/Java plugins, services, widgets & activities
-keep class com.aiha.app.** { *; }

# Keep Firebase Messaging, Crashlytics & App Check Play Integrity classes
-keep class com.google.firebase.** { *; }
-keep class com.google.android.play.core.** { *; }
-dontwarn com.google.firebase.**

# OkHttp / WebSocket / Kotlin reflection safety
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
