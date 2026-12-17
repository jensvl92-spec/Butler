package com.aiha.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.Location
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiInfo
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.util.Log
import androidx.core.content.ContextCompat
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread
import kotlin.math.*

/**
 * SOTA Multi-Signal Presence Fusion Engine (Hardware Geofence + Instant Home Wi-Fi + Dual-URL HA Sync)
 *
 * - Instant Arrival (<1-2s): Triggered by EITHER Hardware Geofence ENTER OR Home Wi-Fi connect.
 * - Anti-Flap Departure (Zero 3 AM false triggers): Geofence EXIT only fires when NOT on Home Wi-Fi;
 *   Wi-Fi disconnect only triggers departure when GPS confirms distance > max(radius, 140m).
 * - Dual-URL Failover: Tries primary HA URL first, then fallback URL (e.g. Local Wi-Fi + Tailscale)
 *   so both arrival and departure always reach Home Assistant reliably.
 */
object PresenceSyncHelper {
    private const val TAG = "ButlerPresence"
    private const val PREFS = "ButlerPresence"
    private const val CAPACITOR_PREFS = "CapacitorStorage"

    private const val KEY_ENABLED = "enabled"
    private const val KEY_HOME_LAT = "home_lat"
    private const val KEY_HOME_LON = "home_lon"
    private const val KEY_RADIUS_M = "radius_m"
    private const val KEY_HOME_SSID = "home_wifi_ssid"
    private const val KEY_DEV_ID = "dev_id"
    private const val KEY_HOST_NAME = "host_name"
    private const val KEY_HA_URL = "ha_url"
    private const val KEY_HA_FALLBACK_URL = "ha_fallback_url"
    private const val KEY_HA_TOKEN = "ha_token"
    private const val KEY_LAST_STATE = "last_state"
    private const val KEY_LAST_SYNC_MS = "last_sync_ms"
    private const val KEY_LAST_REASON = "last_reason"
    private const val KEY_LAST_ERROR = "last_error"

    private const val GEOFENCE_ID = "butler_home_geofence"
    private const val GEOFENCE_REQUEST_CODE = 44109

    @Volatile
    private var wifiCallback: ConnectivityManager.NetworkCallback? = null

    fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun isEnabled(context: Context): Boolean = prefs(context).getBoolean(KEY_ENABLED, false)

    fun saveConfig(
        context: Context,
        enabled: Boolean? = null,
        homeLat: Double? = null,
        homeLon: Double? = null,
        radiusMeters: Float? = null,
        homeWifiSsid: String? = null,
        devId: String? = null,
        hostName: String? = null,
        haUrl: String? = null,
        haFallbackUrl: String? = null,
        haToken: String? = null
    ) {
        val ed = prefs(context).edit()
        if (enabled != null) ed.putBoolean(KEY_ENABLED, enabled)
        if (homeLat != null && homeLat.isFinite()) ed.putString(KEY_HOME_LAT, homeLat.toString())
        if (homeLon != null && homeLon.isFinite()) ed.putString(KEY_HOME_LON, homeLon.toString())
        if (radiusMeters != null && radiusMeters.isFinite()) {
            ed.putFloat(KEY_RADIUS_M, radiusMeters.coerceIn(60f, 500f))
        }
        if (homeWifiSsid != null) ed.putString(KEY_HOME_SSID, homeWifiSsid.trim())
        if (devId != null && devId.isNotBlank()) {
            val clean = devId.trim().lowercase().replace(Regex("[^a-z0-9_]"), "_")
            ed.putString(KEY_DEV_ID, clean)
        }
        if (hostName != null && hostName.isNotBlank()) ed.putString(KEY_HOST_NAME, hostName.trim())
        if (haUrl != null) ed.putString(KEY_HA_URL, haUrl.trim().trimEnd('/'))
        if (haFallbackUrl != null) ed.putString(KEY_HA_FALLBACK_URL, haFallbackUrl.trim().trimEnd('/'))
        if (haToken != null && haToken.isNotBlank()) ed.putString(KEY_HA_TOKEN, haToken.trim())
        ed.apply()
    }

    fun getHomeLat(context: Context): Double? = prefs(context).getString(KEY_HOME_LAT, null)?.toDoubleOrNull()
    fun getHomeLon(context: Context): Double? = prefs(context).getString(KEY_HOME_LON, null)?.toDoubleOrNull()
    fun getRadiusMeters(context: Context): Float = prefs(context).getFloat(KEY_RADIUS_M, 120f).coerceIn(60f, 500f)
    fun getHomeWifiSsid(context: Context): String = prefs(context).getString(KEY_HOME_SSID, "") ?: ""
    fun getDevId(context: Context): String = prefs(context).getString(KEY_DEV_ID, "butler_phone") ?: "butler_phone"
    fun getHostName(context: Context): String = prefs(context).getString(KEY_HOST_NAME, "Butler Phone") ?: "Butler Phone"
    fun getLastState(context: Context): String = prefs(context).getString(KEY_LAST_STATE, "unknown") ?: "unknown"
    fun getLastSyncMs(context: Context): Long = prefs(context).getLong(KEY_LAST_SYNC_MS, 0L)
    fun getLastReason(context: Context): String = prefs(context).getString(KEY_LAST_REASON, "") ?: ""
    fun getLastError(context: Context): String = prefs(context).getString(KEY_LAST_ERROR, "") ?: ""

    fun hasFineLocationPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasBackgroundLocationPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return hasFineLocationPermission(context)
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED
    }

    fun isIgnoringBatteryOptimizations(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return true
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    private fun resolveHACredentials(context: Context): Triple<String, String, String> {
        val p = prefs(context)
        val cap = context.applicationContext.getSharedPreferences(CAPACITOR_PREFS, Context.MODE_PRIVATE)
        val primary = (p.getString(KEY_HA_URL, null) ?: cap.getString("ButlerWidget.ha_url", "") ?: "").trim().trimEnd('/')
        val fallback = (p.getString(KEY_HA_FALLBACK_URL, null) ?: "").trim().trimEnd('/')
        val token = (p.getString(KEY_HA_TOKEN, null) ?: cap.getString("ButlerWidget.ha_token", "") ?: "").trim()
        return Triple(primary, fallback, token)
    }

    @SuppressLint("MissingPermission")
    fun getCurrentWifiSsid(context: Context): String {
        try {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val activeNet = cm?.activeNetwork
            val caps = if (activeNet != null) cm.getNetworkCapabilities(activeNet) else null
            if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val info = caps.transportInfo as? WifiInfo
                    val cleaned = cleanSsid(info?.ssid)
                    if (cleaned.isNotEmpty()) return cleaned
                }
            }
            @Suppress("DEPRECATION")
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            @Suppress("DEPRECATION")
            val info = wm?.connectionInfo
            val cleaned = cleanSsid(info?.ssid)
            if (cleaned.isNotEmpty()) return cleaned
        } catch (e: Exception) {
            Log.w(TAG, "SSID read warning: ${e.message}")
        }
        return ""
    }

    private fun cleanSsid(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val trimmed = raw.trim().removePrefix("\"").removeSuffix("\"").trim()
        if (trimmed.equals("<unknown ssid>", ignoreCase = true) || trimmed == "0x") return ""
        return trimmed
    }

    fun isOnHomeWifi(context: Context): Boolean {
        val homeSsid = getHomeWifiSsid(context)
        if (homeSsid.isBlank()) return false
        val current = getCurrentWifiSsid(context)
        return current.isNotBlank() && current.equals(homeSsid, ignoreCase = true)
    }

    fun distanceMeters(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
        val r = 6371000.0
        val dLat = Math.toRadians(lat2 - lat1)
        val dLon = Math.toRadians(lon2 - lon1)
        val a = sin(dLat / 2).pow(2.0) +
            cos(Math.toRadians(lat1)) * cos(Math.toRadians(lat2)) * sin(dLon / 2).pow(2.0)
        return 2.0 * r * asin(min(1.0, sqrt(a)))
    }

    private fun getGeofencePendingIntent(context: Context): PendingIntent {
        val intent = Intent(context.applicationContext, PresenceGeofenceReceiver::class.java)
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        return PendingIntent.getBroadcast(context.applicationContext, GEOFENCE_REQUEST_CODE, intent, flags)
    }

    @SuppressLint("MissingPermission")
    fun registerGeofence(context: Context, onComplete: ((Boolean, String?) -> Unit)? = null) {
        val lat = getHomeLat(context)
        val lon = getHomeLon(context)
        if (lat == null || lon == null) {
            onComplete?.invoke(false, "Geen thuiscoördinaten (zone.home) ingesteld")
            return
        }
        if (!hasFineLocationPermission(context)) {
            onComplete?.invoke(false, "Locatietoestemming ontbreekt")
            return
        }

        val radius = getRadiusMeters(context)
        val geofence = Geofence.Builder()
            .setRequestId(GEOFENCE_ID)
            .setCircularRegion(lat, lon, radius)
            .setExpirationDuration(Geofence.NEVER_EXPIRE)
            .setTransitionTypes(
                Geofence.GEOFENCE_TRANSITION_ENTER or
                    Geofence.GEOFENCE_TRANSITION_EXIT or
                    Geofence.GEOFENCE_TRANSITION_DWELL
            )
            .setLoiteringDelay(15_000)
            .build()

        val request = GeofencingRequest.Builder()
            .setInitialTrigger(GeofencingRequest.INITIAL_TRIGGER_ENTER)
            .addGeofence(geofence)
            .build()

        val client = LocationServices.getGeofencingClient(context.applicationContext)
        val pi = getGeofencePendingIntent(context)
        client.removeGeofences(pi).addOnCompleteListener {
            client.addGeofences(request, pi)
                .addOnSuccessListener {
                    Log.i(TAG, "Hardware geofence registered ($lat, $lon, r=${radius}m)")
                    onComplete?.invoke(true, null)
                }
                .addOnFailureListener { err ->
                    Log.e(TAG, "Geofence register failed: ${err.message}")
                    onComplete?.invoke(false, err.message ?: "Geofence registratie mislukt")
                }
        }
    }

    fun unregisterGeofence(context: Context) {
        try {
            val client = LocationServices.getGeofencingClient(context.applicationContext)
            client.removeGeofences(getGeofencePendingIntent(context))
            Log.i(TAG, "Geofence unregistered")
        } catch (e: Exception) {
            Log.w(TAG, "Unregister geofence warning: ${e.message}")
        }
    }

    fun startWifiMonitor(context: Context) {
        val appCtx = context.applicationContext
        if (wifiCallback != null) return
        val cm = appCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val req = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .build()

        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                evaluateWifiConnected(appCtx)
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                evaluateWifiConnected(appCtx)
            }

            override fun onLost(network: Network) {
                if (!isEnabled(appCtx)) return
                // Anti-flap: NEVER immediately set not_home on Wi-Fi drop (e.g. 3 AM phone sleep!).
                // Verify with a fast balanced-power GPS check if we actually left the home geofence.
                verifyDepartureViaGps(appCtx, "wifi_lost_gps_check")
            }
        }
        try {
            cm.registerNetworkCallback(req, cb)
            wifiCallback = cb
            Log.i(TAG, "Instant Home Wi-Fi monitor started")
        } catch (e: Exception) {
            Log.w(TAG, "Wi-Fi monitor register failed: ${e.message}")
        }
    }

    fun stopWifiMonitor(context: Context) {
        val cb = wifiCallback ?: return
        wifiCallback = null
        try {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            cm?.unregisterNetworkCallback(cb)
        } catch (_: Exception) {
        }
    }

    private fun evaluateWifiConnected(context: Context) {
        if (!isEnabled(context)) return
        if (isOnHomeWifi(context)) {
            val prev = getLastState(context)
            if (prev != "home") {
                Log.i(TAG, "Instant Home Wi-Fi arrival detected (${getCurrentWifiSsid(context)})!")
                thread(name = "ButlerWifiArrivalSync") {
                    syncPresenceToHA(
                        context = context,
                        locationName = "home",
                        reason = "wifi_instant_arrival",
                        lat = getHomeLat(context),
                        lon = getHomeLon(context),
                        accuracy = 15f,
                        force = true
                    )
                }
            }
        }
    }

    @SuppressLint("MissingPermission")
    fun verifyDepartureViaGps(context: Context, reason: String) {
        if (!isEnabled(context) || !hasFineLocationPermission(context)) return
        val homeLat = getHomeLat(context) ?: return
        val homeLon = getHomeLon(context) ?: return
        val threshold = max(getRadiusMeters(context).toDouble(), 140.0)
        try {
            val fused = LocationServices.getFusedLocationProviderClient(context.applicationContext)
            val cts = CancellationTokenSource()
            fused.getCurrentLocation(Priority.PRIORITY_BALANCED_POWER_ACCURACY, cts.token)
                .addOnSuccessListener { loc: Location? ->
                    if (loc == null) return@addOnSuccessListener
                    val dist = distanceMeters(homeLat, homeLon, loc.latitude, loc.longitude)
                    val stillHomeWifi = isOnHomeWifi(context)
                    if (!stillHomeWifi && dist > threshold && loc.accuracy < 150f) {
                        thread(name = "ButlerGpsDepartureSync") {
                            syncPresenceToHA(
                                context = context,
                                locationName = "not_home",
                                reason = reason,
                                lat = loc.latitude,
                                lon = loc.longitude,
                                accuracy = loc.accuracy,
                                force = false
                            )
                        }
                    }
                }
        } catch (e: Exception) {
            Log.w(TAG, "GPS departure verify warning: ${e.message}")
        }
    }

    @SuppressLint("MissingPermission")
    fun evaluateAndSyncNow(context: Context, reason: String = "manual_sync", onResult: ((Boolean, String, String?) -> Unit)? = null) {
        val appCtx = context.applicationContext
        val homeLat = getHomeLat(appCtx)
        val homeLon = getHomeLon(appCtx)
        val radius = getRadiusMeters(appCtx).toDouble()

        // Fast-path: already connected to Home Wi-Fi -> unmistakably home!
        if (isOnHomeWifi(appCtx)) {
            thread(name = "ButlerManualSyncWifi") {
                val (ok, err) = syncPresenceToHA(appCtx, "home", "${reason}_wifi", homeLat, homeLon, 15f, force = true)
                onResult?.invoke(ok, "home", err)
            }
            return
        }

        if (hasFineLocationPermission(appCtx) && homeLat != null && homeLon != null) {
            try {
                val fused = LocationServices.getFusedLocationProviderClient(appCtx)
                val cts = CancellationTokenSource()
                fused.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, cts.token)
                    .addOnSuccessListener { loc: Location? ->
                        thread(name = "ButlerManualSyncGps") {
                            if (loc != null) {
                                val dist = distanceMeters(homeLat, homeLon, loc.latitude, loc.longitude)
                                val state = if (dist <= max(radius, 120.0)) "home" else "not_home"
                                val (ok, err) = syncPresenceToHA(appCtx, state, "${reason}_gps", loc.latitude, loc.longitude, loc.accuracy, force = true)
                                onResult?.invoke(ok, state, err)
                            } else {
                                val fallbackState = if (getLastState(appCtx) == "home") "home" else "not_home"
                                val (ok, err) = syncPresenceToHA(appCtx, fallbackState, "${reason}_cached", homeLat, homeLon, null, force = true)
                                onResult?.invoke(ok, fallbackState, err)
                            }
                        }
                    }
                    .addOnFailureListener {
                        thread(name = "ButlerManualSyncFallback") {
                            val fallbackState = if (getLastState(appCtx) == "home") "home" else "not_home"
                            val (ok, err) = syncPresenceToHA(appCtx, fallbackState, "${reason}_fallback", homeLat, homeLon, null, force = true)
                            onResult?.invoke(ok, fallbackState, err)
                        }
                    }
                return
            } catch (_: Exception) {
            }
        }

        thread(name = "ButlerManualSyncDirect") {
            val state = if (isOnHomeWifi(appCtx)) "home" else (if (getLastState(appCtx) == "home") "home" else "not_home")
            val (ok, err) = syncPresenceToHA(appCtx, state, reason, homeLat, homeLon, null, force = true)
            onResult?.invoke(ok, state, err)
        }
    }

    private fun readBatteryPercent(context: Context): Int? {
        return try {
            val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
            if (level >= 0 && scale > 0) ((level * 100) / scale) else null
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Pushes live presence to Home Assistant via `device_tracker.see` AND fires `butler_presence_changed`.
     * Automatically tries primary URL first, then fallback URL (e.g. Local Wi-Fi + Tailscale).
     */
    fun syncPresenceToHA(
        context: Context,
        locationName: String,
        reason: String,
        lat: Double? = null,
        lon: Double? = null,
        accuracy: Float? = null,
        force: Boolean = false
    ): Pair<Boolean, String?> {
        val prevState = getLastState(context)
        val now = System.currentTimeMillis()
        val lastSync = getLastSyncMs(context)

        // Debounce duplicate same-state pushes within 20s unless forced
        if (!force && prevState == locationName && (now - lastSync) < 20_000L) {
            return Pair(true, null)
        }

        val (primaryUrl, fallbackUrl, token) = resolveHACredentials(context)
        val urls = listOf(primaryUrl, fallbackUrl).filter { it.isNotBlank() }.distinct()
        if (urls.isEmpty() || token.isBlank()) {
            val msg = "Geen Home Assistant URL of token opgeslagen"
            prefs(context).edit().putString(KEY_LAST_ERROR, msg).apply()
            return Pair(false, msg)
        }

        val devId = getDevId(context)
        val hostName = getHostName(context)
        val battery = readBatteryPercent(context)

        val seePayload = JSONObject().apply {
            put("dev_id", devId)
            put("host_name", hostName)
            put("location_name", locationName)
            if (lat != null && lon != null && lat.isFinite() && lon.isFinite()) {
                put("gps", JSONArray().put(lat).put(lon))
            }
            if (accuracy != null && accuracy.isFinite()) {
                put("gps_accuracy", accuracy.toInt().coerceAtLeast(1))
            }
            if (battery != null) {
                put("battery", battery)
            }
        }

        val homeLat = getHomeLat(context)
        val homeLon = getHomeLon(context)
        val distM = if (homeLat != null && homeLon != null && lat != null && lon != null) {
            distanceMeters(homeLat, homeLon, lat, lon).roundToInt()
        } else null

        val eventPayload = JSONObject().apply {
            put("entity_id", "device_tracker.$devId")
            put("state", locationName)
            put("previous_state", prevState)
            put("reason", reason)
            put("wifi_ssid", getCurrentWifiSsid(context))
            if (distM != null) put("distance_m", distM)
            put("timestamp", now)
        }

        var lastErr: String? = null
        for (base in urls) {
            val ok = postJson("$base/api/services/device_tracker/see", token, seePayload.toString())
            if (ok.first) {
                // Fire auxiliary custom event (best-effort)
                postJson("$base/api/events/butler_presence_changed", token, eventPayload.toString())
                prefs(context).edit()
                    .putString(KEY_LAST_STATE, locationName)
                    .putLong(KEY_LAST_SYNC_MS, now)
                    .putString(KEY_LAST_REASON, reason)
                    .putString(KEY_LAST_ERROR, "")
                    .apply()
                Log.i(TAG, "✅ Synced device_tracker.$devId -> $locationName ($reason) via $base")
                return Pair(true, null)
            } else {
                lastErr = ok.second
                Log.w(TAG, "Sync failed via $base: $lastErr")
            }
        }

        prefs(context).edit().putString(KEY_LAST_ERROR, lastErr ?: "Onbekende netwerkfout").apply()
        return Pair(false, lastErr)
    }

    private fun postJson(urlStr: String, token: String, body: String): Pair<Boolean, String?> {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 6000
                readTimeout = 6000
                doOutput = true
                setRequestProperty("Authorization", "Bearer $token")
                setRequestProperty("Content-Type", "application/json")
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(body) }
            val code = conn.responseCode
            if (code in 200..299) {
                Pair(true, null)
            } else {
                Pair(false, "HTTP $code")
            }
        } catch (e: Exception) {
            Pair(false, e.message ?: "Verbindingsfout")
        } finally {
            try { conn?.disconnect() } catch (_: Exception) {}
        }
    }
}
