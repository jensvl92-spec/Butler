package com.aiha.app

import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import androidx.annotation.RequiresApi

/**
 * SOTA Android Quick Settings Tile ("Butler AI").
 *
 * Lives in the Android Quick Settings shade (next to Wi-Fi / Flashlight).
 * 0% background battery drain — 1 tap opens Butler immediately in Voice Listening mode!
 */
@RequiresApi(Build.VERSION_CODES.N)
class ButlerQuickTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        try {
            qsTile?.apply {
                state = Tile.STATE_INACTIVE
                label = "Butler AI"
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    subtitle = "Spraakcommando"
                }
                updateTile()
            }
        } catch (_: Exception) {}
    }

    override fun onClick() {
        super.onClick()
        val intent = Intent(this, MainActivity::class.java).apply {
            action = "com.aiha.app.ACTION_VOICE_INPUT"
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val pi = PendingIntent.getActivity(
                    this,
                    4041,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                startActivityAndCollapse(pi)
            } else {
                @Suppress("DEPRECATION")
                startActivityAndCollapse(intent)
            }
        } catch (_: Exception) {
            try {
                startActivity(intent)
            } catch (_: Exception) {}
        }
    }
}
