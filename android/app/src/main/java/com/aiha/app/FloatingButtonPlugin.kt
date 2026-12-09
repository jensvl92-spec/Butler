package com.aiha.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Native plugin to control the floating button service from React/Capacitor.
 */
@CapacitorPlugin(name = "FloatingButton")
class FloatingButtonPlugin : Plugin() {

    @PluginMethod
    fun start(call: PluginCall) {
        val ctx = context ?: run {
            call.reject("Android context unavailable.")
            return
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) {
            try {
                val intent = Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:${ctx.packageName}")
                ).apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK }
                ctx.startActivity(intent)
                call.reject("Overlay permission required. Please grant and try again.")
            } catch (e: Exception) {
                call.reject("Unable to open overlay permission settings: ${e.message}")
            }
            return
        }

        try {
            val serviceIntent = Intent(ctx, FloatingButtonService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(serviceIntent)
            } else {
                ctx.startService(serviceIntent)
            }
            call.resolve(JSObject().put("started", true))
        } catch (e: Exception) {
            call.reject("Unable to start floating button service: ${e.message}")
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        val ctx = context ?: run {
            call.reject("Android context unavailable.")
            return
        }
        try {
            val serviceIntent = Intent(ctx, FloatingButtonService::class.java)
            ctx.stopService(serviceIntent)
            call.resolve(JSObject().put("stopped", true))
        } catch (e: Exception) {
            call.reject("Unable to stop floating button service: ${e.message}")
        }
    }

    @PluginMethod
    fun hasOverlayPermission(call: PluginCall) {
        val ctx = context
        val hasPermission = if (ctx != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            Settings.canDrawOverlays(ctx)
        } else {
            ctx != null
        }
        call.resolve(JSObject().put("hasPermission", hasPermission))
    }

    @PluginMethod
    fun requestOverlayPermission(call: PluginCall) {
        val ctx = context ?: run {
            call.reject("Android context unavailable.")
            return
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val intent = Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:${ctx.packageName}")
                ).apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK }
                ctx.startActivity(intent)
            }
            call.resolve()
        } catch (e: Exception) {
            call.reject("Unable to open overlay permission settings: ${e.message}")
        }
    }

    @PluginMethod
    fun checkPendingVoiceInput(call: PluginCall) {
        val pending = MainActivity.pendingVoiceInput.getAndSet(false)
        call.resolve(JSObject().put("pending", pending))
    }
}
