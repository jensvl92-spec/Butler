package com.aiha.app;

import com.getcapacitor.BridgeActivity;
import com.aiha.app.FloatingButtonPlugin;
import com.aiha.app.TimerPlugin;
import com.aiha.app.DeviceControlPlugin;
import com.aiha.app.NativeWebSocketPlugin;
import com.aiha.app.NativeAudioCapturePlugin;
import com.aiha.app.NotificationAssistantPlugin;
import com.aiha.app.ShareAndNfcPlugin;
import com.aiha.app.PresencePlugin;
import com.aiha.app.PresenceSyncHelper;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.SharedPreferences;
import android.nfc.NfcAdapter;
import android.os.Build;
import android.os.Bundle;
import android.webkit.WebSettings;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends BridgeActivity {
    public static final AtomicBoolean pendingVoiceInput = new AtomicBoolean(false);
    private boolean showingCrashReport = false;
    private NfcAdapter nfcAdapter = null;

    private void markStage(String stage) {
        try {
            getSharedPreferences(ButlerApplication.PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putString(ButlerApplication.KEY_LAST_STAGE, stage)
                .apply();
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SharedPreferences prefs = getSharedPreferences(ButlerApplication.PREFS_NAME, MODE_PRIVATE);
        String savedCrash = prefs.getString(ButlerApplication.KEY_LAST_CRASH, null);
        if (savedCrash != null && !savedCrash.trim().isEmpty()) {
            showingCrashReport = true;
            prefs.edit().remove(ButlerApplication.KEY_LAST_CRASH).commit();
            super.onCreate(savedInstanceState);
            Intent crashIntent = new Intent(this, CrashReportActivity.class);
            crashIntent.putExtra(CrashReportActivity.EXTRA_TRACE, savedCrash);
            startActivity(crashIntent);
            finish();
            return;
        }

        markStage("before_registerPlugins");
        registerPlugin(FloatingButtonPlugin.class);
        registerPlugin(TimerPlugin.class);
        registerPlugin(DeviceControlPlugin.class);
        registerPlugin(NativeWebSocketPlugin.class);
        registerPlugin(NativeAudioCapturePlugin.class);
        registerPlugin(NotificationAssistantPlugin.class);
        registerPlugin(ShareAndNfcPlugin.class);
        registerPlugin(PresencePlugin.class);
        markStage("before_superOnCreate");
        super.onCreate(savedInstanceState);
        markStage("after_superOnCreate");
        configureWebViewForMedia();
        if (PresenceSyncHelper.INSTANCE.isEnabled(this)) {
            PresenceSyncHelper.INSTANCE.startWifiMonitor(this);
            PresenceSyncHelper.INSTANCE.registerGeofence(this, null);
        }
        try {
            nfcAdapter = NfcAdapter.getDefaultAdapter(this);
        } catch (Exception ignored) {
        }
        handleIncomingIntents(getIntent());
        markStage("onCreate_done");
    }

    @Override
    public void onResume() {
        super.onResume();
        if (!showingCrashReport && nfcAdapter != null) {
            try {
                if (nfcAdapter.isEnabled()) {
                    Intent nfcIntent = new Intent(this, getClass()).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
                    int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                        ? PendingIntent.FLAG_MUTABLE
                        : 0;
                    PendingIntent pi = PendingIntent.getActivity(this, 0, nfcIntent, flags);
                    nfcAdapter.enableForegroundDispatch(this, pi, null, null);
                }
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    public void onPause() {
        if (!showingCrashReport && nfcAdapter != null) {
            try {
                nfcAdapter.disableForegroundDispatch(this);
            } catch (Exception ignored) {
            }
        }
        super.onPause();
    }

    @Override
    protected void load() {
        if (showingCrashReport) {
            return;
        }
        super.load();
    }

    @Override
    public void onSaveInstanceState(Bundle outState) {
        if (showingCrashReport || this.bridge == null) {
            super.onSaveInstanceState(outState);
            return;
        }
        super.onSaveInstanceState(outState);
    }

    @Override
    public void onRestart() {
        super.onRestart();
    }

    @Override
    public void onDetachedFromWindow() {
        if (showingCrashReport || this.bridge == null) {
            super.onDetachedFromWindow();
            return;
        }
        super.onDetachedFromWindow();
    }

    private void configureWebViewForMedia() {
        try {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                WebSettings settings = this.bridge.getWebView().getSettings();
                settings.setMediaPlaybackRequiresUserGesture(false);
                settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);

                // Automatically clear stale WebView disk cache whenever a new APK versionCode is installed
                SharedPreferences prefs = getSharedPreferences(ButlerApplication.PREFS_NAME, MODE_PRIVATE);
                int lastVersionCode = prefs.getInt("last_webview_version_code", -1);
                if (lastVersionCode != BuildConfig.VERSION_CODE) {
                    this.bridge.getWebView().clearCache(true);
                    prefs.edit().putInt("last_webview_version_code", BuildConfig.VERSION_CODE).apply();
                }
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntents(intent);
    }

    private void handleIncomingIntents(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if ("com.aiha.app.ACTION_VOICE_INPUT".equals(action) || Intent.ACTION_ASSIST.equals(action)) {
            pendingVoiceInput.set(true);
        }
        ShareAndNfcPlugin.handleIncomingIntent(this, intent);
    }
}
