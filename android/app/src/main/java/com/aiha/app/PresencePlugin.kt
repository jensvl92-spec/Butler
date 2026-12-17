package com.aiha.app

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.ActivityCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "PresencePlugin")
class PresencePlugin : Plugin() {

    private fun buildStatusObject(): JSObject {
        val ctx = context.applicationContext
        val obj = JSObject()
        obj.put("enabled", PresenceSyncHelper.isEnabled(ctx))
        obj.put("state", PresenceSyncHelper.getLastState(ctx))
        obj.put("entityId", "device_tracker.${PresenceSyncHelper.getDevId(ctx)}")
        obj.put("devId", PresenceSyncHelper.getDevId(ctx))
        obj.put("homeLat", PresenceSyncHelper.getHomeLat(ctx))
        obj.put("homeLon", PresenceSyncHelper.getHomeLon(ctx))
        obj.put("radiusMeters", PresenceSyncHelper.getRadiusMeters(ctx).toInt())
        obj.put("homeWifiSsid", PresenceSyncHelper.getHomeWifiSsid(ctx))
        obj.put("currentWifiSsid", PresenceSyncHelper.getCurrentWifiSsid(ctx))
        obj.put("isOnHomeWifi", PresenceSyncHelper.isOnHomeWifi(ctx))
        obj.put("fineLocationGranted", PresenceSyncHelper.hasFineLocationPermission(ctx))
        obj.put("backgroundLocationGranted", PresenceSyncHelper.hasBackgroundLocationPermission(ctx))
        obj.put("batteryUnrestricted", PresenceSyncHelper.isIgnoringBatteryOptimizations(ctx))
        obj.put("lastSyncMs", PresenceSyncHelper.getLastSyncMs(ctx))
        obj.put("lastReason", PresenceSyncHelper.getLastReason(ctx))
        obj.put("lastError", PresenceSyncHelper.getLastError(ctx))
        return obj
    }

    @PluginMethod
    fun getStatus(call: PluginCall) {
        call.resolve(buildStatusObject())
    }

    @PluginMethod
    fun configureAndStart(call: PluginCall) {
        val ctx = context.applicationContext
        val lat = call.getDouble("homeLat")
        val lon = call.getDouble("homeLon")
        val radius = call.getFloat("radiusMeters")
        val homeWifiSsid = call.getString("homeWifiSsid")
        val devId = call.getString("devId")
        val hostName = call.getString("hostName")
        val haUrl = call.getString("haUrl")
        val haFallbackUrl = call.getString("haFallbackUrl")
        val haToken = call.getString("haToken")
        val enable = call.getBoolean("enabled", true) ?: true

        PresenceSyncHelper.saveConfig(
            context = ctx,
            enabled = enable,
            homeLat = lat,
            homeLon = lon,
            radiusMeters = radius,
            homeWifiSsid = homeWifiSsid,
            devId = devId,
            hostName = hostName,
            haUrl = haUrl,
            haFallbackUrl = haFallbackUrl,
            haToken = haToken
        )

        if (!enable) {
            PresenceSyncHelper.unregisterGeofence(ctx)
            PresenceSyncHelper.stopWifiMonitor(ctx)
            call.resolve(buildStatusObject())
            return
        }

        // Auto-learn current Wi-Fi if empty and user didn't pass one
        if (PresenceSyncHelper.getHomeWifiSsid(ctx).isBlank()) {
            val curSsid = PresenceSyncHelper.getCurrentWifiSsid(ctx)
            if (curSsid.isNotBlank()) {
                PresenceSyncHelper.saveConfig(ctx, homeWifiSsid = curSsid)
            }
        }

        PresenceSyncHelper.startWifiMonitor(ctx)
        PresenceSyncHelper.registerGeofence(ctx) { geoOk, geoErr ->
            PresenceSyncHelper.evaluateAndSyncNow(ctx, "configure_start") { syncOk, state, syncErr ->
                val res = buildStatusObject()
                res.put("geofenceRegistered", geoOk)
                if (geoErr != null) res.put("geofenceWarning", geoErr)
                res.put("syncSuccess", syncOk)
                res.put("state", state)
                if (syncErr != null) res.put("syncError", syncErr)
                call.resolve(res)
            }
        }
    }

    @PluginMethod
    fun updateCredentialsOnly(call: PluginCall) {
        val ctx = context.applicationContext
        PresenceSyncHelper.saveConfig(
            context = ctx,
            homeLat = call.getDouble("homeLat"),
            homeLon = call.getDouble("homeLon"),
            haUrl = call.getString("haUrl"),
            haFallbackUrl = call.getString("haFallbackUrl"),
            haToken = call.getString("haToken")
        )
        if (PresenceSyncHelper.isEnabled(ctx)) {
            PresenceSyncHelper.startWifiMonitor(ctx)
            PresenceSyncHelper.registerGeofence(ctx)
        }
        call.resolve(buildStatusObject())
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        val ctx = context.applicationContext
        PresenceSyncHelper.saveConfig(ctx, enabled = false)
        PresenceSyncHelper.unregisterGeofence(ctx)
        PresenceSyncHelper.stopWifiMonitor(ctx)
        call.resolve(buildStatusObject())
    }

    @PluginMethod
    fun learnCurrentWifiAsHome(call: PluginCall) {
        val ctx = context.applicationContext
        val ssid = PresenceSyncHelper.getCurrentWifiSsid(ctx)
        if (ssid.isBlank()) {
            call.reject("Geen actief Wi-Fi netwerk gedetecteerd (controleer of Wi-Fi én Locatie aan staan).")
            return
        }
        PresenceSyncHelper.saveConfig(ctx, homeWifiSsid = ssid)
        val res = buildStatusObject()
        res.put("learnedSsid", ssid)
        call.resolve(res)
    }

    @PluginMethod
    fun syncNow(call: PluginCall) {
        val ctx = context.applicationContext
        PresenceSyncHelper.evaluateAndSyncNow(ctx, "manual_sync") { ok, state, err ->
            val res = buildStatusObject()
            res.put("syncSuccess", ok)
            res.put("state", state)
            if (err != null) res.put("syncError", err)
            call.resolve(res)
        }
    }

    @PluginMethod
    fun requestLocationPermissions(call: PluginCall) {
        val act = activity
        if (act == null) {
            call.reject("Geen actieve Activity")
            return
        }
        if (!PresenceSyncHelper.hasFineLocationPermission(context)) {
            ActivityCompat.requestPermissions(
                act,
                arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                9101
            )
            call.resolve(buildStatusObject())
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && !PresenceSyncHelper.hasBackgroundLocationPermission(context)) {
            // Android 11+ opens App Location Settings directly for "Allow all the time"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                try {
                    val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                        data = Uri.fromParts("package", context.packageName, null)
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(intent)
                } catch (_: Exception) {
                }
            } else {
                ActivityCompat.requestPermissions(
                    act,
                    arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION),
                    9102
                )
            }
        }
        call.resolve(buildStatusObject())
    }

    @PluginMethod
    fun requestBatteryExemption(call: PluginCall) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:${context.packageName}")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(intent)
            }
            call.resolve(buildStatusObject())
        } catch (e: Exception) {
            call.reject(e.message ?: "Kon batterij-instellingen niet openen")
        }
    }
}
