package com.aiha.app

import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import javax.net.ssl.SSLSocketFactory

/**
 * Pure-Kotlin RFC 6455 WebSocket bridge for Android Capacitor.
 * Allows https://localhost WebView to connect to local Wi-Fi ws:// Home Assistant
 * (bypassing Chromium mixed-content blocking) so real-time HA states & WebRTC signaling
 * work seamlessly on local Wi-Fi with zero external dependencies.
 */
@CapacitorPlugin(name = "NativeWebSocketPlugin")
class NativeWebSocketPlugin : Plugin() {

    private class ManagedSocket(
        val id: String,
        val socket: Socket,
        val output: OutputStream,
        val writeLock: Any = Any(),
        @Volatile var closed: Boolean = false
    )

    private val sockets = ConcurrentHashMap<String, ManagedSocket>()
    private val rng = SecureRandom()

    @PluginMethod
    fun connect(call: PluginCall) {
        val socketId = call.getString("id") ?: run {
            call.reject("Missing socket id")
            return
        }
        val rawUrl = call.getString("url") ?: run {
            call.reject("Missing WebSocket url")
            return
        }

        closeInternal(socketId, notify = false)

        Thread {
            var sock: Socket? = null
            try {
                val uri = URI(rawUrl)
                val scheme = (uri.scheme ?: "ws").lowercase()
                val isSsl = scheme == "wss" || scheme == "https"
                val host = uri.host ?: throw IllegalArgumentException("Invalid WS host: $rawUrl")
                val port = if (uri.port != -1) uri.port else if (isSsl) 443 else 80
                val rawPath = if (uri.rawPath.isNullOrEmpty()) "/" else uri.rawPath
                val pathWithQuery = if (!uri.rawQuery.isNullOrEmpty()) "$rawPath?${uri.rawQuery}" else rawPath

                val connectedSock: Socket = if (isSsl) {
                    val factory = SSLSocketFactory.getDefault()
                    factory.createSocket().apply {
                        connect(InetSocketAddress(host, port), 10000)
                    }
                } else {
                    Socket().apply {
                        connect(InetSocketAddress(host, port), 10000)
                    }
                }
                sock = connectedSock
                connectedSock.tcpNoDelay = true
                connectedSock.soTimeout = 0

                val keyBytes = ByteArray(16)
                rng.nextBytes(keyBytes)
                val wsKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP)
                val hostHeader = if ((isSsl && port == 443) || (!isSsl && port == 80)) host else "$host:$port"

                val handshake = buildString {
                    append("GET ").append(pathWithQuery).append(" HTTP/1.1\r\n")
                    append("Host: ").append(hostHeader).append("\r\n")
                    append("Upgrade: websocket\r\n")
                    append("Connection: Upgrade\r\n")
                    append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n")
                    append("Sec-WebSocket-Version: 13\r\n")
                    append("\r\n")
                }

                val out = connectedSock.getOutputStream()
                out.write(handshake.toByteArray(Charsets.UTF_8))
                out.flush()

                val input = DataInputStream(BufferedInputStream(connectedSock.getInputStream(), 65536))
                val headerBuf = ByteArrayOutputStream()
                var matched = 0
                while (matched < 4) {
                    val b = input.read()
                    if (b == -1) throw EOFException("Connection closed during WebSocket handshake")
                    headerBuf.write(b)
                    matched = when {
                        (matched == 0 || matched == 2) && b == '\r'.code -> matched + 1
                        (matched == 1 || matched == 3) && b == '\n'.code -> matched + 1
                        b == '\r'.code -> 1
                        else -> 0
                    }
                    if (headerBuf.size() > 16384) throw IllegalStateException("WebSocket handshake header too large")
                }

                val responseHeaders = headerBuf.toString("UTF-8")
                val statusLine = responseHeaders.lineSequence().firstOrNull() ?: ""
                if (!statusLine.contains("101")) {
                    throw IllegalStateException("WebSocket upgrade failed: $statusLine")
                }

                val managed = ManagedSocket(socketId, connectedSock, out)
                sockets[socketId] = managed

                val openRes = JSObject()
                openRes.put("id", socketId)
                call.resolve(openRes)

                val openEvt = JSObject()
                openEvt.put("id", socketId)
                notifyListeners("wsOpen", openEvt)

                readLoop(managed, input)
            } catch (e: Exception) {
                try { sock?.close() } catch (_: Exception) {}
                val wasRegistered = sockets.remove(socketId) != null
                if (!wasRegistered) {
                    call.reject("WebSocket connect failed: ${e.message}")
                }
                val errEvt = JSObject()
                errEvt.put("id", socketId)
                errEvt.put("message", e.message ?: "WebSocket error")
                notifyListeners("wsError", errEvt)

                val closeEvt = JSObject()
                closeEvt.put("id", socketId)
                notifyListeners("wsClose", closeEvt)
            }
        }.start()
    }

    private fun readLoop(managed: ManagedSocket, input: DataInputStream) {
        val fragmentBuffer = ByteArrayOutputStream()
        var fragmentOpcode = -1

        try {
            while (!managed.closed) {
                val b0 = input.read()
                if (b0 == -1) break
                val b1 = input.read()
                if (b1 == -1) break

                val fin = (b0 and 0x80) != 0
                val opcode = b0 and 0x0F
                val masked = (b1 and 0x80) != 0
                var payloadLen = (b1 and 0x7F).toLong()

                if (payloadLen == 126L) {
                    payloadLen = input.readUnsignedShort().toLong()
                } else if (payloadLen == 127L) {
                    payloadLen = input.readLong()
                }

                if (payloadLen < 0 || payloadLen > 32 * 1024 * 1024) {
                    throw IllegalStateException("Invalid WebSocket frame length: $payloadLen")
                }

                val maskKey = if (masked) {
                    ByteArray(4).also { input.readFully(it) }
                } else null

                val payload = ByteArray(payloadLen.toInt())
                if (payloadLen > 0) {
                    input.readFully(payload)
                    if (maskKey != null) {
                        for (i in payload.indices) {
                            payload[i] = (payload[i].toInt() xor maskKey[i % 4].toInt()).toByte()
                        }
                    }
                }

                when (opcode) {
                    0x9 -> { // Ping -> Pong
                        sendFrame(managed, 0xA, payload)
                    }
                    0xA -> { // Pong
                        // Ignore
                    }
                    0x8 -> { // Close
                        try { sendFrame(managed, 0x8, ByteArray(0)) } catch (_: Exception) {}
                        break
                    }
                    0x1, 0x2 -> { // Text or Binary
                        if (fin) {
                            if (opcode == 0x1) emitTextMessage(managed.id, String(payload, Charsets.UTF_8))
                        } else {
                            fragmentBuffer.reset()
                            fragmentBuffer.write(payload)
                            fragmentOpcode = opcode
                        }
                    }
                    0x0 -> { // Continuation
                        if (fragmentOpcode != -1) {
                            fragmentBuffer.write(payload)
                            if (fin) {
                                val fullBytes = fragmentBuffer.toByteArray()
                                fragmentBuffer.reset()
                                val origOp = fragmentOpcode
                                fragmentOpcode = -1
                                if (origOp == 0x1) emitTextMessage(managed.id, String(fullBytes, Charsets.UTF_8))
                            }
                        }
                    }
                }
            }
        } catch (e: Exception) {
            if (!managed.closed) {
                val errEvt = JSObject()
                errEvt.put("id", managed.id)
                errEvt.put("message", e.message ?: "Read error")
                notifyListeners("wsError", errEvt)
            }
        } finally {
            closeInternal(managed.id, notify = true)
        }
    }

    private fun emitTextMessage(socketId: String, text: String) {
        val evt = JSObject()
        evt.put("id", socketId)
        evt.put("data", text)
        notifyListeners("wsMessage", evt)
    }

    private fun sendFrame(managed: ManagedSocket, opcode: Int, payload: ByteArray) {
        synchronized(managed.writeLock) {
            if (managed.closed) throw IllegalStateException("Socket closed")
            val out = managed.output
            val frame = ByteArrayOutputStream(payload.size + 14)

            // FIN = 1, opcode
            frame.write(0x80 or (opcode and 0x0F))

            val len = payload.size
            // Client-to-server frames MUST have MASK bit = 1
            when {
                len < 126 -> frame.write(0x80 or len)
                len <= 65535 -> {
                    frame.write(0x80 or 126)
                    frame.write((len ushr 8) and 0xFF)
                    frame.write(len and 0xFF)
                }
                else -> {
                    frame.write(0x80 or 127)
                    val len64 = len.toLong()
                    for (shift in 56 downTo 0 step 8) {
                        frame.write(((len64 ushr shift) and 0xFFL).toInt())
                    }
                }
            }

            val mask = ByteArray(4)
            rng.nextBytes(mask)
            frame.write(mask)

            val maskedPayload = ByteArray(len)
            for (i in 0 until len) {
                maskedPayload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
            }
            frame.write(maskedPayload)

            out.write(frame.toByteArray())
            out.flush()
        }
    }

    @PluginMethod
    fun send(call: PluginCall) {
        val socketId = call.getString("id") ?: run {
            call.reject("Missing socket id")
            return
        }
        val data = call.getString("data") ?: run {
            call.reject("Missing data")
            return
        }
        val managed = sockets[socketId] ?: run {
            call.reject("Socket not connected")
            return
        }

        Thread {
            try {
                sendFrame(managed, 0x1, data.toByteArray(Charsets.UTF_8))
                call.resolve()
            } catch (e: Exception) {
                call.reject("Send failed: ${e.message}")
                closeInternal(socketId, notify = true)
            }
        }.start()
    }

    @PluginMethod
    fun close(call: PluginCall) {
        val socketId = call.getString("id") ?: ""
        closeInternal(socketId, notify = true)
        call.resolve()
    }

    private fun closeInternal(socketId: String, notify: Boolean) {
        val managed = sockets.remove(socketId) ?: return
        if (managed.closed) return
        managed.closed = true
        try {
            managed.socket.close()
        } catch (_: Exception) {}
        if (notify) {
            val evt = JSObject()
            evt.put("id", socketId)
            notifyListeners("wsClose", evt)
        }
    }

    override fun handleOnDestroy() {
        val keys = sockets.keys.toList()
        keys.forEach { closeInternal(it, notify = false) }
        super.handleOnDestroy()
    }
}
