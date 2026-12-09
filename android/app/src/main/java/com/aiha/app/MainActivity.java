package com.aiha.app;

import com.getcapacitor.BridgeActivity;
import com.aiha.app.FloatingButtonPlugin;
import com.aiha.app.TimerPlugin;
import com.aiha.app.DeviceControlPlugin;
import com.aiha.app.NativeWebSocketPlugin;
import com.aiha.app.NativeAudioCapturePlugin;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.webkit.WebSettings;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends BridgeActivity {
    public static final AtomicBoolean pendingVoiceInput = new AtomicBoolean(false);
    private boolean showingCrashReport = false;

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
        markStage("before_superOnCreate");
        super.onCreate(savedInstanceState);
        markStage("after_superOnCreate");
        configureWebViewForMedia();
        checkVoiceIntent(getIntent());
        markStage("onCreate_done");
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
        // Always call super.onRestart() to satisfy Android's SuperNotCalledException check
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
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        checkVoiceIntent(intent);
    }

    private void checkVoiceIntent(Intent intent) {
        if (intent != null && "com.aiha.app.ACTION_VOICE_INPUT".equals(intent.getAction())) {
            pendingVoiceInput.set(true);
        }
    }
}
