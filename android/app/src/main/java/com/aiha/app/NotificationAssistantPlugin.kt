package com.aiha.app

import android.content.Intent
import android.provider.Settings
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "NotificationAssistantPlugin")
class NotificationAssistantPlugin : Plugin() {

    @PluginMethod
    fun isNotificationAccessEnabled(call: PluginCall) {
        val enabled = ButlerNotificationListener.isAccessEnabled(context)
        val connected = ButlerNotificationListener.instance != null
        val res = JSObject()
        res.put("enabled", enabled)
        res.put("connected", connected)
        call.resolve(res)
    }

    @PluginMethod
    fun openNotificationAccessSettings(call: PluginCall) {
        try {
            val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            val act = activity
            if (act != null && !act.isFinishing && !act.isDestroyed) {
                act.startActivity(intent)
            } else {
                context.startActivity(intent)
            }
            call.resolve(JSObject().put("opened", true))
        } catch (e: Exception) {
            call.reject("Kon notificatie-instellingen niet openen: ${e.message}")
        }
    }

    @PluginMethod
    fun getActiveNotifications(call: PluginCall) {
        if (!ButlerNotificationListener.isAccessEnabled(context)) {
            val res = JSObject()
            res.put("accessRequired", true)
            res.put("notifications", com.getcapacitor.JSArray())
            res.put("message", "Geef Butler eenmalig Notificatie-toegang in Instellingen om meldingen te lezen.")
            call.resolve(res)
            return
        }
        val limit = (call.getInt("limit") ?: 25).coerceIn(1, 60)
        val appFilter = call.getString("appFilter")
        val list = ButlerNotificationListener.getActiveNotificationList(context, limit, appFilter)
        val res = JSObject()
        res.put("accessRequired", false)
        res.put("connected", ButlerNotificationListener.instance != null)
        res.put("count", list.length())
        res.put("notifications", list)
        call.resolve(res)
    }

    @PluginMethod
    fun replyToNotification(call: PluginCall) {
        val key = (call.getString("key") ?: "").trim()
        val message = (call.getString("message") ?: "").trim()
        if (key.isEmpty() || message.isEmpty()) {
            call.reject("Melding-sleutel en antwoordbericht zijn verplicht.")
            return
        }
        val (ok, msg) = ButlerNotificationListener.replyToNotification(key, message)
        if (ok) {
            call.resolve(JSObject().put("success", true).put("message", msg))
        } else {
            call.reject(msg)
        }
    }

    @PluginMethod
    fun dismissNotifications(call: PluginCall) {
        if (!ButlerNotificationListener.isAccessEnabled(context)) {
            call.reject("Notificatie-toegang is nog niet ingeschakeld.")
            return
        }
        val keysArr = call.getArray("keys")
        val keys = mutableListOf<String>()
        if (keysArr != null) {
            for (i in 0 until keysArr.length()) {
                val k = keysArr.optString(i, "").trim()
                if (k.isNotEmpty()) keys.add(k)
            }
        }
        val promoOnly = call.getBoolean("promoOnly", false) ?: false
        val dismissed = ButlerNotificationListener.dismissNotifications(keys, promoOnly)
        call.resolve(JSObject().put("success", true).put("dismissed", dismissed))
    }

    @PluginMethod
    fun getNowPlaying(call: PluginCall) {
        val res = ButlerNotificationListener.getNowPlaying(context)
        call.resolve(res)
    }
}
