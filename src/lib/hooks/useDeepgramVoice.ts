/**
 * useDeepgramVoice - SOTA Streaming Speech-to-Text hook for Android/iOS & Web
 *
 * ARCHITECTURE (Butler Voice v3.8):
 * 1. Primary SOTA Engine: Deepgram Nova-3 Streaming over authenticated Supabase WebSocket proxy
 *    - Android: Native Kotlin `NativeAudioCapturePlugin` (16kHz PCM16, AudioSource.VOICE_COMMUNICATION,
 *      hardware NoiseSuppressor + AEC + AGC, adaptive noise-floor & near-field primary-speaker gate).
 *    - Web: Web Audio API 16kHz PCM16 downsampler with echoCancellation + noiseSuppression + adaptive gate.
 *    - Parallel mic pre-buffering (up to 2s) while WebSocket handshakes -> ZERO clipped first word!
 *    - Unlimited multi-sentence accumulation (up to 120s safety cap) -> NEVER cuts off long commands!
 *    - Hybrid Acoustic + Semantic End-of-Turn detection (turnDetector.ts):
 *        * Complete short command ("Doe de lamp uit.") -> ~550-650ms snappy submit.
 *        * Mid-thought pause ("Zet morgen om...", "en...", "omdat...") -> ~2.4s generous window.
 *        * Active near-field speech cancels any pending timer immediately.
 *    - Background noise / TV / nearby conversation rejection:
 *        * Near-field dB gate (hardware DSP + speaker peak tracking) + Deepgram speaker diarization lock.
 *    - Clean `{ type: 'finalize' }` flush on stop -> ZERO clipped last word + instant Deepgram close.
 *    - Optional Push-to-Talk hold mode (`setHoldMode(true/false)`): suspends auto-stop while held.
 *
 * 2. Automatic Instant Fallback:
 *    - If Deepgram is unavailable/offline or user selects "Apparaat" in Settings, transparently
 *      falls back to Android `@capacitor-community/speech-recognition` (with last-word preservation)
 *      or Browser Web Speech API without requiring a second tap.
 */

import { useState, useRef, useCallback, useEffect } from 'react';
import { Capacitor, registerPlugin, PluginListenerHandle } from '@capacitor/core';
import { SpeechRecognition } from '@capacitor-community/speech-recognition';
import { supabase, supabaseUrl, isSupabaseConfigured } from '../supabase';
import { logger } from '../../utils/logger';
import { isAndroidNative, isTauriDesktop } from '../../utils/platform';
import { fetchWithTimeout } from '../../utils/home-assistant';
import {
    getSTTConfig,
    createSpeakerLockState,
    filterTranscriptByPrimarySpeaker,
    computeEndOfTurnDelayMs,
    DeepgramWord,
    SpeakerLockState
} from '../../utils/turnDetector';

interface NativeAudioCapturePluginInterface {
    hasPermission(): Promise<{ granted: boolean }>;
    requestMicPermission(): Promise<{ granted: boolean }>;
    start(opts: { sessionId: string; sampleRate?: number; nearFieldGate?: boolean }): Promise<{
        started: boolean;
        sessionId: string;
        sampleRate: number;
        noiseSuppressor?: boolean;
        echoCanceler?: boolean;
        gainControl?: boolean;
    }>;
    stop(): Promise<{ stopped: boolean }>;
    addListener(
        eventName: 'audioChunk',
        listenerFunc: (evt: {
            sessionId: string;
            pcmBase64: string;
            db: number;
            noiseFloorDb: number;
            speakerPeakDb: number;
            level: number;
            isNearFieldSpeech: boolean;
            isWhisper: boolean;
        }) => void
    ): Promise<PluginListenerHandle>;
    addListener(
        eventName: 'audioError',
        listenerFunc: (evt: { sessionId: string; message: string }) => void
    ): Promise<PluginListenerHandle>;
}

const NativeAudioCapturePlugin = registerPlugin<NativeAudioCapturePluginInterface>('NativeAudioCapturePlugin');

interface UseDeepgramVoiceProps {
    onTranscript: (text: string) => void;
    onFinalTranscript: (text: string) => void;
    language?: string;
}

function raceTimeout<T>(promise: Promise<T>, ms = 350): Promise<T | void> {
    return Promise.race([
        promise.catch(() => undefined),
        new Promise<void>(resolve => setTimeout(resolve, ms))
    ]);
}

function base64ToUint8Array(base64: string): Uint8Array {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function downsampleToInt16(float32: Float32Array, inputSampleRate: number, targetSampleRate = 16000): Int16Array {
    if (inputSampleRate === targetSampleRate) {
        const out = new Int16Array(float32.length);
        for (let i = 0; i < float32.length; i++) {
            const s = Math.max(-1, Math.min(1, float32[i]));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        return out;
    }
    const ratio = inputSampleRate / targetSampleRate;
    const outLen = Math.max(1, Math.round(float32.length / ratio));
    const out = new Int16Array(outLen);
    let offsetResult = 0;
    let offsetBuffer = 0;
    while (offsetResult < outLen) {
        const nextOffsetBuffer = Math.min(float32.length, Math.round((offsetResult + 1) * ratio));
        let accum = 0;
        let count = 0;
        for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
            accum += float32[i];
            count++;
        }
        const avg = count > 0 ? accum / count : 0;
        const clamped = Math.max(-1, Math.min(1, avg));
        out[offsetResult] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
        offsetResult++;
        offsetBuffer = nextOffsetBuffer;
    }
    return out;
}

export function useDeepgramVoice({ onTranscript, onFinalTranscript, language }: UseDeepgramVoiceProps) {
    const [isListening, setIsListening] = useState(false);
    const [isConnecting, setIsConnecting] = useState(false);
    const [isFinalizing, setIsFinalizing] = useState(false);
    const [partialTranscript, setPartialTranscript] = useState('');
    const [error, setError] = useState<string>('');
    const [isWhisper, setIsWhisper] = useState(false);
    const [audioLevel, setAudioLevel] = useState(0);
    const [isHoldMode, setIsHoldModeState] = useState(false);
    const [activeEngine, setActiveEngine] = useState<'deepgram' | 'native' | null>(null);

    const isListeningRef = useRef<boolean>(false);
    const isConnectingRef = useRef<boolean>(false);
    const awaitingFinalResultsRef = useRef<boolean>(false);
    const sessionIdRef = useRef<number>(0);
    const hasEmittedFinalRef = useRef<boolean>(false);
    const isStoppingRef = useRef<boolean>(false);
    const holdModeRef = useRef<boolean>(false);
    const activeEngineRef = useRef<'deepgram' | 'native' | null>(null);
    const isWhisperRef = useRef<boolean>(false);

    // Accumulated multi-sentence transcript state (supports unlimited length!)
    const committedSegmentsRef = useRef<string[]>([]);
    const interimTranscriptRef = useRef<string>('');
    const latestTranscriptRef = useRef<string>('');

    // Deepgram streaming transport & audio capture refs
    const dgWsRef = useRef<WebSocket | null>(null);
    const dgReadyRef = useRef<boolean>(false);
    const dgPreBufferRef = useRef<Uint8Array[]>([]);
    const nativeAudioListenersRef = useRef<PluginListenerHandle[]>([]);
    const nativeAudioActiveRef = useRef<boolean>(false);
    const webAudioStreamRef = useRef<MediaStream | null>(null);
    const webAudioCtxRef = useRef<AudioContext | null>(null);
    const webAudioProcRef = useRef<ScriptProcessorNode | null>(null);
    const speakerLockRef = useRef<SpeakerLockState>(createSpeakerLockState());

    // Near-field & turn-detection signals
    const isNearFieldActiveRef = useRef<boolean>(false);
    const lastSpeechFinalRef = useRef<boolean>(false);
    const lastUtteranceEndRef = useRef<boolean>(false);
    const bgFilterEnabledRef = useRef<boolean>(true);

    // Timers
    const endOfTurnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const noSpeechTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const maxSessionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const connectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const finalResultsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const nativeWatchdogRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const audioLevelIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const webRecognitionRef = useRef<any>(null);
    const desktopRecorderRef = useRef<MediaRecorder | null>(null);
    const desktopRecorderCancelRef = useRef<boolean>(false);

    const callbacksRef = useRef({ onTranscript, onFinalTranscript });
    const effectiveLang = language && language.toLowerCase().startsWith('en') ? 'en-US' : 'nl-NL';
    const dgLang = effectiveLang.startsWith('en') ? 'en' : 'nl';

    useEffect(() => {
        callbacksRef.current = { onTranscript, onFinalTranscript };
    }, [onTranscript, onFinalTranscript]);

    const getCombinedTranscript = useCallback(() => {
        const parts = [...committedSegmentsRef.current];
        if (interimTranscriptRef.current.trim()) {
            parts.push(interimTranscriptRef.current.trim());
        }
        return parts.join(' ').replace(/\s+/g, ' ').trim();
    }, []);

    const clearTimers = useCallback(() => {
        if (endOfTurnTimerRef.current) {
            clearTimeout(endOfTurnTimerRef.current);
            endOfTurnTimerRef.current = null;
        }
        if (noSpeechTimerRef.current) {
            clearTimeout(noSpeechTimerRef.current);
            noSpeechTimerRef.current = null;
        }
        if (maxSessionTimerRef.current) {
            clearTimeout(maxSessionTimerRef.current);
            maxSessionTimerRef.current = null;
        }
        if (connectTimeoutRef.current) {
            clearTimeout(connectTimeoutRef.current);
            connectTimeoutRef.current = null;
        }
        if (finalResultsTimerRef.current) {
            clearTimeout(finalResultsTimerRef.current);
            finalResultsTimerRef.current = null;
        }
        if (nativeWatchdogRef.current) {
            clearInterval(nativeWatchdogRef.current);
            nativeWatchdogRef.current = null;
        }
        if (audioLevelIntervalRef.current) {
            clearInterval(audioLevelIntervalRef.current);
            audioLevelIntervalRef.current = null;
        }
        setAudioLevel(0);
    }, []);

    const stopAudioCaptureOnly = useCallback(async () => {
        // Stop Android NativeAudioCapturePlugin
        const listeners = nativeAudioListenersRef.current;
        nativeAudioListenersRef.current = [];
        listeners.forEach(h => {
            try { h.remove(); } catch { }
        });

        if (nativeAudioActiveRef.current) {
            nativeAudioActiveRef.current = false;
            try {
                await raceTimeout(NativeAudioCapturePlugin.stop(), 350);
            } catch { }
        }

        // Stop Web Audio PCM capture
        if (webAudioProcRef.current) {
            try {
                webAudioProcRef.current.onaudioprocess = null;
                webAudioProcRef.current.disconnect();
            } catch { }
            webAudioProcRef.current = null;
        }
        if (webAudioCtxRef.current) {
            const ctx = webAudioCtxRef.current;
            webAudioCtxRef.current = null;
            try { await raceTimeout(ctx.close(), 250); } catch { }
        }
        if (webAudioStreamRef.current) {
            webAudioStreamRef.current.getTracks().forEach(t => {
                try { t.stop(); } catch { }
            });
            webAudioStreamRef.current = null;
        }
        isNearFieldActiveRef.current = false;
        setAudioLevel(0);
    }, []);

    const closeDeepgramSocket = useCallback((sendCloseControl = true) => {
        const ws = dgWsRef.current;
        dgWsRef.current = null;
        dgReadyRef.current = false;
        dgPreBufferRef.current = [];
        if (ws) {
            try {
                ws.onopen = null;
                ws.onmessage = null;
                ws.onerror = null;
                ws.onclose = null;
                if (sendCloseControl && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'close' }));
                }
                if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                    ws.close();
                }
            } catch { }
        }
    }, []);

    const emitFinalOnce = useCallback((candidate: string) => {
        const trimmed = candidate.trim();
        if (!trimmed || hasEmittedFinalRef.current) return;
        hasEmittedFinalRef.current = true;
        committedSegmentsRef.current = [];
        interimTranscriptRef.current = '';
        latestTranscriptRef.current = '';
        setPartialTranscript('');
        logger.info('🎤 [Speech] Emitting final transcript:', trimmed);
        callbacksRef.current.onFinalTranscript(trimmed);
    }, []);

    const finalizeAndCleanup = useCallback(async (reason = 'manual') => {
        if (isStoppingRef.current && reason !== 'cleanup') return;
        isStoppingRef.current = true;
        sessionIdRef.current += 1;
        awaitingFinalResultsRef.current = false;
        holdModeRef.current = false;

        logger.info(`🎤 [Speech] Finalizing... (Engine: ${activeEngineRef.current || 'none'}, Reason: ${reason})`);
        clearTimers();

        const finalCandidate = (getCombinedTranscript() || latestTranscriptRef.current).trim();
        committedSegmentsRef.current = [];
        interimTranscriptRef.current = '';
        latestTranscriptRef.current = '';
        const shouldEmit = reason !== 'cleanup' && reason !== 'error' && reason !== 'cancel';

        const prevEngine = activeEngineRef.current;
        activeEngineRef.current = null;
        isListeningRef.current = false;
        isConnectingRef.current = false;

        if (reason !== 'cleanup') {
            setIsListening(false);
            setIsConnecting(false);
            setIsFinalizing(false);
            setIsHoldModeState(false);
            setActiveEngine(null);
            setPartialTranscript('');
        }

        try {
            await stopAudioCaptureOnly();
            closeDeepgramSocket(true);

            if (desktopRecorderRef.current) {
                desktopRecorderCancelRef.current = true;
                const rec = desktopRecorderRef.current;
                desktopRecorderRef.current = null;
                try {
                    if (rec.state !== 'inactive') rec.stop();
                } catch { }
            }

            if (prevEngine === 'native' || (!prevEngine && Capacitor.isNativePlatform())) {
                if (Capacitor.isNativePlatform()) {
                    await raceTimeout(SpeechRecognition.removeAllListeners(), 250);
                    await raceTimeout(SpeechRecognition.stop(), 300);
                } else if (webRecognitionRef.current) {
                    const rec = webRecognitionRef.current;
                    webRecognitionRef.current = null;
                    rec.onresult = null;
                    rec.onerror = null;
                    rec.onend = null;
                    try { rec.stop(); } catch { }
                }
            }
        } catch { }
        finally {
            isStoppingRef.current = false;
        }

        if (shouldEmit && finalCandidate) {
            emitFinalOnce(finalCandidate);
        }
    }, [clearTimers, closeDeepgramSocket, emitFinalOnce, getCombinedTranscript, stopAudioCaptureOnly]);

    // Soft stop: flushes Deepgram (`{ type: 'finalize' }`), Windows MediaRecorder Gemini STT,
    // or Android SpeechRecognizer (`stop()`) so the very last spoken word is ALWAYS captured!
    const stopListening = useCallback(async (reason = 'manual') => {
        if (reason === 'cleanup' || reason === 'error' || reason === 'cancel') {
            await finalizeAndCleanup(reason);
            return;
        }

        holdModeRef.current = false;
        setIsHoldModeState(false);

        if (desktopRecorderRef.current && desktopRecorderRef.current.state !== 'inactive' && !awaitingFinalResultsRef.current) {
            awaitingFinalResultsRef.current = true;
            setIsFinalizing(true);
            desktopRecorderCancelRef.current = false;
            try {
                desktopRecorderRef.current.stop();
            } catch {
                await finalizeAndCleanup(reason);
            }
            return;
        }

        if (activeEngineRef.current === 'deepgram' && isListeningRef.current && !awaitingFinalResultsRef.current) {
            const activeSessionId = sessionIdRef.current;
            awaitingFinalResultsRef.current = true;
            setIsFinalizing(true);

            if (endOfTurnTimerRef.current) {
                clearTimeout(endOfTurnTimerRef.current);
                endOfTurnTimerRef.current = null;
            }
            if (noSpeechTimerRef.current) {
                clearTimeout(noSpeechTimerRef.current);
                noSpeechTimerRef.current = null;
            }

            // Stop capturing new mic frames immediately (stops Deepgram billing & blocks trailing noise)
            await stopAudioCaptureOnly();
            if (sessionIdRef.current !== activeSessionId) return;

            const ws = dgWsRef.current;
            if (ws && ws.readyState === WebSocket.OPEN && dgReadyRef.current) {
                logger.info(`🎤 [Deepgram] Sending Finalize flush... (Reason: ${reason})`);
                try {
                    ws.send(JSON.stringify({ type: 'finalize' }));
                } catch { }

                if (finalResultsTimerRef.current) clearTimeout(finalResultsTimerRef.current);
                // Wait up to 480ms for Deepgram's final flushed words (`from_finalize: true` finishes even faster!)
                finalResultsTimerRef.current = setTimeout(() => {
                    if (sessionIdRef.current !== activeSessionId) return;
                    finalizeAndCleanup(`${reason}_dg_flush`);
                }, 480);
                return;
            }

            await finalizeAndCleanup(reason);
            return;
        }

        if (activeEngineRef.current === 'native' && Capacitor.isNativePlatform() && isListeningRef.current && !awaitingFinalResultsRef.current) {
            const activeSessionId = sessionIdRef.current;
            awaitingFinalResultsRef.current = true;
            setIsFinalizing(true);

            if (endOfTurnTimerRef.current) {
                clearTimeout(endOfTurnTimerRef.current);
                endOfTurnTimerRef.current = null;
            }
            if (noSpeechTimerRef.current) {
                clearTimeout(noSpeechTimerRef.current);
                noSpeechTimerRef.current = null;
            }

            logger.info(`🎤 [NativeSTT] Flushing Android recognizer for final word... (Reason: ${reason})`);
            SpeechRecognition.stop().catch(() => {});

            if (finalResultsTimerRef.current) clearTimeout(finalResultsTimerRef.current);
            finalResultsTimerRef.current = setTimeout(() => {
                if (sessionIdRef.current !== activeSessionId) return;
                finalizeAndCleanup(`${reason}_flush_timeout`);
            }, 600);
            return;
        }

        await finalizeAndCleanup(reason);
    }, [finalizeAndCleanup, stopAudioCaptureOnly]);

    // Schedule/reschedule hybrid semantic+acoustic end-of-turn timer for Deepgram streaming
    const scheduleDeepgramEndOfTurn = useCallback((activeSessionId: number, utteranceEnd = false) => {
        if (endOfTurnTimerRef.current) {
            clearTimeout(endOfTurnTimerRef.current);
            endOfTurnTimerRef.current = null;
        }
        if (sessionIdRef.current !== activeSessionId) return;
        if (awaitingFinalResultsRef.current || holdModeRef.current) return;
        if (isNearFieldActiveRef.current) return; // User is actively speaking close to mic -> never interrupt!

        const currentText = getCombinedTranscript();
        if (!currentText) return;

        const delayMs = computeEndOfTurnDelayMs({
            transcript: currentText,
            speechFinal: lastSpeechFinalRef.current,
            utteranceEnd: utteranceEnd || lastUtteranceEndRef.current
        });

        endOfTurnTimerRef.current = setTimeout(() => {
            if (sessionIdRef.current !== activeSessionId) return;
            if (awaitingFinalResultsRef.current || holdModeRef.current) return;
            if (isNearFieldActiveRef.current) return;
            if (getCombinedTranscript()) {
                logger.info(`🎤 [Deepgram] Smart end-of-turn reached after ${delayMs}ms`);
                stopListening('smart_end_of_turn');
            }
        }, delayMs);
    }, [getCombinedTranscript, stopListening]);

    // Push-to-Talk hold toggle: while held, auto-stop is suspended; on release, flushes & sends!
    const setHoldMode = useCallback((active: boolean) => {
        holdModeRef.current = active;
        setIsHoldModeState(active);
        if (active) {
            if (endOfTurnTimerRef.current) {
                clearTimeout(endOfTurnTimerRef.current);
                endOfTurnTimerRef.current = null;
            }
            if (noSpeechTimerRef.current) {
                clearTimeout(noSpeechTimerRef.current);
                noSpeechTimerRef.current = null;
            }
        } else if (isListeningRef.current && !awaitingFinalResultsRef.current) {
            stopListening('hold_release');
        }
    }, [stopListening]);

    // Cleanup on unmount ONLY
    useEffect(() => {
        return () => {
            finalizeAndCleanup('cleanup');
        };
    }, [finalizeAndCleanup]);

    // Fallback engine: Native Android SpeechRecognition or Browser Web Speech API
    const startFallbackNativeEngine = useCallback(async (currentSessionId: number) => {
        if (sessionIdRef.current !== currentSessionId) return;
        activeEngineRef.current = 'native';
        setActiveEngine('native');

        const resetFallbackSilenceTimer = () => {
            if (endOfTurnTimerRef.current) {
                clearTimeout(endOfTurnTimerRef.current);
                endOfTurnTimerRef.current = null;
            }
            if (noSpeechTimerRef.current) {
                clearTimeout(noSpeechTimerRef.current);
                noSpeechTimerRef.current = null;
            }
            if (holdModeRef.current) return;
            const silenceMs = Capacitor.isNativePlatform() ? 2800 : 1800;
            endOfTurnTimerRef.current = setTimeout(() => {
                if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current || holdModeRef.current) return;
                if (latestTranscriptRef.current.trim()) {
                    logger.info('🎤 [FallbackSTT] Silence fallback reached, flushing final results');
                    stopListening('silence');
                }
            }, silenceMs);
        };

        audioLevelIntervalRef.current = setInterval(() => {
            setAudioLevel(Math.floor(25 + Math.random() * 45));
        }, 150);

        if (Capacitor.isNativePlatform()) {
            const perms = await SpeechRecognition.checkPermissions();
            if (sessionIdRef.current !== currentSessionId) return;

            if (perms.speechRecognition !== 'granted') {
                const req = await SpeechRecognition.requestPermissions();
                if (sessionIdRef.current !== currentSessionId) return;
                if (req.speechRecognition !== 'granted') {
                    throw new Error('Microfoontoegang niet verleend.');
                }
            }

            const availableRes = await SpeechRecognition.available();
            if (sessionIdRef.current !== currentSessionId) return;
            if (!availableRes.available) {
                throw new Error('Spraakherkenning is niet beschikbaar op dit apparaat.');
            }

            await raceTimeout(SpeechRecognition.removeAllListeners(), 250);
            if (sessionIdRef.current !== currentSessionId) return;

            await SpeechRecognition.addListener('partialResults', (data: { matches: string[] }) => {
                if (sessionIdRef.current !== currentSessionId) return;
                if (data.matches && data.matches.length > 0) {
                    const recognized = (data.matches[0] || '').trim();
                    if (!recognized) return;

                    interimTranscriptRef.current = recognized;
                    const combined = getCombinedTranscript();
                    latestTranscriptRef.current = combined;
                    setPartialTranscript(combined);
                    callbacksRef.current.onTranscript(combined);

                    if (awaitingFinalResultsRef.current) {
                        if (finalResultsTimerRef.current) clearTimeout(finalResultsTimerRef.current);
                        finalResultsTimerRef.current = setTimeout(() => {
                            if (sessionIdRef.current !== currentSessionId) return;
                            finalizeAndCleanup('native_final_result');
                        }, 160);
                    } else {
                        resetFallbackSilenceTimer();
                    }
                }
            });

            await SpeechRecognition.addListener('listeningState', (data: { status: 'started' | 'stopped' }) => {
                if (sessionIdRef.current !== currentSessionId) return;
                logger.info(`🎤 [FallbackSTT] Native listeningState: ${data.status}`);
                if (data.status === 'started') {
                    isConnectingRef.current = false;
                    isListeningRef.current = true;
                    setIsConnecting(false);
                    setIsListening(true);
                } else if (data.status === 'stopped') {
                    if (!awaitingFinalResultsRef.current) {
                        awaitingFinalResultsRef.current = true;
                        setIsFinalizing(true);
                        if (endOfTurnTimerRef.current) {
                            clearTimeout(endOfTurnTimerRef.current);
                            endOfTurnTimerRef.current = null;
                        }
                        if (noSpeechTimerRef.current) {
                            clearTimeout(noSpeechTimerRef.current);
                            noSpeechTimerRef.current = null;
                        }
                        if (finalResultsTimerRef.current) clearTimeout(finalResultsTimerRef.current);
                        finalResultsTimerRef.current = setTimeout(() => {
                            if (sessionIdRef.current !== currentSessionId) return;
                            finalizeAndCleanup('native_stopped_grace');
                        }, 850);
                    }
                }
            });

            await SpeechRecognition.start({
                language: effectiveLang,
                maxResults: 1,
                prompt: effectiveLang.startsWith('nl') ? 'Spreek je vraag in...' : 'Speak your command...',
                popup: false,
                partialResults: true
            });

            if (sessionIdRef.current !== currentSessionId) return;

            isConnectingRef.current = false;
            isListeningRef.current = true;
            setIsConnecting(false);
            setIsListening(true);

            const startedAt = Date.now();
            nativeWatchdogRef.current = setInterval(async () => {
                if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current) return;
                if (Date.now() - startedAt < 2500) return;
                try {
                    const status = await SpeechRecognition.isListening();
                    if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current) return;
                    if (status && status.listening === false) {
                        awaitingFinalResultsRef.current = true;
                        setIsFinalizing(true);
                        if (finalResultsTimerRef.current) clearTimeout(finalResultsTimerRef.current);
                        finalResultsTimerRef.current = setTimeout(() => {
                            if (sessionIdRef.current !== currentSessionId) return;
                            finalizeAndCleanup('native_watchdog');
                        }, 700);
                    }
                } catch { }
            }, 950);

            noSpeechTimerRef.current = setTimeout(() => {
                if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current) return;
                finalizeAndCleanup('no_speech_timeout');
            }, 15000);
        } else if (isTauriDesktop()) {
            // Edge WebView2 in Tauri does not include Chromium's Google Web Speech backend.
            // Use MediaRecorder + live RMS voice-activity detection + Gemini Audio transcription!
            const geminiKey =
                (localStorage.getItem('butler.gemini_api_key') || (import.meta as any).env?.VITE_GEMINI_API_KEY || '').trim();
            if (!geminiKey) {
                throw new Error('Windows WebView2 ondersteunt geen browser-spraakherkenning. Zet Deepgram Nova-3 aan (Instellingen → Spraak) of vul je Gemini API-sleutel in.');
            }
            if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
                throw new Error('Microfoonopname wordt niet ondersteund op dit systeem.');
            }

            const stream = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
            });
            if (sessionIdRef.current !== currentSessionId) {
                stream.getTracks().forEach(t => t.stop());
                return;
            }
            webAudioStreamRef.current = stream;

            const preferredMime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
                ? 'audio/webm;codecs=opus'
                : MediaRecorder.isTypeSupported('audio/webm')
                    ? 'audio/webm'
                    : '';
            const recorder = preferredMime
                ? new MediaRecorder(stream, { mimeType: preferredMime })
                : new MediaRecorder(stream);
            desktopRecorderRef.current = recorder;
            desktopRecorderCancelRef.current = false;

            const chunks: BlobPart[] = [];
            recorder.ondataavailable = (ev) => {
                if (ev.data && ev.data.size > 0) chunks.push(ev.data);
            };

            // Live RMS metering + automatic end-of-speech detection (1.6s silence after speech)
            const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
            const audioCtx = AudioCtx ? new AudioCtx() : null;
            webAudioCtxRef.current = audioCtx;
            let heardSpeech = false;
            let lastSpeechAt = Date.now();
            if (audioCtx) {
                const src = audioCtx.createMediaStreamSource(stream);
                const analyser = audioCtx.createAnalyser();
                analyser.fftSize = 1024;
                src.connect(analyser);
                const dataArr = new Float32Array(analyser.fftSize);
                if (audioLevelIntervalRef.current) clearInterval(audioLevelIntervalRef.current);
                audioLevelIntervalRef.current = setInterval(() => {
                    if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current) return;
                    analyser.getFloatTimeDomainData(dataArr);
                    let sumSq = 0;
                    for (let i = 0; i < dataArr.length; i++) sumSq += dataArr[i] * dataArr[i];
                    const rms = Math.sqrt(sumSq / dataArr.length);
                    const db = rms > 1e-6 ? 20 * Math.log10(rms) : -90;
                    const level = Math.max(0, Math.min(100, Math.round(((db + 55) / 45) * 100)));
                    setAudioLevel(level);
                    if (db > -36) {
                        heardSpeech = true;
                        lastSpeechAt = Date.now();
                    } else if (heardSpeech && !holdModeRef.current && Date.now() - lastSpeechAt > 1650) {
                        stopListening('silence');
                    }
                }, 120);
            }

            recorder.onstop = async () => {
                desktopRecorderRef.current = null;
                await stopAudioCaptureOnly();
                if (desktopRecorderCancelRef.current || sessionIdRef.current !== currentSessionId) {
                    return;
                }
                const audioBlob = new Blob(chunks, { type: preferredMime || 'audio/webm' });
                if (audioBlob.size < 1200) {
                    await finalizeAndCleanup('empty_audio');
                    return;
                }
                try {
                    const arrBuf = await audioBlob.arrayBuffer();
                    const bytes = new Uint8Array(arrBuf);
                    let bin = '';
                    for (let i = 0; i < bytes.length; i += 0x8000) {
                        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
                    }
                    const base64Audio = btoa(bin);
                    const cleanMime = (preferredMime || 'audio/webm').split(';')[0];
                    const sttModels = ['gemini-2.5-flash-lite', 'gemini-2.5-flash'];
                    let transcript = '';

                    for (const model of sttModels) {
                        const res = await fetchWithTimeout(
                            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
                            {
                                method: 'POST',
                                headers: {
                                    'Content-Type': 'application/json',
                                    'x-goog-api-key': geminiKey
                                },
                                body: JSON.stringify({
                                    contents: [{
                                        role: 'user',
                                        parts: [
                                            {
                                                text: `Transcribe the spoken audio verbatim in ${effectiveLang.startsWith('nl') ? 'Dutch' : 'English'}. Return ONLY the spoken transcript with natural punctuation, no commentary or quotes. If there is no speech, return an empty string.`
                                            },
                                            {
                                                inlineData: {
                                                    mimeType: cleanMime,
                                                    data: base64Audio
                                                }
                                            }
                                        ]
                                    }]
                                })
                            },
                            20000
                        );
                        if (!res.ok) continue;
                        const data = await res.json();
                        const text = (data?.candidates?.[0]?.content?.parts || [])
                            .map((p: any) => p?.text || '')
                            .join('')
                            .trim();
                        if (text) {
                            transcript = text;
                            break;
                        }
                    }

                    if (sessionIdRef.current !== currentSessionId) return;
                    if (transcript) {
                        latestTranscriptRef.current = transcript;
                        interimTranscriptRef.current = transcript;
                        setPartialTranscript(transcript);
                        callbacksRef.current.onTranscript(transcript);
                    }
                    await finalizeAndCleanup('desktop_gemini_stt');
                } catch (transErr: any) {
                    logger.error('🎤 [DesktopGeminiSTT] Transcription failed:', transErr);
                    setError(transErr?.message || 'Kon spraak niet transcriberen.');
                    await finalizeAndCleanup('error');
                }
            };

            recorder.start(250);
            isConnectingRef.current = false;
            isListeningRef.current = true;
            setIsConnecting(false);
            setIsListening(true);

            noSpeechTimerRef.current = setTimeout(() => {
                if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current || holdModeRef.current) return;
                if (!heardSpeech) {
                    finalizeAndCleanup('no_speech_timeout');
                }
            }, 12000);
        } else {
            const SpeechRecognitionClass = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
            if (!SpeechRecognitionClass) {
                throw new Error('Spraakherkenning wordt niet ondersteund in deze browser.');
            }

            const recognition = new SpeechRecognitionClass();
            webRecognitionRef.current = recognition;
            recognition.continuous = true;
            recognition.interimResults = true;
            recognition.lang = effectiveLang;

            recognition.onstart = () => {
                if (sessionIdRef.current !== currentSessionId) return;
                isConnectingRef.current = false;
                isListeningRef.current = true;
                setIsConnecting(false);
                setIsListening(true);
            };

            recognition.onresult = (event: any) => {
                if (sessionIdRef.current !== currentSessionId) return;
                let fullTranscript = '';
                for (let i = 0; i < event.results.length; ++i) {
                    fullTranscript += event.results[i][0]?.transcript || '';
                }
                const current = fullTranscript.trim();
                if (current) {
                    interimTranscriptRef.current = current;
                    latestTranscriptRef.current = current;
                    setPartialTranscript(current);
                    callbacksRef.current.onTranscript(current);
                    resetFallbackSilenceTimer();
                }
            };

            recognition.onerror = (event: any) => {
                if (sessionIdRef.current !== currentSessionId) return;
                if (event.error !== 'no-speech' && event.error !== 'aborted') {
                    setError(`Spraakfout: ${event.error}`);
                }
                finalizeAndCleanup('error');
            };

            recognition.onend = () => {
                if (sessionIdRef.current !== currentSessionId) return;
                finalizeAndCleanup('end');
            };

            recognition.start();
        }
    }, [effectiveLang, finalizeAndCleanup, getCombinedTranscript, stopAudioCaptureOnly, stopListening]);

    // Primary SOTA Engine: Continuous 16kHz PCM16 Streaming to Deepgram Nova-3
    const startDeepgramStreamingEngine = useCallback(async (currentSessionId: number, backgroundFilter: boolean): Promise<boolean> => {
        const { data: sessionData } = await supabase.auth.getSession();
        const jwt = sessionData?.session?.access_token;
        if (!jwt) {
            logger.info('🎤 [Deepgram] No Supabase session JWT — using device STT fallback');
            return false;
        }

        if (!isSupabaseConfigured || !supabaseUrl) {
            logger.info('🎤 [Deepgram] Supabase URL not configured — using device STT fallback');
            return false;
        }
        const sbUrl = supabaseUrl.replace(/\/+$/, '');
        const wsBase = sbUrl.replace(/^http(s?):\/\//i, 'ws$1://');
        const params = new URLSearchParams({
            language: dgLang,
            encoding: 'linear16',
            sample_rate: '16000',
            endpointing: '500',
            utterance_end_ms: '1200',
            diarize: backgroundFilter ? 'true' : 'false',
            token: jwt
        });
        const wsUrl = `${wsBase}/functions/v1/deepgram-stt?${params.toString()}`;

        // Step 1: Ensure mic permission before opening Deepgram WebSocket (never bill if permission denied!)
        // NativeAudioCapturePlugin is Android-only (Kotlin hardware DSP); iOS/iPadOS & Windows Tauri use WebAudio 16kHz PCM16.
        if (isAndroidNative()) {
            try {
                const perm = await NativeAudioCapturePlugin.hasPermission();
                if (sessionIdRef.current !== currentSessionId) return true;
                if (!perm.granted) {
                    const req = await NativeAudioCapturePlugin.requestMicPermission();
                    if (sessionIdRef.current !== currentSessionId) return true;
                    if (!req.granted) {
                        throw new Error('Microfoontoegang niet verleend.');
                    }
                }
            } catch (permErr: any) {
                // Plugin missing (older APK binary without NativeAudioCapturePlugin) -> seamless fallback!
                const msg = permErr?.message || String(permErr);
                if (msg.toLowerCase().includes('not implemented') || msg.toLowerCase().includes('plugin')) {
                    logger.warn('🎤 [Deepgram] NativeAudioCapturePlugin unavailable on this build — falling back to Android STT');
                    return false;
                }
                throw permErr;
            }
        } else {
            if (!navigator.mediaDevices?.getUserMedia) {
                return false;
            }
        }

        activeEngineRef.current = 'deepgram';
        setActiveEngine('deepgram');
        bgFilterEnabledRef.current = backgroundFilter;
        speakerLockRef.current = createSpeakerLockState();
        dgReadyRef.current = false;
        dgPreBufferRef.current = [];
        isNearFieldActiveRef.current = false;
        lastSpeechFinalRef.current = false;
        lastUtteranceEndRef.current = false;

        let fallbackTriggered = false;
        const triggerFallback = async (why: string, allowWhenReady = false) => {
            if (fallbackTriggered || sessionIdRef.current !== currentSessionId) return;
            if (!allowWhenReady && dgReadyRef.current) return;
            fallbackTriggered = true;
            logger.warn(`🎤 [Deepgram] ${why} — switching seamlessly to device STT fallback`);
            if (connectTimeoutRef.current) {
                clearTimeout(connectTimeoutRef.current);
                connectTimeoutRef.current = null;
            }
            await stopAudioCaptureOnly();
            closeDeepgramSocket(false);
            if (sessionIdRef.current !== currentSessionId) return;
            try {
                await startFallbackNativeEngine(currentSessionId);
            } catch (fbErr: any) {
                if (sessionIdRef.current === currentSessionId) {
                    setError(fbErr?.message || 'Kon spraakherkenning niet starten');
                    finalizeAndCleanup('error');
                }
            }
        };
        const triggerFallbackIfNotReady = (why: string) => triggerFallback(why, false);

        const handleAudioFrame = (
            pcmBytes: Uint8Array,
            level: number,
            isNearFieldSpeech: boolean,
            whisperDetected: boolean
        ) => {
            if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current) return;

            setAudioLevel(level);
            if (whisperDetected !== isWhisperRef.current) {
                isWhisperRef.current = whisperDetected;
                setIsWhisper(whisperDetected);
            }

            const wasNearField = isNearFieldActiveRef.current;
            isNearFieldActiveRef.current = isNearFieldSpeech;

            if (isNearFieldSpeech) {
                // User is speaking close to the mic -> cancel any pending end-of-turn / no-speech timer!
                if (endOfTurnTimerRef.current) {
                    clearTimeout(endOfTurnTimerRef.current);
                    endOfTurnTimerRef.current = null;
                }
                if (noSpeechTimerRef.current) {
                    clearTimeout(noSpeechTimerRef.current);
                    noSpeechTimerRef.current = null;
                }
            } else if (wasNearField && !isNearFieldSpeech) {
                // Transition: user just paused/stopped speaking -> kick off semantic end-of-turn timer!
                scheduleDeepgramEndOfTurn(currentSessionId, false);
            }

            const ws = dgWsRef.current;
            if (ws && ws.readyState === WebSocket.OPEN && dgReadyRef.current) {
                try {
                    ws.send(pcmBytes.buffer.slice(pcmBytes.byteOffset, pcmBytes.byteOffset + pcmBytes.byteLength));
                } catch { }
            } else {
                // Pre-buffer up to 2.0s (20 x 100ms chunks) so the first syllable is NEVER clipped!
                if (dgPreBufferRef.current.length < 20) {
                    dgPreBufferRef.current.push(pcmBytes);
                }
            }
        };

        // Step 2: Open WebSocket to Deepgram Nova-3 proxy
        const ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
        dgWsRef.current = ws;

        // 3.5s handshake timeout -> automatic fallback if network/Deepgram is unreachable
        connectTimeoutRef.current = setTimeout(() => {
            triggerFallbackIfNotReady('Connect timeout (3.5s)');
        }, 3500);

        ws.onmessage = (event) => {
            if (sessionIdRef.current !== currentSessionId) return;
            try {
                const msg = JSON.parse(typeof event.data === 'string' ? event.data : '');

                if (msg.type === 'ready') {
                    if (connectTimeoutRef.current) {
                        clearTimeout(connectTimeoutRef.current);
                        connectTimeoutRef.current = null;
                    }
                    dgReadyRef.current = true;
                    isConnectingRef.current = false;
                    isListeningRef.current = true;
                    setIsConnecting(false);
                    setIsListening(true);

                    // Flush pre-buffered audio frames immediately
                    const buffered = dgPreBufferRef.current;
                    dgPreBufferRef.current = [];
                    for (const chunk of buffered) {
                        if (ws.readyState === WebSocket.OPEN) {
                            try {
                                ws.send(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
                            } catch { }
                        }
                    }

                    logger.info(`🎤 [Deepgram] Nova-3 live (${dgLang}, flushed ${buffered.length} pre-buffered frames)`);

                    // Start 12s no-speech guard (prevent pocket billing if nothing is said)
                    noSpeechTimerRef.current = setTimeout(() => {
                        if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current || holdModeRef.current) return;
                        if (!getCombinedTranscript() && !isNearFieldActiveRef.current) {
                            logger.info('🎤 [Deepgram] No speech detected within 12s, closing cleanly');
                            finalizeAndCleanup('no_speech_timeout');
                        }
                    }, 12000);

                    // 120s safety cap (2 full minutes — effectively unlimited for voice commands)
                    maxSessionTimerRef.current = setTimeout(() => {
                        if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current) return;
                        logger.info('🎤 [Deepgram] Max 120s session cap reached, finalizing');
                        stopListening('max_duration');
                    }, 120000);
                    return;
                }

                if (msg.type === 'speech_started') {
                    if (noSpeechTimerRef.current) {
                        clearTimeout(noSpeechTimerRef.current);
                        noSpeechTimerRef.current = null;
                    }
                    return;
                }

                if (msg.type === 'utterance_end') {
                    lastUtteranceEndRef.current = true;
                    if (!awaitingFinalResultsRef.current && !holdModeRef.current && !isNearFieldActiveRef.current) {
                        scheduleDeepgramEndOfTurn(currentSessionId, true);
                    }
                    return;
                }

                if (msg.type === 'transcript') {
                    const words: DeepgramWord[] | undefined = Array.isArray(msg.words) ? msg.words : undefined;
                    const fromFinalize = msg.from_finalize === true;
                    const treatAsNearField = isNearFieldActiveRef.current || awaitingFinalResultsRef.current || fromFinalize;
                    const filtered = filterTranscriptByPrimarySpeaker(
                        words,
                        msg.transcript || '',
                        speakerLockRef.current,
                        treatAsNearField,
                        bgFilterEnabledRef.current
                    );

                    if (filtered.accepted && filtered.text) {
                        if (noSpeechTimerRef.current) {
                            clearTimeout(noSpeechTimerRef.current);
                            noSpeechTimerRef.current = null;
                        }

                        if (msg.is_final) {
                            committedSegmentsRef.current.push(filtered.text);
                            interimTranscriptRef.current = '';
                        } else {
                            interimTranscriptRef.current = filtered.text;
                        }

                        lastSpeechFinalRef.current = msg.speech_final === true;
                        lastUtteranceEndRef.current = false;

                        const combined = getCombinedTranscript();
                        latestTranscriptRef.current = combined;
                        setPartialTranscript(combined);
                        callbacksRef.current.onTranscript(combined);

                        if (awaitingFinalResultsRef.current) {
                            if (fromFinalize) {
                                if (finalResultsTimerRef.current) clearTimeout(finalResultsTimerRef.current);
                                finalResultsTimerRef.current = setTimeout(() => {
                                    if (sessionIdRef.current !== currentSessionId) return;
                                    finalizeAndCleanup('dg_finalized');
                                }, 60);
                            }
                        } else if (!holdModeRef.current && !isNearFieldActiveRef.current) {
                            scheduleDeepgramEndOfTurn(currentSessionId, false);
                        }
                    } else if (awaitingFinalResultsRef.current && fromFinalize) {
                        // Deepgram confirmed flush with no extra trailing words -> finish right away!
                        if (finalResultsTimerRef.current) clearTimeout(finalResultsTimerRef.current);
                        finalizeAndCleanup('dg_finalized_empty');
                    }
                    return;
                }

                if (msg.type === 'error') {
                    logger.warn('🎤 [Deepgram] Server error:', msg.message);
                    if (!dgReadyRef.current) {
                        triggerFallbackIfNotReady(msg.message || 'Server error');
                    }
                }
            } catch { }
        };

        ws.onerror = () => {
            if (sessionIdRef.current !== currentSessionId) return;
            if (!dgReadyRef.current) {
                triggerFallbackIfNotReady('WebSocket error');
            }
        };

        ws.onclose = () => {
            if (sessionIdRef.current !== currentSessionId) return;
            if (!dgReadyRef.current) {
                triggerFallbackIfNotReady('WebSocket closed before ready');
            } else if (!awaitingFinalResultsRef.current) {
                // Unexpected mid-session drop -> emit whatever was transcribed so far!
                logger.warn('🎤 [Deepgram] WebSocket closed unexpectedly — finalizing captured transcript');
                finalizeAndCleanup('dg_socket_closed');
            }
        };

        // Step 3: Start real-time 16kHz PCM16 audio capture in parallel with WebSocket handshake!
        const captureSessionKey = `butler-rec-${currentSessionId}`;
        if (isAndroidNative()) {
            const chunkListener = await NativeAudioCapturePlugin.addListener('audioChunk', (evt) => {
                if (sessionIdRef.current !== currentSessionId || evt.sessionId !== captureSessionKey) return;
                const pcmBytes = base64ToUint8Array(evt.pcmBase64);
                handleAudioFrame(pcmBytes, evt.level, evt.isNearFieldSpeech, evt.isWhisper);
            });
            const errListener = await NativeAudioCapturePlugin.addListener('audioError', (evt) => {
                if (sessionIdRef.current !== currentSessionId || evt.sessionId !== captureSessionKey) return;
                logger.error('🎤 [NativeAudioCapture] Error:', evt.message);
                triggerFallback(evt.message, true);
            });
            if (sessionIdRef.current !== currentSessionId) {
                chunkListener.remove().catch(() => {});
                errListener.remove().catch(() => {});
                return true;
            }
            nativeAudioListenersRef.current = [chunkListener, errListener];

            try {
                const startRes = await NativeAudioCapturePlugin.start({
                    sessionId: captureSessionKey,
                    sampleRate: 16000,
                    nearFieldGate: backgroundFilter
                });
                nativeAudioActiveRef.current = true;
                if (sessionIdRef.current !== currentSessionId) {
                    await stopAudioCaptureOnly();
                    return true;
                }
                isConnectingRef.current = false;
                isListeningRef.current = true;
                setIsConnecting(false);
                setIsListening(true);
                logger.info('🎤 [NativeAudioCapture] Active (DSP)', {
                    ns: startRes.noiseSuppressor,
                    aec: startRes.echoCanceler,
                    agc: startRes.gainControl
                });
            } catch (capErr: any) {
                await triggerFallback(`NativeAudioCapture failed: ${capErr?.message || capErr}`, true);
            }
        } else {
            // Web browser PCM16 16kHz capture with adaptive near-field energy gate
            try {
                const stream = await navigator.mediaDevices.getUserMedia({
                    audio: {
                        echoCancellation: true,
                        noiseSuppression: true,
                        autoGainControl: true,
                        channelCount: 1
                    }
                });
                if (sessionIdRef.current !== currentSessionId) {
                    stream.getTracks().forEach(t => t.stop());
                    return true;
                }
                webAudioStreamRef.current = stream;

                const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
                const ctx = new AudioCtx();
                if (ctx.state === 'suspended') {
                    try { await ctx.resume(); } catch { }
                }
                webAudioCtxRef.current = ctx;
                const source = ctx.createMediaStreamSource(stream);
                const processor = ctx.createScriptProcessor(4096, 1, 1);
                webAudioProcRef.current = processor;

                let noiseFloorDb = -52;
                let speakerPeakDb = -20;
                let hasUserSpoken = false;
                let hangover = 0;
                let frameIdx = 0;

                processor.onaudioprocess = (e) => {
                    if (sessionIdRef.current !== currentSessionId || awaitingFinalResultsRef.current) return;
                    const input = e.inputBuffer.getChannelData(0);
                    frameIdx++;

                    let sumSq = 0;
                    for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
                    const rms = Math.sqrt(sumSq / Math.max(1, input.length));
                    const db = 20 * Math.log10(Math.max(rms, 1e-6));

                    if (frameIdx <= 2) {
                        noiseFloorDb = Math.max(-68, Math.min(-24, db));
                    }

                    const baseThresh = Math.max(noiseFloorDb + 8, -47);
                    const thresh = (!hasUserSpoken || !backgroundFilter)
                        ? baseThresh
                        : Math.max(noiseFloorDb + 7, Math.max(-46, Math.min(-25, speakerPeakDb - 16)));

                    const rawSpeech = db >= thresh;
                    if (rawSpeech) {
                        if (!hasUserSpoken) {
                            hasUserSpoken = true;
                            speakerPeakDb = Math.max(-42, Math.min(-4, db));
                        } else {
                            speakerPeakDb = db > speakerPeakDb
                                ? Math.min(-3, speakerPeakDb * 0.6 + db * 0.4)
                                : Math.max(-42, speakerPeakDb * 0.96 + db * 0.04);
                        }
                        hangover = 3;
                    } else if (hangover > 0) {
                        hangover--;
                    } else if (db < thresh - 1.5) {
                        noiseFloorDb = Math.max(-68, Math.min(-22, noiseFloorDb * 0.93 + db * 0.07));
                    }

                    const nearField = rawSpeech || hangover > 0;
                    const snr = db - noiseFloorDb;
                    const level = Math.max(0, Math.min(100, Math.round(((snr + 2) / 34) * 100)));
                    const whisper = hasUserSpoken && noiseFloorDb < -44 && speakerPeakDb >= -46 && speakerPeakDb <= -31;

                    const pcm16 = downsampleToInt16(input, ctx.sampleRate, 16000);
                    const pcmBytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
                    handleAudioFrame(pcmBytes, level, nearField, whisper);
                };

                const silentGain = ctx.createGain();
                silentGain.gain.value = 0;
                source.connect(processor);
                processor.connect(silentGain);
                silentGain.connect(ctx.destination);
                isConnectingRef.current = false;
                isListeningRef.current = true;
                setIsConnecting(false);
                setIsListening(true);
            } catch (webErr: any) {
                await triggerFallback(`Web getUserMedia failed: ${webErr?.message || webErr}`, true);
            }
        }

        return true;
    }, [
        closeDeepgramSocket,
        dgLang,
        finalizeAndCleanup,
        getCombinedTranscript,
        scheduleDeepgramEndOfTurn,
        startFallbackNativeEngine,
        stopAudioCaptureOnly,
        stopListening
    ]);

    const startListening = useCallback(async () => {
        if (isListeningRef.current || isConnectingRef.current || isStoppingRef.current) return;

        const currentSessionId = sessionIdRef.current + 1;
        sessionIdRef.current = currentSessionId;
        awaitingFinalResultsRef.current = false;
        holdModeRef.current = false;
        isWhisperRef.current = false;

        isConnectingRef.current = true;
        setIsConnecting(true);
        setIsFinalizing(false);
        setIsHoldModeState(false);
        setIsWhisper(false);
        setError('');
        setPartialTranscript('');
        committedSegmentsRef.current = [];
        interimTranscriptRef.current = '';
        latestTranscriptRef.current = '';
        hasEmittedFinalRef.current = false;
        callbacksRef.current.onTranscript('');

        clearTimers();

        try {
            const sttConfig = getSTTConfig();
            if (sttConfig.provider === 'deepgram') {
                const started = await startDeepgramStreamingEngine(currentSessionId, sttConfig.backgroundFilter);
                if (started) return;
                if (sessionIdRef.current !== currentSessionId) return;
            }

            await startFallbackNativeEngine(currentSessionId);
        } catch (err: any) {
            logger.error('🎤 [Speech] Start failed:', err);
            setError(err?.message || 'Kon spraakherkenning niet starten');
            activeEngineRef.current = null;
            isConnectingRef.current = false;
            isListeningRef.current = false;
            awaitingFinalResultsRef.current = false;
            setIsConnecting(false);
            setIsListening(false);
            setIsFinalizing(false);
            setActiveEngine(null);
            clearTimers();
            await stopAudioCaptureOnly();
            closeDeepgramSocket(false);
        }
    }, [clearTimers, closeDeepgramSocket, startDeepgramStreamingEngine, startFallbackNativeEngine, stopAudioCaptureOnly]);

    return {
        isListening,
        isStarting: isConnecting,
        isFinalizing,
        partialTranscript,
        error,
        isWhisper,
        audioLevel,
        isHoldMode,
        activeEngine,
        startListening,
        stopListening,
        setHoldMode
    };
}
