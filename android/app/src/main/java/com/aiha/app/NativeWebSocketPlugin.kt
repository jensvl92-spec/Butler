package com.aiha.app

import android.os.Build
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
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * Pure-Kotlin RFC 6455 WebSocket bridge for Android Capacitor.
 * - Strict FIFO ordered writes via per-socket single-threaded executor
 * - Handshake timeout + proper SNI & HTTPS hostname verification for wss://
 * - Cancellation tracking for in-flight connections and 32MB fragmented frame cap
 */
@CapacitorPlugin(name = "NativeWebSocketPlugin")
class NativeWebSocketPlugin : Plugin() {

    private class ManagedSocket(
        val id: String,
        val socket: Socket,
        val output: OutputStream,
        val writeExecutor: ExecutorService = Executors.newSingleThreadExecutor(),
        val writeLock: Any = Any(),
        val closed: AtomicBoolean = AtomicBoolean(false)
    )

    private val sockets = ConcurrentHashMap<String, ManagedSocket>()
    private val pendingConnectSockets = ConcurrentHashMap<String, Socket>()
    private val cancelledIds = ConcurrentHashMap.newKeySet<String>()
    private val rng = SecureRandom()

    companion object {
        private const val MAX_FRAME_BYTES = 32 * 1024 * 1024
        private const val CONNECT_TIMEOUT_MS = 10000
    }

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
        cancelledIds.remove(socketId)

        val callSettled = AtomicBoolean(false)

        Thread({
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
                    val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
                    val sslSocket = factory.createSocket() as SSLSocket
                    pendingConnectSockets[socketId] = sslSocket
                    if (cancelledIds.contains(socketId)) {
                        try { sslSocket.close() } catch (_: Exception) {}
                        throw IllegalStateException("Connection cancelled")
                    }
                    sslSocket.connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS)
                    val sslParams = sslSocket.sslParameters
                    sslParams.endpointIdentificationAlgorithm = "HTTPS"
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && !host.matches(Regex("^[0-9.]+$")) && !host.contains(":")) {
                        sslParams.serverNames = listOf(SNIHostName(host))
                    }
                    sslSocket.sslParameters = sslParams
                    sslSocket.soTimeout = CONNECT_TIMEOUT_MS
                    sslSocket.startHandshake()
                    sslSocket
                } else {
                    val plainSocket = Socket()
                    pendingConnectSockets[socketId] = plainSocket
                    if (cancelledIds.contains(socketId)) {
                        try { plainSocket.close() } catch (_: Exception) {}
                        throw IllegalStateException("Connection cancelled")
                    }
                    plainSocket.connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS)
                    plainSocket
                }

                sock = connectedSock
                connectedSock.tcpNoDelay = true
                // Enforce timeout during HTTP 101 handshake so stalled servers never hang forever
                connectedSock.soTimeout = CONNECT_TIMEOUT_MS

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

                if (cancelledIds.remove(socketId)) {
                    throw IllegalStateException("Connection cancelled during handshake")
                }

                // Upgrade succeeded -> disable read timeout for persistent WebSocket stream
                connectedSock.soTimeout = 0
                pendingConnectSockets.remove(socketId)

                val managed = ManagedSocket(socketId, connectedSock, out)
                sockets[socketId] = managed

                if (callSettled.compareAndSet(false, true)) {
                    val openRes = JSObject()
                    openRes.put("id", socketId)
                    call.resolve(openRes)
                }

                val openEvt = JSObject()
                openEvt.put("id", socketId)
                notifyListeners("wsOpen", openEvt)

                readLoop(managed, input)
            } catch (e: Exception) {
                pendingConnectSockets.remove(socketId)
                try { sock?.close() } catch (_: Exception) {}
                val wasCancelled = cancelledIds.remove(socketId)
                val managed = sockets.remove(socketId)
                if (managed != null) {
                    managed.closed.set(true)
                    managed.writeExecutor.shutdownNow()
                }
                if (callSettled.compareAndSet(false, true)) {
                    call.reject("WebSocket connect failed: ${e.message}")
                }
                if (!wasCancelled) {
                    val errEvt = JSObject()
                    errEvt.put("id", socketId)
                    errEvt.put("message", e.message ?: "WebSocket error")
                    notifyListeners("wsError", errEvt)

                    val closeEvt = JSObject()
                    closeEvt.put("id", socketId)
                    notifyListeners("wsClose", closeEvt)
                }
            }
        }, "ButlerWS-$socketId").start()
    }

    private fun readLoop(managed: ManagedSocket, input: DataInputStream) {
        val fragmentBuffer = ByteArrayOutputStream()
        var fragmentOpcode = -1

        try {
            while (!managed.closed.get()) {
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

                if (payloadLen < 0 || payloadLen > MAX_FRAME_BYTES) {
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
                        managed.writeExecutor.execute {
                            try { sendFrame(managed, 0xA, payload) } catch (_: Exception) {}
                        }
                    }
                    0xA -> { // Pong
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
                            if (fragmentBuffer.size() + payload.size > MAX_FRAME_BYTES) {
                                throw IllegalStateException("Fragmented WebSocket message exceeded 32MB limit")
                            }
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
            if (!managed.closed.get()) {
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
            if (managed.closed.get()) throw IllegalStateException("Socket closed")
            val out = managed.output
            val frame = ByteArrayOutputStream(payload.size + 14)

            frame.write(0x80 or (opcode and 0x0F))

            val len = payload.size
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
        if (managed.closed.get() || managed.writeExecutor.isShutdown) {
            call.reject("Socket closed")
            return
        }

        try {
            managed.writeExecutor.execute {
                try {
                    sendFrame(managed, 0x1, data.toByteArray(Charsets.UTF_8))
                    call.resolve()
                } catch (e: Exception) {
                    call.reject("Send failed: ${e.message}")
                    closeInternal(socketId, notify = true)
                }
            }
        } catch (e: Exception) {
            call.reject("Send rejected: ${e.message}")
        }
    }

    @PluginMethod
    fun close(call: PluginCall) {
        val socketId = call.getString("id") ?: ""
        closeInternal(socketId, notify = true)
        call.resolve()
    }

    private fun closeInternal(socketId: String, notify: Boolean) {
        if (socketId.isEmpty()) return
        val pending = pendingConnectSockets.remove(socketId)
        if (pending != null) {
            cancelledIds.add(socketId)
            try { pending.close() } catch (_: Exception) {}
        }

        val managed = sockets.remove(socketId) ?: return
        if (!managed.closed.compareAndSet(false, true)) return
        managed.writeExecutor.shutdownNow()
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
        pendingConnectSockets.keys.toList().forEach { closeInternal(it, notify = false) }
        sockets.keys.toList().forEach { closeInternal(it, notify = false) }
        super.handleOnDestroy()
    }
}
