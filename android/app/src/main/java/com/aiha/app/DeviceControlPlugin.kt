package com.aiha.app

import android.app.SearchManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.AlarmClock
import android.provider.MediaStore
import android.provider.Settings
import android.view.WindowManager
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "DeviceControlPlugin")
class DeviceControlPlugin : Plugin() {

    @Volatile private var torchEnabled: Boolean = false
    @Volatile private var flashCameraId: String? = null
    private var torchCallback: CameraManager.TorchCallback? = null

    override fun load() {
        super.load()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val cm = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager ?: return
                flashCameraId = findFlashCameraId(cm)
                val cb = object : CameraManager.TorchCallback() {
                    override fun onTorchModeChanged(cameraId: String, enabled: Boolean) {
                        if (flashCameraId == null || cameraId == flashCameraId) {
                            torchEnabled = enabled
                        }
                    }
                }
                cm.registerTorchCallback(cb, Handler(Looper.getMainLooper()))
                torchCallback = cb
            } catch (_: Exception) {}
        }
    }

    override fun handleOnDestroy() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val cm = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
                torchCallback?.let { cm?.unregisterTorchCallback(it) }
                torchCallback = null
            } catch (_: Exception) {}
        }
        super.handleOnDestroy()
    }

    private fun startIntentSafely(intent: Intent) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val act = activity
        if (act != null && !act.isFinishing && !act.isDestroyed) {
            act.startActivity(intent)
        } else {
            context.startActivity(intent)
        }
    }

    private fun findFlashCameraId(cameraManager: CameraManager): String? {
        return try {
            for (id in cameraManager.cameraIdList) {
                val chars = cameraManager.getCameraCharacteristics(id)
                val hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
                val facing = chars.get(CameraCharacteristics.LENS_FACING)
                if (hasFlash && facing == CameraCharacteristics.LENS_FACING_BACK) {
                    return id
                }
            }
            for (id in cameraManager.cameraIdList) {
                val chars = cameraManager.getCameraCharacteristics(id)
                if (chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true) {
                    return id
                }
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    @PluginMethod
    fun setFlashlight(call: PluginCall) {
        val mode = (call.getString("mode") ?: "toggle").lowercase()
        val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
        if (cameraManager == null) {
            call.reject("CameraManager is niet beschikbaar op dit toestel.")
            return
        }

        val cameraId = flashCameraId ?: findFlashCameraId(cameraManager)?.also { flashCameraId = it }
        if (cameraId == null) {
            call.reject("Geen zaklamp/flitser gevonden op dit toestel.")
            return
        }

        val targetState = when (mode) {
            "on", "true", "aan" -> true
            "off", "false", "uit" -> false
            else -> !torchEnabled
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                cameraManager.setTorchMode(cameraId, targetState)
                torchEnabled = targetState
                val res = JSObject()
                res.put("enabled", torchEnabled)
                res.put("message", if (torchEnabled) "Zaklamp staat aan." else "Zaklamp staat uit.")
                call.resolve(res)
            } else {
                call.reject("Android 6.0 of hoger is vereist voor zaklampbediening.")
            }
        } catch (e: Exception) {
            call.reject("Kon zaklamp niet schakelen: ${e.message}")
        }
    }

    @PluginMethod
    fun setVolume(call: PluginCall) {
        val streamName = (call.getString("stream") ?: "media").lowercase()
        val percent = call.getInt("percent")
        val direction = (call.getString("direction") ?: "").lowercase()
        val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (audioManager == null) {
            call.reject("AudioManager niet beschikbaar.")
            return
        }

        val streamType = when (streamName) {
            "ring", "beltoon", "ringer" -> AudioManager.STREAM_RING
            "alarm", "wekker" -> AudioManager.STREAM_ALARM
            "notification", "melding" -> AudioManager.STREAM_NOTIFICATION
            "call", "bellen", "voice_call", "gesprek" -> AudioManager.STREAM_VOICE_CALL
            else -> AudioManager.STREAM_MUSIC
        }

        try {
            val maxVol = audioManager.getStreamMaxVolume(streamType)
            val currentVol = audioManager.getStreamVolume(streamType)
            val targetVol = when {
                percent != null -> {
                    val clamped = percent.coerceIn(0, 100)
                    Math.round((clamped / 100.0) * maxVol).toInt().coerceIn(0, maxVol)
                }
                direction == "up" || direction == "hoger" -> (currentVol + Math.max(1, maxVol / 5)).coerceAtMost(maxVol)
                direction == "down" || direction == "lager" -> (currentVol - Math.max(1, maxVol / 5)).coerceAtLeast(0)
                direction == "mute" || direction == "stil" -> 0
                else -> currentVol
            }

            audioManager.setStreamVolume(streamType, targetVol, AudioManager.FLAG_SHOW_UI)
            val newPct = if (maxVol > 0) Math.round((targetVol.toDouble() / maxVol) * 100).toInt() else 0
            val res = JSObject()
            res.put("stream", streamName)
            res.put("percent", newPct)
            res.put("volume", targetVol)
            res.put("maxVolume", maxVol)
            call.resolve(res)
        } catch (e: Exception) {
            call.reject("Kon volume niet aanpassen: ${e.message}")
        }
    }

    @PluginMethod
    fun setRingerMode(call: PluginCall) {
        val mode = (call.getString("mode") ?: "normal").lowercase()
        val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (audioManager == null) {
            call.reject("AudioManager niet beschikbaar.")
            return
        }

        try {
            val targetMode = when (mode) {
                "vibrate", "trillen" -> AudioManager.RINGER_MODE_VIBRATE
                "silent", "stil", "mute" -> AudioManager.RINGER_MODE_SILENT
                else -> AudioManager.RINGER_MODE_NORMAL
            }
            audioManager.ringerMode = targetMode
            val res = JSObject()
            res.put("mode", mode)
            call.resolve(res)
        } catch (se: SecurityException) {
            try {
                audioManager.ringerMode = AudioManager.RINGER_MODE_VIBRATE
                val res = JSObject()
                res.put("mode", "vibrate")
                res.put("note", "Toestel op trillen gezet (Niet Storen-machtiging vereist voor volledig stil).")
                call.resolve(res)
            } catch (e2: Exception) {
                call.reject("Geen machtiging voor Niet Storen / stil-modus: ${se.message}")
            }
        } catch (e: Exception) {
            call.reject("Kon geluidsmodus niet wijzigen: ${e.message}")
        }
    }

    @PluginMethod
    fun dialNumber(call: PluginCall) {
        val phone = (call.getString("phone") ?: "").trim()
        if (phone.isEmpty()) {
            call.reject("Geen telefoonnummer opgegeven.")
            return
        }
        try {
            val intent = Intent(Intent.ACTION_DIAL, Uri.parse("tel:${Uri.encode(phone)}"))
            startIntentSafely(intent)
            val res = JSObject()
            res.put("opened", true)
            res.put("phone", phone)
            call.resolve(res)
        } catch (e: Exception) {
            call.reject("Kon telefoon-app niet openen: ${e.message}")
        }
    }

    @PluginMethod
    fun openUri(call: PluginCall) {
        val rawUri = (call.getString("uri") ?: "").trim()
        val pkg = (call.getString("packageName") ?: "").trim()
        if (rawUri.isEmpty()) {
            call.reject("Geen URI opgegeven.")
            return
        }
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(rawUri)).apply {
                if (pkg.isNotEmpty()) setPackage(pkg)
            }
            startIntentSafely(intent)
            val res = JSObject()
            res.put("opened", true)
            res.put("uri", rawUri)
            call.resolve(res)
        } catch (e: Exception) {
            call.reject("Kon URI niet openen: ${e.message}")
        }
    }

    @PluginMethod
    fun sendSms(call: PluginCall) {
        val phone = (call.getString("phone") ?: "").trim()
        val body = (call.getString("message") ?: "").trim()
        if (phone.isEmpty()) {
            call.reject("Geen telefoonnummer opgegeven.")
            return
        }
        try {
            val intent = Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:${Uri.encode(phone)}")).apply {
                if (body.isNotEmpty()) putExtra("sms_body", body)
            }
            startIntentSafely(intent)
            val res = JSObject()
            res.put("opened", true)
            res.put("phone", phone)
            call.resolve(res)
        } catch (e: Exception) {
            call.reject("Kon SMS-app niet openen: ${e.message}")
        }
    }

    @PluginMethod
    fun openApp(call: PluginCall) {
        val appName = (call.getString("app") ?: "").lowercase().trim()
        val query = (call.getString("query") ?: "").trim()
        val rawVideoId = (call.getString("videoId") ?: "").trim()
        val pm = context.packageManager

        val packageMap = mapOf(
            "spotify" to "com.spotify.music",
            "youtube" to "com.google.android.youtube",
            "maps" to "com.google.android.apps.maps",
            "google maps" to "com.google.android.apps.maps",
            "whatsapp" to "com.whatsapp",
            "gmail" to "com.google.android.gm",
            "calendar" to "com.google.android.calendar",
            "agenda" to "com.google.android.calendar",
            "docs" to "com.google.android.apps.docs.editors.docs",
            "google docs" to "com.google.android.apps.docs.editors.docs",
            "sheets" to "com.google.android.apps.docs.editors.sheets",
            "google sheets" to "com.google.android.apps.docs.editors.sheets",
            "drive" to "com.google.android.apps.docs",
            "waze" to "com.waze"
        )

        try {
            if (appName == "settings" || appName == "instellingen") {
                startIntentSafely(Intent(Settings.ACTION_SETTINGS))
                call.resolve(JSObject().put("opened", true).put("app", "settings"))
                return
            }

            if (appName == "wifi" || appName == "wi-fi") {
                startIntentSafely(Intent(Settings.ACTION_WIFI_SETTINGS))
                call.resolve(JSObject().put("opened", true).put("app", "wifi"))
                return
            }

            if (appName == "bluetooth") {
                startIntentSafely(Intent(Settings.ACTION_BLUETOOTH_SETTINGS))
                call.resolve(JSObject().put("opened", true).put("app", "bluetooth"))
                return
            }

            if (appName == "clock" || appName == "klok") {
                startIntentSafely(Intent(AlarmClock.ACTION_SHOW_ALARMS))
                call.resolve(JSObject().put("opened", true).put("app", "clock"))
                return
            }

            if (appName == "camera") {
                startIntentSafely(Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA))
                call.resolve(JSObject().put("opened", true).put("app", "camera"))
                return
            }

            if (appName == "spotify" && query.isNotEmpty()) {
                var startedAutoPlay = false
                try {
                    val playIntent = Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).apply {
                        setPackage("com.spotify.music")
                        putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
                        putExtra(SearchManager.QUERY, query)
                    }
                    startIntentSafely(playIntent)
                    startedAutoPlay = true
                } catch (_: Exception) {
                    val uri = Uri.parse("spotify:search:${Uri.encode(query)}")
                    startIntentSafely(Intent(Intent.ACTION_VIEW, uri))
                }
                call.resolve(JSObject().put("opened", true).put("playing", startedAutoPlay).put("app", "spotify"))
                return
            }

            if (appName == "youtube" && (rawVideoId.isNotEmpty() || query.isNotEmpty())) {
                val regexMatch = Regex("(?:youtube\\.com/(?:watch\\?v=|shorts/|embed/)|youtu\\.be/)([a-zA-Z0-9_-]{11})").find(query)
                val effectiveVideoId = if (rawVideoId.isNotEmpty()) rawVideoId else (regexMatch?.groupValues?.getOrNull(1) ?: "")

                if (effectiveVideoId.isNotEmpty()) {
                    try {
                        val appIntent = Intent(Intent.ACTION_VIEW, Uri.parse("vnd.youtube:$effectiveVideoId")).apply {
                            setPackage("com.google.android.youtube")
                        }
                        startIntentSafely(appIntent)
                    } catch (_: Exception) {
                        startIntentSafely(Intent(Intent.ACTION_VIEW, Uri.parse("https://www.youtube.com/watch?v=$effectiveVideoId")))
                    }
                    call.resolve(JSObject().put("opened", true).put("playing", true).put("videoId", effectiveVideoId).put("app", "youtube"))
                    return
                }

                var startedAutoPlay = false
                try {
                    val playIntent = Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).apply {
                        setPackage("com.google.android.youtube")
                        putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
                        putExtra(SearchManager.QUERY, query)
                    }
                    startIntentSafely(playIntent)
                    startedAutoPlay = true
                } catch (_: Exception) {
                    val uri = Uri.parse("https://www.youtube.com/results?search_query=${Uri.encode(query)}")
                    startIntentSafely(Intent(Intent.ACTION_VIEW, uri))
                }
                call.resolve(JSObject().put("opened", true).put("playing", startedAutoPlay).put("app", "youtube"))
                return
            }

            val pkg = packageMap[appName] ?: appName
            val launchIntent = pm.getLaunchIntentForPackage(pkg)
            if (launchIntent != null) {
                startIntentSafely(launchIntent)
                call.resolve(JSObject().put("opened", true).put("app", appName))
            } else {
                call.reject("App '$appName' is niet geïnstalleerd op dit toestel.")
            }
        } catch (e: Exception) {
            call.reject("Kon app '$appName' niet openen: ${e.message}")
        }
    }

    @PluginMethod
    fun getBatteryStatus(call: PluginCall) {
        try {
            val ifilter = IntentFilter(Intent.ACTION_BATTERY_CHANGED)
            val batteryStatus = context.registerReceiver(null, ifilter)
            val level = batteryStatus?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = batteryStatus?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
            val status = batteryStatus?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
            val pct = if (level >= 0 && scale > 0) Math.round((level * 100.0) / scale).toInt() else -1
            val isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL

            val res = JSObject()
            res.put("percent", pct)
            res.put("isCharging", isCharging)
            call.resolve(res)
        } catch (e: Exception) {
            call.reject("Kon batterijstatus niet uitlezen: ${e.message}")
        }
    }

    @PluginMethod
    fun setKeepScreenOn(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) ?: false
        val act = activity ?: run {
            call.reject("Activity niet beschikbaar.")
            return
        }
        try {
            act.runOnUiThread {
                try {
                    if (act.isFinishing || act.isDestroyed) {
                        call.reject("Activity wordt afgesloten.")
                        return@runOnUiThread
                    }
                    if (enabled) {
                        act.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    } else {
                        act.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    }
                    val res = JSObject()
                    res.put("enabled", enabled)
                    call.resolve(res)
                } catch (e: Exception) {
                    call.reject("Kon schermstand niet aanpassen: ${e.message}")
                }
            }
        } catch (e: Exception) {
            call.reject("Kon schermstand niet aanpassen: ${e.message}")
        }
    }

    @PluginMethod
    fun isFirebaseInitialized(call: PluginCall) {
        var initialized = false
        try {
            val clazz = Class.forName("com.google.firebase.FirebaseApp")
            val getApps = clazz.getMethod("getApps", Context::class.java)
            val apps = getApps.invoke(null, context) as? List<*>
            initialized = apps != null && apps.isNotEmpty()
        } catch (_: Throwable) {
            initialized = false
        }
        val res = JSObject()
        res.put("initialized", initialized)
        call.resolve(res)
    }
}
