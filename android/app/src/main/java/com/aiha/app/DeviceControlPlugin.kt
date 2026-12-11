package com.aiha.app

import android.app.NotificationManager
import android.app.SearchManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.nfc.NfcAdapter
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.AlarmClock
import android.provider.MediaStore
import android.provider.Settings
import android.view.KeyEvent
import android.view.WindowManager
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import java.text.Normalizer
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

            if (appName == "waze" && query.isNotEmpty()) {
                val isCoords = Regex("^-?\\d+(?:\\.\\d+)?,\\s*-?\\d+(?:\\.\\d+)?$").matches(query)
                val cleanCoords = query.replace(" ", "")
                val wazeSchemeUri = if (isCoords) {
                    "waze://?ll=$cleanCoords&navigate=yes"
                } else {
                    "waze://?q=${Uri.encode(query)}&navigate=yes"
                }
                val wazeWebUri = if (isCoords) {
                    "https://waze.com/ul?ll=$cleanCoords&navigate=yes"
                } else {
                    "https://waze.com/ul?q=${Uri.encode(query)}&navigate=yes"
                }
                val startedNav = try {
                    val wazeIntent = Intent(Intent.ACTION_VIEW, Uri.parse(wazeSchemeUri)).apply {
                        setPackage("com.waze")
                    }
                    startIntentSafely(wazeIntent)
                    true
                } catch (_: Exception) {
                    try {
                        val ulIntent = Intent(Intent.ACTION_VIEW, Uri.parse(wazeWebUri)).apply {
                            setPackage("com.waze")
                        }
                        startIntentSafely(ulIntent)
                        true
                    } catch (_: Exception) {
                        startIntentSafely(Intent(Intent.ACTION_VIEW, Uri.parse(wazeWebUri)))
                        true
                    }
                }
                call.resolve(
                    JSObject()
                        .put("opened", true)
                        .put("navigating", startedNav)
                        .put("app", "waze")
                        .put("query", query)
                )
                return
            }

            if ((appName == "maps" || appName == "google maps") && query.isNotEmpty()) {
                val navUri = "google.navigation:q=${Uri.encode(query)}&mode=d"
                val webUri = "https://www.google.com/maps/dir/?api=1&destination=${Uri.encode(query)}&travelmode=driving"
                try {
                    val mapsIntent = Intent(Intent.ACTION_VIEW, Uri.parse(navUri)).apply {
                        setPackage("com.google.android.apps.maps")
                    }
                    startIntentSafely(mapsIntent)
                } catch (_: Exception) {
                    startIntentSafely(Intent(Intent.ACTION_VIEW, Uri.parse(webUri)))
                }
                call.resolve(
                    JSObject()
                        .put("opened", true)
                        .put("navigating", true)
                        .put("app", "google_maps")
                        .put("query", query)
                )
                return
            }

            val pkg = packageMap[appName] ?: appName
            val launchIntent = pm.getLaunchIntentForPackage(pkg)
            if (launchIntent != null) {
                startIntentSafely(launchIntent)
                call.resolve(JSObject().put("opened", true).put("app", appName))
                return
            }

            // Dynamic fuzzy resolution across ALL installed launcher apps on the phone!
            val dynamicMatch = resolveInstalledAppByName(appName)
            if (dynamicMatch != null) {
                val dynIntent = pm.getLaunchIntentForPackage(dynamicMatch.second)
                if (dynIntent != null) {
                    startIntentSafely(dynIntent)
                    call.resolve(
                        JSObject()
                            .put("opened", true)
                            .put("app", dynamicMatch.first)
                            .put("packageName", dynamicMatch.second)
                    )
                    return
                }
            }

            call.reject("App '$appName' is niet geïnstalleerd op dit toestel.")
        } catch (e: Exception) {
            call.reject("Kon app '$appName' niet openen: ${e.message}")
        }
    }

    private fun normalizeLabel(raw: String): String {
        return Normalizer.normalize(raw, Normalizer.Form.NFD)
            .replace(Regex("[\\p{InCombiningDiacriticalMarks}]"), "")
            .lowercase()
            .replace(Regex("[^a-z0-9]"), "")
    }

    private fun getAllLauncherApps(): List<Pair<String, String>> {
        val pm = context.packageManager
        val mainIntent = Intent(Intent.ACTION_MAIN, null).apply {
            addCategory(Intent.CATEGORY_LAUNCHER)
        }
        val resolved = try {
            pm.queryIntentActivities(mainIntent, 0)
        } catch (_: Exception) {
            emptyList()
        }
        val seen = LinkedHashMap<String, String>()
        for (ri in resolved) {
            val pkg = ri.activityInfo?.packageName ?: continue
            if (pkg == context.packageName) continue
            val label = ri.loadLabel(pm)?.toString()?.trim()?.takeIf { it.isNotEmpty() } ?: pkg
            if (!seen.containsKey(pkg)) {
                seen[pkg] = label
            }
        }
        return seen.entries.map { Pair(it.value, it.key) }.sortedBy { it.first.lowercase() }
    }

    private fun resolveInstalledAppByName(query: String): Pair<String, String>? {
        val qLower = query.trim().lowercase()
        val qNorm = normalizeLabel(query)
        if (qNorm.isEmpty()) return null
        val apps = getAllLauncherApps()
        return apps.firstOrNull { it.first.lowercase() == qLower }
            ?: apps.firstOrNull { normalizeLabel(it.first) == qNorm }
            ?: apps.firstOrNull { it.first.lowercase().startsWith(qLower) }
            ?: apps.firstOrNull { normalizeLabel(it.first).startsWith(qNorm) }
            ?: apps.firstOrNull { it.first.lowercase().contains(qLower) || normalizeLabel(it.first).contains(qNorm) }
            ?: apps.firstOrNull { it.second.lowercase().contains(qLower) }
    }

    @PluginMethod
    fun listInstalledApps(call: PluginCall) {
        val query = (call.getString("query") ?: "").trim().lowercase()
        val qNorm = normalizeLabel(query)
        val apps = getAllLauncherApps().filter { (label, pkg) ->
            if (query.isEmpty()) true
            else label.lowercase().contains(query) || normalizeLabel(label).contains(qNorm) || pkg.lowercase().contains(query)
        }.take(60)
        val arr = JSArray()
        for ((label, pkg) in apps) {
            arr.put(JSObject().put("name", label).put("packageName", pkg))
        }
        call.resolve(JSObject().put("count", arr.length()).put("apps", arr))
    }

    @PluginMethod
    fun controlMediaPlayback(call: PluginCall) {
        val cmd = (call.getString("command") ?: "play_pause").lowercase().trim()
        val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (audioManager == null) {
            call.reject("AudioManager niet beschikbaar.")
            return
        }
        val keyCode = when (cmd) {
            "play", "afspelen", "hervatten" -> KeyEvent.KEYCODE_MEDIA_PLAY
            "pause", "pauze", "pauzeer" -> KeyEvent.KEYCODE_MEDIA_PAUSE
            "next", "volgende", "skip" -> KeyEvent.KEYCODE_MEDIA_NEXT
            "previous", "prev", "vorige" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
            "stop" -> KeyEvent.KEYCODE_MEDIA_STOP
            else -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
        }
        try {
            val now = SystemClock.uptimeMillis()
            audioManager.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0))
            audioManager.dispatchMediaKeyEvent(KeyEvent(now, now + 20, KeyEvent.ACTION_UP, keyCode, 0))
            call.resolve(JSObject().put("success", true).put("command", cmd))
        } catch (e: Exception) {
            call.reject("Kon media niet bedienen: ${e.message}")
        }
    }

    @PluginMethod
    fun hasDndAccess(call: PluginCall) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            nm?.isNotificationPolicyAccessGranted == true
        } else true
        call.resolve(JSObject().put("granted", granted))
    }

    @PluginMethod
    fun openDndAccessSettings(call: PluginCall) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                startIntentSafely(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS))
            } else {
                startIntentSafely(Intent(Settings.ACTION_SETTINGS))
            }
            call.resolve(JSObject().put("opened", true))
        } catch (e: Exception) {
            call.reject("Kon Niet Storen-instellingen niet openen: ${e.message}")
        }
    }

    @PluginMethod
    fun setDoNotDisturb(call: PluginCall) {
        val mode = (call.getString("mode") ?: "on").lowercase().trim()
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        if (nm == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            call.reject("Niet Storen wordt niet ondersteund op dit toestel.")
            return
        }
        if (!nm.isNotificationPolicyAccessGranted) {
            val res = JSObject()
            res.put("success", false)
            res.put("permissionRequired", "dnd")
            res.put("message", "Geef Butler eenmalig toegang tot 'Niet Storen' in Android Instellingen.")
            call.resolve(res)
            return
        }
        try {
            val filter = when (mode) {
                "off", "uit", "all", "normal" -> NotificationManager.INTERRUPTION_FILTER_ALL
                "alarms", "wekkers" -> NotificationManager.INTERRUPTION_FILTER_ALARMS
                "total", "none", "volledig" -> NotificationManager.INTERRUPTION_FILTER_NONE
                else -> NotificationManager.INTERRUPTION_FILTER_PRIORITY
            }
            nm.setInterruptionFilter(filter)
            call.resolve(JSObject().put("success", true).put("mode", mode))
        } catch (e: Exception) {
            call.reject("Kon Niet Storen niet instellen: ${e.message}")
        }
    }

    @PluginMethod
    fun hasWriteSettingsAccess(call: PluginCall) {
        val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            Settings.System.canWrite(context)
        } else true
        call.resolve(JSObject().put("granted", granted))
    }

    @PluginMethod
    fun openWriteSettingsAccess(call: PluginCall) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val intent = Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, Uri.parse("package:${context.packageName}"))
                startIntentSafely(intent)
            } else {
                startIntentSafely(Intent(Settings.ACTION_DISPLAY_SETTINGS))
            }
            call.resolve(JSObject().put("opened", true))
        } catch (e: Exception) {
            call.reject("Kon helderheidsmachtiging niet openen: ${e.message}")
        }
    }

    @PluginMethod
    fun setScreenBrightness(call: PluginCall) {
        val autoMode = call.getBoolean("auto", false) ?: false
        val percent = call.getInt("percent")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.System.canWrite(context)) {
            val res = JSObject()
            res.put("success", false)
            res.put("permissionRequired", "write_settings")
            res.put("message", "Geef Butler eenmalig toestemming 'Systeeminstellingen wijzigen' om schermhelderheid aan te passen.")
            call.resolve(res)
            return
        }
        try {
            val cr = context.contentResolver
            if (autoMode) {
                Settings.System.putInt(cr, Settings.System.SCREEN_BRIGHTNESS_MODE, Settings.System.SCREEN_BRIGHTNESS_MODE_AUTOMATIC)
                activity?.let { act ->
                    act.runOnUiThread {
                        try {
                            val lp = act.window.attributes
                            lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                            act.window.attributes = lp
                        } catch (_: Exception) {}
                    }
                }
                call.resolve(JSObject().put("success", true).put("auto", true))
                return
            }
            val pct = (percent ?: 50).coerceIn(1, 100)
            val val255 = Math.round((pct / 100.0) * 255.0).toInt().coerceIn(5, 255)
            Settings.System.putInt(cr, Settings.System.SCREEN_BRIGHTNESS_MODE, Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL)
            Settings.System.putInt(cr, Settings.System.SCREEN_BRIGHTNESS, val255)
            // Immediately refresh active window brightness on Samsung OneUI / Pixel / Xiaomi so visual change is instant!
            activity?.let { act ->
                act.runOnUiThread {
                    try {
                        val lp = act.window.attributes
                        lp.screenBrightness = (pct / 100.0f).coerceIn(0.02f, 1.0f)
                        act.window.attributes = lp
                    } catch (_: Exception) {}
                }
            }
            call.resolve(JSObject().put("success", true).put("auto", false).put("percent", pct))
        } catch (e: Exception) {
            call.reject("Kon schermhelderheid niet wijzigen: ${e.message}")
        }
    }

    @PluginMethod
    fun readClipboard(call: PluginCall) {
        val act = activity
        val runner = Runnable {
            try {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                val clip = cm?.primaryClip
                val text = if (clip != null && clip.itemCount > 0) {
                    clip.getItemAt(0).coerceToText(context)?.toString() ?: ""
                } else ""
                call.resolve(JSObject().put("hasText", text.isNotEmpty()).put("text", text.take(8000)))
            } catch (e: Exception) {
                call.reject("Kon klembord niet lezen: ${e.message}")
            }
        }
        if (act != null && !act.isFinishing) act.runOnUiThread(runner)
        else Handler(Looper.getMainLooper()).post(runner)
    }

    @PluginMethod
    fun writeClipboard(call: PluginCall) {
        val text = call.getString("text") ?: ""
        val label = call.getString("label") ?: "Butler"
        if (text.isEmpty()) {
            call.reject("Geen tekst opgegeven voor het klembord.")
            return
        }
        val act = activity
        val runner = Runnable {
            try {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText(label, text))
                call.resolve(JSObject().put("success", true).put("length", text.length))
            } catch (e: Exception) {
                call.reject("Kon niet naar klembord kopiëren: ${e.message}")
            }
        }
        if (act != null && !act.isFinishing) act.runOnUiThread(runner)
        else Handler(Looper.getMainLooper()).post(runner)
    }

    @PluginMethod
    fun openSystemPanel(call: PluginCall) {
        val panel = (call.getString("panel") ?: "internet").lowercase().trim()
        try {
            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                when (panel) {
                    "wifi", "wi-fi" -> Intent(Settings.Panel.ACTION_WIFI)
                    "volume", "geluid" -> Intent(Settings.Panel.ACTION_VOLUME)
                    "nfc" -> Intent(Settings.Panel.ACTION_NFC)
                    "bluetooth" -> Intent(Settings.ACTION_BLUETOOTH_SETTINGS)
                    else -> Intent(Settings.Panel.ACTION_INTERNET_CONNECTIVITY)
                }
            } else {
                when (panel) {
                    "wifi", "wi-fi", "internet" -> Intent(Settings.ACTION_WIFI_SETTINGS)
                    "volume", "geluid" -> Intent(Settings.ACTION_SOUND_SETTINGS)
                    "nfc" -> Intent(Settings.ACTION_NFC_SETTINGS)
                    "bluetooth" -> Intent(Settings.ACTION_BLUETOOTH_SETTINGS)
                    else -> Intent(Settings.ACTION_SETTINGS)
                }
            }
            startIntentSafely(intent)
            call.resolve(JSObject().put("opened", true).put("panel", panel))
        } catch (e: Exception) {
            call.reject("Kon paneel '$panel' niet openen: ${e.message}")
        }
    }

    @PluginMethod
    fun openDefaultAssistantSettings(call: PluginCall) {
        try {
            startIntentSafely(Intent(Settings.ACTION_VOICE_INPUT_SETTINGS))
            call.resolve(JSObject().put("opened", true))
        } catch (_: Exception) {
            try {
                startIntentSafely(Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS))
                call.resolve(JSObject().put("opened", true))
            } catch (e: Exception) {
                call.reject("Kon standaard-assistent instellingen niet openen: ${e.message}")
            }
        }
    }

    @PluginMethod
    fun getDeviceContext(call: PluginCall) {
        try {
            val res = JSObject()

            // 1. Battery
            val batIntent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val lvl = batIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = batIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
            val status = batIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
            res.put("batteryPercent", if (lvl >= 0 && scale > 0) Math.round((lvl * 100.0) / scale).toInt() else -1)
            res.put("isCharging", status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL)

            // 2. Audio output route (detects earbuds / Bluetooth / Car audio!)
            val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            var audioRoute = "speaker"
            var audioDeviceName = ""
            if (am != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val outputs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
                for (dev in outputs) {
                    val t = dev.type
                    if (t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
                        t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                        (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && (t == AudioDeviceInfo.TYPE_BLE_HEADSET || t == AudioDeviceInfo.TYPE_BLE_SPEAKER))
                    ) {
                        val name = dev.productName?.toString()?.trim() ?: ""
                        audioDeviceName = name
                        audioRoute = if (Regex("car|auto|bmw|audi|volvo|vw|tesla|ford|mercedes|peugeot|renault|toyota|android auto|handsfree", RegexOption.IGNORE_CASE).containsMatchIn(name)) {
                            "bluetooth_car"
                        } else {
                            "bluetooth_audio"
                        }
                        break
                    } else if (t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || t == AudioDeviceInfo.TYPE_USB_HEADSET) {
                        audioRoute = "wired_headset"
                        audioDeviceName = dev.productName?.toString()?.trim() ?: "Bedrade koptelefoon"
                    }
                }
            }
            res.put("audioRoute", audioRoute)
            if (audioDeviceName.isNotEmpty()) res.put("audioDeviceName", audioDeviceName)

            // 3. Ringer & DND
            val ringerMode = when (am?.ringerMode) {
                AudioManager.RINGER_MODE_SILENT -> "silent"
                AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
                else -> "normal"
            }
            res.put("ringerMode", ringerMode)
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            val dndActive = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && nm != null) {
                nm.currentInterruptionFilter != NotificationManager.INTERRUPTION_FILTER_ALL
            } else false
            res.put("dndActive", dndActive)

            // 4. Brightness
            val rawBr = try { Settings.System.getInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS) } catch (_: Exception) { -1 }
            val brAuto = try { Settings.System.getInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS_MODE) == Settings.System.SCREEN_BRIGHTNESS_MODE_AUTOMATIC } catch (_: Exception) { false }
            if (rawBr >= 0) res.put("brightnessPercent", Math.round((rawBr / 255.0) * 100.0).toInt())
            res.put("brightnessAuto", brAuto)

            // 5. Network type
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            var netType = "offline"
            if (cm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val caps = cm.getNetworkCapabilities(cm.activeNetwork)
                netType = when {
                    caps == null -> "offline"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                    else -> "other"
                }
            }
            res.put("networkType", netType)

            // 6. Permissions & Capabilities summary
            val nfc = NfcAdapter.getDefaultAdapter(context)
            res.put("nfcSupported", nfc != null)
            res.put("nfcEnabled", nfc?.isEnabled == true)
            res.put("notificationAccessGranted", ButlerNotificationListener.isAccessEnabled(context))
            res.put("dndAccessGranted", if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) nm?.isNotificationPolicyAccessGranted == true else true)
            res.put("writeSettingsGranted", if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) Settings.System.canWrite(context) else true)

            call.resolve(res)
        } catch (e: Exception) {
            call.reject("Kon toestelcontext niet uitlezen: ${e.message}")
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
        val initialized = try {
            val clazz = Class.forName("com.google.firebase.FirebaseApp")
            val getApps = clazz.getMethod("getApps", Context::class.java)
            val apps = getApps.invoke(null, context) as? List<*>
            apps != null && apps.isNotEmpty()
        } catch (_: Throwable) {
            false
        }
        val res = JSObject()
        res.put("initialized", initialized)
        call.resolve(res)
    }
}
