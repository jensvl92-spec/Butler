package com.aiha.app

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.nfc.NdefMessage
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.os.Build
import android.provider.OpenableColumns
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.ByteArrayOutputStream
import java.nio.charset.Charset

/**
 * SOTA Native Share Receiver (Text, Images, PDFs) & Foreground NFC Tag Reader Plugin.
 *
 * - Receives Android ACTION_SEND intents (screenshots, receipts, PDFs, shared text/links)
 *   safely resizing images (<= 1280px JPEG) & bounding PDFs (<= 4 MB) to prevent WebView OOM.
 * - Reads NDEF Text/URI records and UIDs from NFC stickers (nightstand, washer, front door)
 *   with 0% background battery drain.
 */
@CapacitorPlugin(name = "ShareAndNfcPlugin")
class ShareAndNfcPlugin : Plugin() {

    override fun load() {
        super.load()
        activePlugin = this
    }

    override fun handleOnDestroy() {
        if (activePlugin === this) activePlugin = null
        super.handleOnDestroy()
    }

    @PluginMethod
    fun consumePendingShare(call: PluginCall) {
        val payload = synchronized(lock) {
            val p = pendingShare
            pendingShare = null
            p
        }
        val res = JSObject()
        if (payload != null) {
            res.put("hasShare", true)
            res.put("share", payload)
        } else {
            res.put("hasShare", false)
        }
        call.resolve(res)
    }

    @PluginMethod
    fun consumePendingNfc(call: PluginCall) {
        val payload = synchronized(lock) {
            val p = pendingNfc
            pendingNfc = null
            p
        }
        val res = JSObject()
        if (payload != null) {
            res.put("hasNfc", true)
            res.put("nfc", payload)
        } else {
            res.put("hasNfc", false)
        }
        call.resolve(res)
    }

    @PluginMethod
    fun isNfcSupported(call: PluginCall) {
        val adapter = NfcAdapter.getDefaultAdapter(context)
        val res = JSObject()
        res.put("supported", adapter != null)
        res.put("enabled", adapter?.isEnabled == true)
        call.resolve(res)
    }

    private fun emitEvent(eventName: String, payload: JSObject) {
        try {
            notifyListeners(eventName, payload, true)
        } catch (_: Exception) {}
    }

    companion object {
        private val lock = Any()
        @Volatile private var activePlugin: ShareAndNfcPlugin? = null
        private var pendingShare: JSObject? = null
        private var pendingNfc: JSObject? = null

        private const val MAX_IMAGE_DIM = 1280
        private const val MAX_PDF_BYTES = 4 * 1024 * 1024

        @JvmStatic
        fun handleIncomingIntent(context: Context, intent: Intent?) {
            if (intent == null) return
            val action = intent.action ?: return

            if (Intent.ACTION_SEND == action) {
                val mime = (intent.type ?: "").lowercase()
                if (mime.startsWith("text/")) {
                    val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim() ?: ""
                    val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim() ?: ""
                    if (sharedText.isNotEmpty()) {
                        val obj = JSObject()
                        obj.put("kind", "text")
                        obj.put("mimeType", mime)
                        obj.put("text", sharedText.take(12000))
                        if (subject.isNotEmpty()) obj.put("subject", subject.take(200))
                        obj.put("timestamp", System.currentTimeMillis())
                        dispatchShare(obj)
                    }
                    return
                }

                val streamUri: Uri? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }

                if (streamUri != null && (mime.startsWith("image/") || mime == "application/pdf")) {
                    Thread {
                        try {
                            val obj = buildAttachmentPayload(context, streamUri, mime)
                            if (obj != null) {
                                val caption = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()
                                if (!caption.isNullOrEmpty()) obj.put("text", caption.take(2000))
                                dispatchShare(obj)
                            }
                        } catch (_: Exception) {}
                    }.start()
                }
                return
            }

            if (NfcAdapter.ACTION_NDEF_DISCOVERED == action ||
                NfcAdapter.ACTION_TECH_DISCOVERED == action ||
                NfcAdapter.ACTION_TAG_DISCOVERED == action
            ) {
                val obj = parseNfcIntent(intent)
                if (obj != null) {
                    synchronized(lock) { pendingNfc = obj }
                    activePlugin?.emitEvent("nfcTagScanned", obj)
                }
            }
        }

        private fun dispatchShare(obj: JSObject) {
            synchronized(lock) { pendingShare = obj }
            activePlugin?.emitEvent("shareReceived", obj)
        }

        private fun queryDisplayName(context: Context, uri: Uri): String {
            return try {
                context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                    if (c.moveToFirst()) c.getString(0) else null
                } ?: "bijlage"
            } catch (_: Exception) {
                "bijlage"
            }
        }

        private fun buildAttachmentPayload(context: Context, uri: Uri, mime: String): JSObject? {
            val fileName = queryDisplayName(context, uri)
            val cr = context.contentResolver

            if (mime.startsWith("image/")) {
                // Safe 2-pass Bitmap downsample to avoid OOM on 48MP smartphone photos
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                cr.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
                if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

                var sample = 1
                while (bounds.outWidth / sample > MAX_IMAGE_DIM || bounds.outHeight / sample > MAX_IMAGE_DIM) {
                    sample *= 2
                }
                val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
                val bmp = cr.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, decodeOpts) } ?: return null
                val baos = ByteArrayOutputStream()
                bmp.compress(Bitmap.CompressFormat.JPEG, 82, baos)
                bmp.recycle()
                val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)

                val obj = JSObject()
                obj.put("kind", "image")
                obj.put("mimeType", "image/jpeg")
                obj.put("fileName", fileName)
                obj.put("dataUrl", "data:image/jpeg;base64,$b64")
                obj.put("timestamp", System.currentTimeMillis())
                return obj
            }

            if (mime == "application/pdf") {
                val bytes = cr.openInputStream(uri)?.use { input ->
                    val buf = ByteArrayOutputStream()
                    val chunk = ByteArray(16384)
                    var total = 0
                    while (true) {
                        val n = input.read(chunk)
                        if (n <= 0) break
                        total += n
                        if (total > MAX_PDF_BYTES) return null
                        buf.write(chunk, 0, n)
                    }
                    buf.toByteArray()
                } ?: return null

                val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                val obj = JSObject()
                obj.put("kind", "pdf")
                obj.put("mimeType", "application/pdf")
                obj.put("fileName", fileName)
                obj.put("dataUrl", "data:application/pdf;base64,$b64")
                obj.put("timestamp", System.currentTimeMillis())
                return obj
            }

            return null
        }

        private fun parseNfcIntent(intent: Intent): JSObject? {
            val tag: Tag? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(NfcAdapter.EXTRA_TAG, Tag::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(NfcAdapter.EXTRA_TAG)
            }

            val uid = tag?.id?.joinToString(":") { "%02X".format(it) } ?: ""
            var textPayload = ""
            var uriPayload = ""

            val rawMsgs = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableArrayExtra(NfcAdapter.EXTRA_NDEF_MESSAGES, NdefMessage::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableArrayExtra(NfcAdapter.EXTRA_NDEF_MESSAGES)
            }

            if (rawMsgs != null) {
                for (raw in rawMsgs) {
                    val msg = raw as? NdefMessage ?: continue
                    for (rec in msg.records) {
                        val uri = rec.toUri()
                        if (uri != null && uriPayload.isEmpty()) {
                            uriPayload = uri.toString()
                        } else if (rec.payload != null && rec.payload.size > 1 && textPayload.isEmpty()) {
                            try {
                                val p = rec.payload
                                val isUtf16 = (p[0].toInt() and 0x80) != 0
                                val langLen = p[0].toInt() and 0x3F
                                if (langLen + 1 < p.size) {
                                    val cs = if (isUtf16) Charset.forName("UTF-16") else Charset.forName("UTF-8")
                                    textPayload = String(p, langLen + 1, p.size - langLen - 1, cs).trim()
                                }
                            } catch (_: Exception) {}
                        }
                    }
                }
            }

            if (uid.isEmpty() && textPayload.isEmpty() && uriPayload.isEmpty()) return null

            val obj = JSObject()
            obj.put("uid", uid)
            if (textPayload.isNotEmpty()) obj.put("text", textPayload)
            if (uriPayload.isNotEmpty()) obj.put("uri", uriPayload)
            obj.put("timestamp", System.currentTimeMillis())
            return obj
        }
    }
}
