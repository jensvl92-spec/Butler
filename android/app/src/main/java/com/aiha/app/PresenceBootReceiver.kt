package com.aiha.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Re-registers Butler's hardware Geofence and instant Home Wi-Fi monitor after reboot or app update.
 */
class PresenceBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED || action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            val appCtx = context.applicationContext
            if (PresenceSyncHelper.isEnabled(appCtx)) {
                Log.i("ButlerPresence", "Restoring SOTA Presence geofence & Wi-Fi monitor after $action")
                PresenceSyncHelper.registerGeofence(appCtx)
                PresenceSyncHelper.startWifiMonitor(appCtx)
            }
        }
    }
}
