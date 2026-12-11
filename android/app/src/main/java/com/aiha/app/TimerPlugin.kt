package com.aiha.app

import android.content.Intent
import android.provider.AlarmClock
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "TimerPlugin")
class TimerPlugin : Plugin() {

    private fun startIntentSafely(intent: Intent) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val act = activity
        if (act != null && !act.isFinishing && !act.isDestroyed) {
            act.startActivity(intent)
        } else {
            context.startActivity(intent)
        }
    }

    @PluginMethod
    fun setTimer(call: PluginCall) {
        val seconds = call.getInt("seconds", 60) ?: 60
        val message = call.getString("message", "Timer") ?: "Timer"
        val skipUi = call.getBoolean("skipUi", true) ?: true

        try {
            val intent = Intent(AlarmClock.ACTION_SET_TIMER).apply {
                putExtra(AlarmClock.EXTRA_LENGTH, seconds)
                putExtra(AlarmClock.EXTRA_MESSAGE, message)
                putExtra(AlarmClock.EXTRA_SKIP_UI, skipUi)
            }
            try {
                startIntentSafely(intent)
            } catch (_: Exception) {
                intent.putExtra(AlarmClock.EXTRA_SKIP_UI, false)
                startIntentSafely(intent)
            }
            call.resolve()
        } catch (e: Exception) {
            call.reject("Failed to set timer: ${e.message}")
        }
    }

    @PluginMethod
    fun setAlarm(call: PluginCall) {
        val hour = call.getInt("hour", 7) ?: 7
        val minute = call.getInt("minute", 0) ?: 0
        val message = call.getString("message", "Alarm") ?: "Alarm"
        val daysArray = call.getArray("days")
        val skipUi = call.getBoolean("skipUi", true) ?: true

        try {
            val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
                putExtra(AlarmClock.EXTRA_HOUR, hour)
                putExtra(AlarmClock.EXTRA_MINUTES, minute)
                putExtra(AlarmClock.EXTRA_MESSAGE, message)
                putExtra(AlarmClock.EXTRA_SKIP_UI, skipUi)
                putExtra(AlarmClock.EXTRA_VIBRATE, true)

                if (daysArray != null && daysArray.length() > 0) {
                    val days = ArrayList<Int>()
                    for (i in 0 until daysArray.length()) {
                        val d = daysArray.getInt(i)
                        if (d in 1..7) days.add(d)
                    }
                    if (days.isNotEmpty()) {
                        putExtra(AlarmClock.EXTRA_DAYS, days)
                    }
                }
            }
            try {
                startIntentSafely(intent)
            } catch (_: Exception) {
                intent.putExtra(AlarmClock.EXTRA_SKIP_UI, false)
                startIntentSafely(intent)
            }
            call.resolve()
        } catch (e: Exception) {
            call.reject("Failed to set alarm: ${e.message}")
        }
    }

    @PluginMethod
    fun showAlarms(call: PluginCall) {
        try {
            startIntentSafely(Intent(AlarmClock.ACTION_SHOW_ALARMS))
            call.resolve()
        } catch (e: Exception) {
            call.reject("Kon wekkers niet tonen: ${e.message}")
        }
    }

    @PluginMethod
    fun showTimers(call: PluginCall) {
        try {
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
                startIntentSafely(Intent(AlarmClock.ACTION_SHOW_TIMERS))
            } else {
                startIntentSafely(Intent(AlarmClock.ACTION_SHOW_ALARMS))
            }
            call.resolve()
        } catch (e: Exception) {
            call.reject("Kon timers niet tonen: ${e.message}")
        }
    }

    @PluginMethod
    fun dismissAlarm(call: PluginCall) {
        val message = (call.getString("message") ?: "").trim()
        try {
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M) {
                val intent = Intent(AlarmClock.ACTION_DISMISS_ALARM).apply {
                    if (message.isNotEmpty()) {
                        putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_LABEL)
                        putExtra(AlarmClock.EXTRA_MESSAGE, message)
                    } else {
                        putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_NEXT)
                    }
                }
                startIntentSafely(intent)
                call.resolve()
            } else {
                call.reject("Wekker annuleren vereist Android 6.0+.")
            }
        } catch (e: Exception) {
            call.reject("Kon wekker niet annuleren: ${e.message}")
        }
    }

    @PluginMethod
    fun dismissTimer(call: PluginCall) {
        try {
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
                startIntentSafely(Intent(AlarmClock.ACTION_DISMISS_TIMER))
                call.resolve()
            } else {
                call.reject("Timer annuleren vereist Android 8.0+.")
            }
        } catch (e: Exception) {
            call.reject("Kon timer niet annuleren: ${e.message}")
        }
    }
}
