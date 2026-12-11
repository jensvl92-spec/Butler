package com.aiha.app

import android.app.Notification
import android.app.RemoteInput
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.media.MediaMetadata
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject

/**
 * SOTA Native Android Notification Listener Service for Butler AI.
 *
 * Powers:
 *  - On-demand Notification Digest ("Heb ik iets belangrijks gemist?")
 *  - Official Android RemoteInput Direct Reply (WhatsApp, SMS, Telegram, Signal, etc.)
 *  - Targeted Notification Cleanup (dismiss noise/promo alerts)
 *  - Universal Local Now Playing metadata via MediaSessionManager
 *
 * Event-driven OS binding = ~0% battery impact. Strictly opt-in via Android Notification Access.
 */
class ButlerNotificationListener : NotificationListenerService() {

    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
    }

    override fun onListenerDisconnected() {
        if (instance === this) {
            instance = null
        }
        super.onListenerDisconnected()
    }

    override fun onDestroy() {
        if (instance === this) {
            instance = null
        }
        super.onDestroy()
    }

    companion object {
        @Volatile
        var instance: ButlerNotificationListener? = null
            private set

        private val IGNORED_PACKAGES = setOf(
            "com.aiha.app",
            "android",
            "com.android.systemui",
            "com.android.providers.downloads"
        )

        fun isAccessEnabled(context: Context): Boolean {
            return try {
                val flat = Settings.Secure.getString(
                    context.contentResolver,
                    "enabled_notification_listeners"
                ) ?: return false
                val cn = ComponentName(context, ButlerNotificationListener::class.java)
                flat.contains(cn.flattenToString()) || flat.contains(cn.flattenToShortString())
            } catch (_: Exception) {
                false
            }
        }

        private fun resolveAppLabel(context: Context, packageName: String): String {
            return try {
                val pm = context.packageManager
                val appInfo = pm.getApplicationInfo(packageName, 0)
                pm.getApplicationLabel(appInfo)?.toString()?.takeIf { it.isNotBlank() } ?: packageName
            } catch (_: Exception) {
                packageName
            }
        }

        private fun findReplyAction(notification: Notification): Pair<Notification.Action, RemoteInput>? {
            val actions = notification.actions ?: return null
            for (action in actions) {
                val inputs = action.remoteInputs ?: continue
                for (ri in inputs) {
                    if (ri.allowFreeFormInput) {
                        return Pair(action, ri)
                    }
                }
            }
            return null
        }

        fun getActiveNotificationList(
            context: Context,
            limit: Int = 25,
            appFilter: String? = null
        ): JSArray {
            val out = JSArray()
            val svc = instance ?: return out
            val filterLower = (appFilter ?: "").trim().lowercase()

            val active = try {
                svc.activeNotifications ?: emptyArray()
            } catch (_: Exception) {
                emptyArray()
            }

            val sorted = active.sortedByDescending { it.postTime }
            var added = 0

            for (sbn: StatusBarNotification in sorted) {
                if (added >= limit) break
                val pkg = sbn.packageName ?: continue
                if (IGNORED_PACKAGES.contains(pkg)) continue

                val notif = sbn.notification ?: continue
                // Skip group summary duplicates when individual items exist
                if ((notif.flags and Notification.FLAG_GROUP_SUMMARY) != 0) continue

                val extras = notif.extras ?: Bundle.EMPTY
                val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim() ?: ""
                val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim() ?: ""
                val text = bigText.ifEmpty {
                    extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim() ?: ""
                }
                val subText = extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()?.trim() ?: ""

                if (title.isEmpty() && text.isEmpty()) continue

                val appLabel = resolveAppLabel(context, pkg)
                if (filterLower.isNotEmpty()) {
                    val hay = "$appLabel $pkg $title".lowercase()
                    if (!hay.contains(filterLower)) continue
                }

                val replyPair = findReplyAction(notif)
                val item = JSObject()
                item.put("key", sbn.key)
                item.put("packageName", pkg)
                item.put("appLabel", appLabel)
                item.put("title", title.take(180))
                item.put("text", text.take(500))
                if (subText.isNotEmpty()) item.put("subText", subText.take(120))
                item.put("timestamp", sbn.postTime)
                item.put("category", notif.category ?: "other")
                item.put("isOngoing", sbn.isOngoing)
                item.put("isClearable", sbn.isClearable)
                item.put("canReply", replyPair != null)
                if (replyPair != null) {
                    item.put("replyLabel", replyPair.second.label?.toString() ?: "Antwoord")
                }

                out.put(item)
                added++
            }
            return out
        }

        fun replyToNotification(key: String, replyText: String): Pair<Boolean, String> {
            val svc = instance ?: return Pair(false, "Notificatie-toegang is niet verbonden.")
            val trimmed = replyText.trim()
            if (trimmed.isEmpty()) return Pair(false, "Antwoordbericht mag niet leeg zijn.")

            val active = try {
                svc.activeNotifications ?: emptyArray()
            } catch (e: Exception) {
                return Pair(false, "Kon actieve meldingen niet lezen: ${e.message}")
            }

            val target = active.firstOrNull { it.key == key }
                ?: return Pair(false, "Deze melding is niet meer actief (mogelijk al gelezen of weggeveegd).")

            val replyPair = findReplyAction(target.notification)
                ?: return Pair(false, "Deze app ondersteunt geen direct antwoorden via meldingen.")

            return try {
                val (action, remoteInput) = replyPair
                val fillIn = Intent()
                val bundle = Bundle()
                bundle.putCharSequence(remoteInput.resultKey, trimmed)
                RemoteInput.addResultsToIntent(arrayOf(remoteInput), fillIn, bundle)
                action.actionIntent.send(svc, 0, fillIn)
                Pair(true, "Antwoord verzonden.")
            } catch (e: Exception) {
                Pair(false, "Direct antwoorden mislukt: ${e.message}")
            }
        }

        fun dismissNotifications(keys: List<String>, promoOnly: Boolean): Int {
            val svc = instance ?: return 0
            val active = try {
                svc.activeNotifications ?: emptyArray()
            } catch (_: Exception) {
                return 0
            }

            var dismissed = 0
            if (keys.isNotEmpty()) {
                val keySet = keys.toSet()
                for (sbn in active) {
                    if (keySet.contains(sbn.key) && sbn.isClearable && !sbn.isOngoing) {
                        try {
                            svc.cancelNotification(sbn.key)
                            dismissed++
                        } catch (_: Exception) {}
                    }
                }
            } else if (promoOnly) {
                val promoCategories = setOf(
                    Notification.CATEGORY_PROMO,
                    Notification.CATEGORY_RECOMMENDATION,
                    Notification.CATEGORY_SOCIAL
                )
                for (sbn in active) {
                    if (!sbn.isClearable || sbn.isOngoing) continue
                    if (IGNORED_PACKAGES.contains(sbn.packageName)) continue
                    val notif = sbn.notification ?: continue
                    val hasReply = findReplyAction(notif) != null
                    val cat = notif.category ?: ""
                    if (!hasReply && (promoCategories.contains(cat) || cat.isEmpty())) {
                        try {
                            svc.cancelNotification(sbn.key)
                            dismissed++
                        } catch (_: Exception) {}
                    }
                }
            }
            return dismissed
        }

        fun getNowPlaying(context: Context): JSObject {
            val res = JSObject()
            if (!isAccessEnabled(context)) {
                res.put("available", false)
                res.put("reason", "Notificatie-toegang is vereist om actieve media uit te lezen.")
                return res
            }
            return try {
                val msm = context.getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager
                if (msm == null) {
                    res.put("available", false)
                    res.put("reason", "MediaSessionManager niet beschikbaar.")
                    return res
                }
                val cn = ComponentName(context, ButlerNotificationListener::class.java)
                val controllers = msm.getActiveSessions(cn)
                val activeCtrl = controllers.firstOrNull {
                    it.playbackState?.state == PlaybackState.STATE_PLAYING
                } ?: controllers.firstOrNull()

                if (activeCtrl == null) {
                    res.put("available", true)
                    res.put("playing", false)
                    res.put("message", "Er speelt momenteel geen actieve media op je toestel.")
                    return res
                }

                val meta = activeCtrl.metadata
                val state = activeCtrl.playbackState?.state ?: PlaybackState.STATE_NONE
                val isPlaying = state == PlaybackState.STATE_PLAYING
                val title = meta?.getString(MediaMetadata.METADATA_KEY_TITLE) ?: ""
                val artist = meta?.getString(MediaMetadata.METADATA_KEY_ARTIST)
                    ?: meta?.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST)
                    ?: ""
                val album = meta?.getString(MediaMetadata.METADATA_KEY_ALBUM) ?: ""
                val appLabel = resolveAppLabel(context, activeCtrl.packageName)

                res.put("available", true)
                res.put("playing", isPlaying)
                res.put("state", if (isPlaying) "playing" else "paused")
                res.put("app", appLabel)
                res.put("packageName", activeCtrl.packageName)
                res.put("title", title)
                res.put("artist", artist)
                res.put("album", album)
                res
            } catch (e: Exception) {
                res.put("available", false)
                res.put("reason", e.message ?: "Kon media-informatie niet lezen.")
                res
            }
        }
    }
}
