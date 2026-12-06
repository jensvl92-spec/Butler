package com.aiha.app;

import com.getcapacitor.BridgeActivity;
import com.aiha.app.FloatingButtonPlugin;
import com.aiha.app.TimerPlugin;
import com.aiha.app.DeviceControlPlugin;
import com.aiha.app.NativeWebSocketPlugin;
import com.aiha.app.NativeAudioCapturePlugin;
import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebSettings;

public class MainActivity extends BridgeActivity {
    public static boolean pendingVoiceInput = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(FloatingButtonPlugin.class);
        registerPlugin(TimerPlugin.class);
        registerPlugin(DeviceControlPlugin.class);
        registerPlugin(NativeWebSocketPlugin.class);
        registerPlugin(NativeAudioCapturePlugin.class);
        super.onCreate(savedInstanceState);
        configureWebViewForMedia();
        checkVoiceIntent(getIntent());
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
        checkVoiceIntent(intent);
    }

    private void checkVoiceIntent(Intent intent) {
        if (intent != null && "com.aiha.app.ACTION_VOICE_INPUT".equals(intent.getAction())) {
            pendingVoiceInput = true;
        }
    }
}
