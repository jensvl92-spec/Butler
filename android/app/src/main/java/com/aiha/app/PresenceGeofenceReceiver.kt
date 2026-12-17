package com.aiha.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent
import kotlin.concurrent.thread

/**
 * Hardware-Fused OS Geofence BroadcastReceiver.
 * Wakes cleanly even when Butler is closed or screen is off, checks anti-flap Wi-Fi fusion,
 * and pushes live presence directly to Home Assistant.
 */
class PresenceGeofenceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val appCtx = context.applicationContext
        if (!PresenceSyncHelper.isEnabled(appCtx)) return

        val event = GeofencingEvent.fromIntent(intent) ?: return
        if (event.hasError()) {
            Log.w("ButlerPresence", "GeofencingEvent error code: ${event.errorCode}")
            return
        }

        val transition = event.geofenceTransition
        val loc = event.triggeringLocation
        val pendingResult = goAsync()

        thread(name = "ButlerGeofenceSync") {
            try {
                when (transition) {
                    Geofence.GEOFENCE_TRANSITION_ENTER,
                    Geofence.GEOFENCE_TRANSITION_DWELL -> {
                        val reason = if (transition == Geofence.GEOFENCE_TRANSITION_ENTER) "geofence_enter" else "geofence_dwell"
                        PresenceSyncHelper.syncPresenceToHA(
                            context = appCtx,
                            locationName = "home",
                            reason = reason,
                            lat = loc?.latitude ?: PresenceSyncHelper.getHomeLat(appCtx),
                            lon = loc?.longitude ?: PresenceSyncHelper.getHomeLon(appCtx),
                            accuracy = loc?.accuracy,
                            force = transition == Geofence.GEOFENCE_TRANSITION_ENTER
                        )
                    }
                    Geofence.GEOFENCE_TRANSITION_EXIT -> {
                        // Anti-flap: if still connected to Home Wi-Fi, ignore GPS drift exit!
                        if (PresenceSyncHelper.isOnHomeWifi(appCtx)) {
                            Log.i("ButlerPresence", "Ignored geofence EXIT because still connected to Home Wi-Fi")
                        } else {
                            PresenceSyncHelper.syncPresenceToHA(
                                context = appCtx,
                                locationName = "not_home",
                                reason = "geofence_exit",
                                lat = loc?.latitude,
                                lon = loc?.longitude,
                                accuracy = loc?.accuracy,
                                force = true
                            )
                        }
                    }
                }
            } finally {
                pendingResult.finish()
            }
        }
    }
}
