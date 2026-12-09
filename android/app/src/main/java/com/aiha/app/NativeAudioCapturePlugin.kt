package com.aiha.app

import android.Manifest
import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Process
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.sqrt

/**
 * SOTA Native Android 16kHz PCM16 Audio Capture Plugin for Butler.
 *
 * Features:
 * 1. Hardware DSP pipeline (AudioSource.VOICE_COMMUNICATION + NoiseSuppressor + AEC + AGC)
 *    for superior noise rejection and echo cancellation on Samsung/Android multi-mic devices.
 * 2. Real-time adaptive ambient noise floor + near-field primary speaker tracking.
 * 3. Smart near-field speech gating: rejects distant TV/background chatter once the user
 *    finishes speaking so end-of-turn detection stays snappy even in noisy living rooms.
 * 4. Per-session resource isolation & strict error handling (no CPU busy-loop or cross-session DSP races).
 */
@CapacitorPlugin(
    name = "NativeAudioCapturePlugin",
    permissions = [
        Permission(
            alias = "microphone",
            strings = [Manifest.permission.RECORD_AUDIO]
        )
    ]
)
class NativeAudioCapturePlugin : Plugin() {

    private class AudioSessionResources(
        val sessionId: String,
        val record: AudioRecord,
        val noiseSuppressor: NoiseSuppressor?,
        val echoCanceler: AcousticEchoCanceler?,
        val gainControl: AutomaticGainControl?
    ) {
        private val released = AtomicBoolean(false)

        fun stopRecordingQuietly() {
            try {
                if (record.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                    record.stop()
                }
            } catch (_: Exception) {}
        }

        fun releaseOnce() {
            if (!released.compareAndSet(false, true)) return
            try { noiseSuppressor?.release() } catch (_: Exception) {}
            try { echoCanceler?.release() } catch (_: Exception) {}
            try { gainControl?.release() } catch (_: Exception) {}
            stopRecordingQuietly()
            try { record.release() } catch (_: Exception) {}
        }
    }

    private val lifecycleLock = Any()
    private val isCapturing = AtomicBoolean(false)
    @Volatile private var captureThread: Thread? = null
    @Volatile private var activeSession: AudioSessionResources? = null
    @Volatile private var currentSessionId: String = ""

    @PluginMethod
    fun hasPermission(call: PluginCall) {
        val granted = getPermissionState("microphone") == PermissionState.GRANTED
        val res = JSObject()
        res.put("granted", granted)
        call.resolve(res)
    }

    @PluginMethod
    fun requestMicPermission(call: PluginCall) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            val res = JSObject()
            res.put("granted", true)
            call.resolve(res)
            return
        }
        requestPermissionForAlias("microphone", call, "micPermissionCallback")
    }

    @PermissionCallback
    private fun micPermissionCallback(call: PluginCall) {
        val granted = getPermissionState("microphone") == PermissionState.GRANTED
        val res = JSObject()
        res.put("granted", granted)
        call.resolve(res)
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun start(call: PluginCall) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("Microfoontoegang niet verleend.")
            return
        }

        val sessionId = call.getString("sessionId") ?: "rec-${System.currentTimeMillis()}"
        val sampleRate = call.getInt("sampleRate", 16000) ?: 16000
        val nearFieldGateEnabled = call.getBoolean("nearFieldGate", true) ?: true

        synchronized(lifecycleLock) {
            stopInternalLocked()

            val channelConfig = AudioFormat.CHANNEL_IN_MONO
            val audioFormat = AudioFormat.ENCODING_PCM_16BIT
            val minBufBytes = AudioRecord.getMinBufferSize(sampleRate, channelConfig, audioFormat)
            if (minBufBytes == AudioRecord.ERROR || minBufBytes == AudioRecord.ERROR_BAD_VALUE) {
                call.reject("Kan AudioRecord buffer niet initialiseren.")
                return
            }

            // 100ms chunks -> 1600 samples = 3200 bytes at 16kHz mono PCM16
            val chunkSamples = max(sampleRate / 10, 320)
            val bufferSizeBytes = max(minBufBytes * 2, chunkSamples * 2 * 4)

            val record = createBestAudioRecord(sampleRate, channelConfig, audioFormat, bufferSizeBytes)
            if (record == null) {
                call.reject("Kon Android microfoon (AudioRecord) niet openen.")
                return
            }

            val audioSessionId = record.audioSessionId
            var ns: NoiseSuppressor? = null
            var aec: AcousticEchoCanceler? = null
            var agc: AutomaticGainControl? = null
            var nsEnabled = false
            var aecEnabled = false
            var agcEnabled = false

            try {
                if (NoiseSuppressor.isAvailable()) {
                    ns = NoiseSuppressor.create(audioSessionId)?.apply {
                        enabled = true
                        nsEnabled = enabled
                    }
                }
            } catch (_: Exception) {}

            try {
                if (AcousticEchoCanceler.isAvailable()) {
                    aec = AcousticEchoCanceler.create(audioSessionId)?.apply {
                        enabled = true
                        aecEnabled = enabled
                    }
                }
            } catch (_: Exception) {}

            try {
                if (AutomaticGainControl.isAvailable()) {
                    agc = AutomaticGainControl.create(audioSessionId)?.apply {
                        enabled = true
                        agcEnabled = enabled
                    }
                }
            } catch (_: Exception) {}

            val resources = AudioSessionResources(sessionId, record, ns, aec, agc)

            try {
                record.startRecording()
            } catch (e: Exception) {
                resources.releaseOnce()
                call.reject("Kon opname niet starten: ${e.message}")
                return
            }

            activeSession = resources
            currentSessionId = sessionId
            isCapturing.set(true)

            val thread = Thread({
                Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
                runCaptureLoop(resources, chunkSamples, nearFieldGateEnabled)
            }, "ButlerAudioCapture-$sessionId")
            captureThread = thread
            thread.start()

            val res = JSObject()
            res.put("started", true)
            res.put("sessionId", sessionId)
            res.put("sampleRate", sampleRate)
            res.put("noiseSuppressor", nsEnabled)
            res.put("echoCanceler", aecEnabled)
            res.put("gainControl", agcEnabled)
            call.resolve(res)
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        stopInternal()
        val res = JSObject()
        res.put("stopped", true)
        call.resolve(res)
    }

    @SuppressLint("MissingPermission")
    private fun createBestAudioRecord(
        sampleRate: Int,
        channelConfig: Int,
        audioFormat: Int,
        bufferSizeBytes: Int
    ): AudioRecord? {
        val sources = intArrayOf(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC
        )
        for (source in sources) {
            var candidate: AudioRecord? = null
            try {
                candidate = AudioRecord(source, sampleRate, channelConfig, audioFormat, bufferSizeBytes)
                if (candidate.state == AudioRecord.STATE_INITIALIZED) {
                    return candidate
                }
                candidate.release()
            } catch (_: Exception) {
                try { candidate?.release() } catch (_: Exception) {}
            }
        }
        return null
    }

    private fun runCaptureLoop(
        resources: AudioSessionResources,
        chunkSamples: Int,
        nearFieldGateEnabled: Boolean
    ) {
        val sessionId = resources.sessionId
        val record = resources.record
        val shortBuf = ShortArray(chunkSamples)
        val outShortBuf = ShortArray(chunkSamples)
        val byteBuffer = ByteBuffer.allocate(chunkSamples * 2).order(ByteOrder.LITTLE_ENDIAN)

        // Adaptive near-field voice tracker state
        var frameCount = 0
        var noiseFloorDb = -52.0
        var speakerPeakDb = -20.0
        var hasUserSpoken = false
        var hangoverFrames = 0
        var consecutiveNonSpeechFrames = 0
        var speechFramesCount = 0
        var speechDbSum = 0.0
        var consecutiveZeroReads = 0

        try {
            while (isCapturing.get() && currentSessionId == sessionId) {
                val read = record.read(shortBuf, 0, chunkSamples)
                if (read < 0) {
                    // Any negative AudioRecord return code (ERROR, ERROR_BAD_VALUE, ERROR_INVALID_OPERATION, ERROR_DEAD_OBJECT)
                    if (isCapturing.get() && currentSessionId == sessionId) {
                        val errEvt = JSObject()
                        errEvt.put("sessionId", sessionId)
                        errEvt.put("message", "AudioRecord read error ($read)")
                        notifyListeners("audioError", errEvt)
                    }
                    break
                }
                if (read == 0) {
                    consecutiveZeroReads++
                    if (consecutiveZeroReads >= 50) {
                        if (isCapturing.get() && currentSessionId == sessionId) {
                            val errEvt = JSObject()
                            errEvt.put("sessionId", sessionId)
                            errEvt.put("message", "AudioRecord stalled (0 bytes)")
                            notifyListeners("audioError", errEvt)
                        }
                        break
                    }
                    try { Thread.sleep(10) } catch (_: InterruptedException) { break }
                    continue
                }
                consecutiveZeroReads = 0

                frameCount++

                // Compute RMS & peak amplitude for this 100ms chunk
                var sumSq = 0.0
                var maxAbs = 0
                for (i in 0 until read) {
                    val s = shortBuf[i].toInt()
                    val a = abs(s)
                    if (a > maxAbs) maxAbs = a
                    sumSq += s.toDouble() * s.toDouble()
                }
                val rmsNorm = sqrt(sumSq / read.toDouble()) / 32768.0
                val db = 20.0 * log10(max(rmsNorm, 1e-6))

                // Seed ambient noise floor during the initial 200ms (2 frames)
                if (frameCount <= 2) {
                    noiseFloorDb = if (frameCount == 1) {
                        db.coerceIn(-68.0, -24.0)
                    } else {
                        ((noiseFloorDb + db) * 0.5).coerceIn(-68.0, -24.0)
                    }
                }

                val baseThresholdDb = max(noiseFloorDb + 8.0, -47.0)
                val thresholdDb = if (!hasUserSpoken || !nearFieldGateEnabled) {
                    baseThresholdDb
                } else {
                    val nearFieldFloor = (speakerPeakDb - 16.0).coerceIn(-46.0, -25.0)
                    max(noiseFloorDb + 7.0, nearFieldFloor)
                }

                val isRawSpeech = db >= thresholdDb && maxAbs > 240
                if (isRawSpeech) {
                    if (!hasUserSpoken) {
                        hasUserSpoken = true
                        speakerPeakDb = db.coerceIn(-42.0, -4.0)
                    } else {
                        speakerPeakDb = if (db > speakerPeakDb) {
                            (speakerPeakDb * 0.6 + db * 0.4).coerceAtMost(-3.0)
                        } else {
                            (speakerPeakDb * 0.96 + db * 0.04).coerceAtLeast(-42.0)
                        }
                    }
                    hangoverFrames = 3
                    consecutiveNonSpeechFrames = 0
                    speechFramesCount++
                    speechDbSum += db
                } else {
                    if (hangoverFrames > 0) {
                        hangoverFrames--
                    } else {
                        consecutiveNonSpeechFrames++
                        if (db < thresholdDb - 1.5) {
                            noiseFloorDb = (noiseFloorDb * 0.93 + db * 0.07).coerceIn(-68.0, -22.0)
                        }
                        if (hasUserSpoken && consecutiveNonSpeechFrames > 10) {
                            speakerPeakDb = max(speakerPeakDb - 0.12, noiseFloorDb + 10.0)
                        }
                    }
                }

                val isNearFieldSpeech = isRawSpeech || hangoverFrames > 0

                val shouldAttenuateBackground = nearFieldGateEnabled &&
                    hasUserSpoken &&
                    !isNearFieldSpeech &&
                    consecutiveNonSpeechFrames >= 4 &&
                    db < thresholdDb - 2.0

                val gain = if (shouldAttenuateBackground) 0.16 else 1.0

                byteBuffer.clear()
                if (gain == 1.0) {
                    for (i in 0 until read) {
                        byteBuffer.putShort(shortBuf[i])
                    }
                } else {
                    for (i in 0 until read) {
                        val scaled = (shortBuf[i] * gain).toInt().coerceIn(-32768, 32767).toShort()
                        outShortBuf[i] = scaled
                        byteBuffer.putShort(scaled)
                    }
                }

                val pcmBytes = ByteArray(read * 2)
                byteBuffer.flip()
                byteBuffer.get(pcmBytes)
                val pcmBase64 = Base64.encodeToString(pcmBytes, Base64.NO_WRAP)

                val snr = db - noiseFloorDb
                val level = ((snr + 2.0) / 34.0 * 100.0).toInt().coerceIn(0, 100)

                val avgSpeechDb = if (speechFramesCount > 0) speechDbSum / speechFramesCount else db
                val isWhisper = hasUserSpoken &&
                    speechFramesCount >= 3 &&
                    noiseFloorDb < -44.0 &&
                    avgSpeechDb in -46.0..-31.0

                val evt = JSObject()
                evt.put("sessionId", sessionId)
                evt.put("pcmBase64", pcmBase64)
                evt.put("db", (db * 10.0).toInt() / 10.0)
                evt.put("noiseFloorDb", (noiseFloorDb * 10.0).toInt() / 10.0)
                evt.put("speakerPeakDb", (speakerPeakDb * 10.0).toInt() / 10.0)
                evt.put("level", level)
                evt.put("isNearFieldSpeech", isNearFieldSpeech)
                evt.put("isWhisper", isWhisper)
                notifyListeners("audioChunk", evt)
            }
        } catch (e: Exception) {
            if (isCapturing.get() && currentSessionId == sessionId) {
                val errEvt = JSObject()
                errEvt.put("sessionId", sessionId)
                errEvt.put("message", e.message ?: "Audio capture error")
                notifyListeners("audioError", errEvt)
            }
        } finally {
            // Only releases THIS session's own resources (never touches a newer session)
            resources.releaseOnce()
        }
    }

    private fun stopInternal() {
        synchronized(lifecycleLock) {
            stopInternalLocked()
        }
    }

    private fun stopInternalLocked() {
        isCapturing.set(false)
        currentSessionId = ""
        val session = activeSession
        activeSession = null
        session?.stopRecordingQuietly()

        val t = captureThread
        captureThread = null
        if (t != null && t != Thread.currentThread()) {
            try {
                t.interrupt()
                t.join(500)
            } catch (_: InterruptedException) {}
        }
        // Only release here if the capture thread already exited; otherwise its finally block releases safely
        if (t == null || !t.isAlive) {
            session?.releaseOnce()
        }
    }

    override fun handleOnDestroy() {
        stopInternal()
        super.handleOnDestroy()
    }
}
