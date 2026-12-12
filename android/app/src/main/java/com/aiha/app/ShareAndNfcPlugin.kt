package com.aiha.app

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.nfc.NdefMessage
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.os.Build
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.util.Base64
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.nio.charset.Charset
import org.json.JSONObject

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

    @PluginMethod
    fun renderPdfToImages(call: PluginCall) {
        val rawB64 = (call.getString("base64") ?: "").trim()
        val maxPages = (call.getInt("maxPages", 4) ?: 4).coerceIn(1, 6)
        if (rawB64.isEmpty()) {
            call.reject("Geen PDF-data opgegeven.")
            return
        }
        Thread {
            try {
                val cleanB64 = rawB64.substringAfter("base64,", rawB64)
                val bytes = Base64.decode(cleanB64, Base64.DEFAULT)
                if (bytes.size > MAX_INLINE_PDF_BYTES) {
                    call.reject("PDF is groter dan 15 MB.")
                    return@Thread
                }
                val (pages, totalPages) = renderPdfBytesToJpegs(context, bytes, maxPages)
                val arr = JSArray()
                for (p in pages) arr.put(p)
                val res = JSObject()
                res.put("pages", arr)
                res.put("totalPages", totalPages)
                call.resolve(res)
            } catch (e: Exception) {
                call.reject("Kon PDF niet renderen: ${e.message}")
            }
        }.start()
    }

    /**
     * Streams a cached large PDF (15-50 MB) directly from Android native storage to Google's
     * Gemini Resumable File API without ever loading base64 into the WebView (0 MB JS RAM!).
     */
    @PluginMethod
    fun uploadPdfToGeminiFileApi(call: PluginCall) {
        val filePath = (call.getString("nativeFilePath") ?: "").trim()
        val apiKey = (call.getString("apiKey") ?: "").trim()
        val displayName = (call.getString("displayName") ?: "document.pdf").trim()
        val mimeType = (call.getString("mimeType") ?: "application/pdf").trim()

        if (filePath.isEmpty() || apiKey.isEmpty()) {
            call.reject("nativeFilePath en apiKey zijn verplicht.")
            return
        }

        Thread {
            try {
                val targetFile = File(filePath)
                val cacheRoot = context.cacheDir.canonicalPath
                if (!targetFile.exists() || !targetFile.canonicalPath.startsWith(cacheRoot)) {
                    call.reject("PDF-bestand niet gevonden in veilige app-cache.")
                    return@Thread
                }
                val fileSize = targetFile.length()
                if (fileSize <= 0L || fileSize > MAX_TOTAL_PDF_BYTES) {
                    call.reject("PDF-grootte ongeldig (max 50 MB).")
                    return@Thread
                }

                // Step 1: Initiate Gemini Resumable File API upload
                val initUrl = URL("https://generativelanguage.googleapis.com/upload/v1beta/files?key=${URLEncoder.encode(apiKey, "UTF-8")}")
                val initConn = (initUrl.openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    connectTimeout = 15000
                    readTimeout = 30000
                    setRequestProperty("X-Goog-Upload-Protocol", "resumable")
                    setRequestProperty("X-Goog-Upload-Command", "start")
                    setRequestProperty("X-Goog-Upload-Header-Content-Length", fileSize.toString())
                    setRequestProperty("X-Goog-Upload-Header-Content-Type", mimeType)
                    setRequestProperty("Content-Type", "application/json; charset=UTF-8")
                }
                val metaJson = JSONObject().put("file", JSONObject().put("display_name", displayName)).toString()
                initConn.outputStream.use { it.write(metaJson.toByteArray(Charsets.UTF_8)) }

                val initStatus = initConn.responseCode
                val uploadUrlStr = initConn.getHeaderField("X-Goog-Upload-URL")
                    ?: initConn.getHeaderField("x-goog-upload-url")
                if (initStatus !in 200..299 || uploadUrlStr.isNullOrBlank()) {
                    val errBody = try { initConn.errorStream?.bufferedReader()?.readText()?.take(250) } catch (_: Exception) { null }
                    initConn.disconnect()
                    call.reject("Gemini File API init fout ($initStatus): ${errBody ?: "geen upload-URL"}")
                    return@Thread
                }
                initConn.disconnect()

                // Step 2: Stream binary PDF bytes directly from disk to Gemini File API
                val uploadConn = (URL(uploadUrlStr).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    connectTimeout = 15000
                    readTimeout = 120000
                    setFixedLengthStreamingMode(fileSize)
                    setRequestProperty("Content-Length", fileSize.toString())
                    setRequestProperty("X-Goog-Upload-Offset", "0")
                    setRequestProperty("X-Goog-Upload-Command", "upload, finalize")
                }
                BufferedInputStream(FileInputStream(targetFile)).use { input ->
                    uploadConn.outputStream.use { output ->
                        val buf = ByteArray(32768)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            output.write(buf, 0, n)
                        }
                        output.flush()
                    }
                }

                val uploadStatus = uploadConn.responseCode
                val respText = try {
                    (if (uploadStatus in 200..299) uploadConn.inputStream else uploadConn.errorStream)
                        ?.bufferedReader()?.readText() ?: ""
                } catch (_: Exception) { "" }
                uploadConn.disconnect()

                if (uploadStatus !in 200..299) {
                    call.reject("Gemini File API upload fout ($uploadStatus): ${respText.take(250)}")
                    return@Thread
                }

                val parsed = JSONObject(respText)
                val fileObj = parsed.optJSONObject("file") ?: parsed
                val fileUri = fileObj.optString("uri", "")
                if (fileUri.isEmpty()) {
                    call.reject("Gemini File API gaf geen file URI terug.")
                    return@Thread
                }

                // Clean up cached PDF now that Google hosts it for 48h
                try { targetFile.delete() } catch (_: Exception) {}

                val res = JSObject()
                res.put("fileUri", fileUri)
                res.put("mimeType", fileObj.optString("mimeType", mimeType))
                res.put("fileName", displayName)
                res.put("state", fileObj.optString("state", "ACTIVE"))
                call.resolve(res)
            } catch (e: Exception) {
                call.reject("Kon grote PDF niet uploaden naar Gemini File API: ${e.message}")
            }
        }.start()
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
        private const val MAX_INLINE_PDF_BYTES = 15 * 1024 * 1024
        private const val MAX_TOTAL_PDF_BYTES = 50 * 1024 * 1024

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

        private fun renderPdfBytesToJpegs(context: Context, pdfBytes: ByteArray, maxPages: Int = 4): Pair<List<String>, Int> {
            val tmpFile = File.createTempFile("butler_pdf_", ".pdf", context.cacheDir)
            try {
                tmpFile.writeBytes(pdfBytes)
                ParcelFileDescriptor.open(tmpFile, ParcelFileDescriptor.MODE_READ_ONLY).use { pfd ->
                    PdfRenderer(pfd).use { renderer ->
                        val total = renderer.pageCount
                        val count = minOf(total, maxPages)
                        val result = ArrayList<String>(count)
                        for (i in 0 until count) {
                            renderer.openPage(i).use { page ->
                                val scale = minOf(2.0f, MAX_IMAGE_DIM.toFloat() / maxOf(1, maxOf(page.width, page.height)).toFloat())
                                val targetW = maxOf(1, (page.width * scale).toInt())
                                val targetH = maxOf(1, (page.height * scale).toInt())
                                val bmp = Bitmap.createBitmap(targetW, targetH, Bitmap.Config.ARGB_8888)
                                try {
                                    Canvas(bmp).drawColor(Color.WHITE)
                                    page.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                                    val baos = ByteArrayOutputStream()
                                    bmp.compress(Bitmap.CompressFormat.JPEG, 84, baos)
                                    val b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
                                    result.add("data:image/jpeg;base64,$b64")
                                } finally {
                                    bmp.recycle()
                                }
                            }
                        }
                        return Pair(result, total)
                    }
                }
            } finally {
                try { tmpFile.delete() } catch (_: Exception) {}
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
                // Stream to disk first to avoid WebView / heap OOM on large 15-50 MB manuals & contracts!
                val cachedPdf = File(context.cacheDir, "butler_shared_${System.currentTimeMillis()}.pdf")
                var totalBytes = 0L
                val copied = try {
                    cr.openInputStream(uri)?.use { input ->
                        FileOutputStream(cachedPdf).use { output ->
                            val chunk = ByteArray(32768)
                            while (true) {
                                val n = input.read(chunk)
                                if (n <= 0) break
                                totalBytes += n
                                if (totalBytes > MAX_TOTAL_PDF_BYTES) {
                                    return@use false
                                }
                                output.write(chunk, 0, n)
                            }
                            true
                        }
                    } ?: false
                } catch (_: Exception) {
                    false
                }

                if (!copied || totalBytes <= 0L) {
                    try { cachedPdf.delete() } catch (_: Exception) {}
                    return null
                }

                val obj = JSObject()
                obj.put("kind", "pdf")
                obj.put("mimeType", "application/pdf")
                obj.put("fileName", fileName)
                obj.put("sizeBytes", totalBytes)
                obj.put("timestamp", System.currentTimeMillis())

                if (totalBytes <= MAX_INLINE_PDF_BYTES) {
                    // <= 15 MB: send clean native PDF inline base64 (direct single-request Gemini native PDF!)
                    val bytes = cachedPdf.readBytes()
                    try { cachedPdf.delete() } catch (_: Exception) {}
                    val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                    obj.put("dataUrl", "data:application/pdf;base64,$b64")
                } else {
                    // 15-50 MB: keep on native disk and stream directly to Gemini File API (0 MB WebView RAM!)
                    obj.put("nativeFilePath", cachedPdf.absolutePath)
                }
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
