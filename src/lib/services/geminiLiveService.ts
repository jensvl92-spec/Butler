/**
 * SOTA Gemini Multimodal Live API Client (<500 ms Realtime Audio + Barge-In)
 *
 * Connects directly over WebSocket to Gemini's `BidiGenerateContent` endpoint for
 * ultra-low-latency hands-free voice sessions (e.g. real-time cooking guidance &
 * natural interruption / barge-in), while delegating Home Assistant & Timer tool
 * calls back to Butler's local execution layer.
 */

import { logger } from '../../utils/logger';

export type GeminiLiveState = 'idle' | 'connecting' | 'listening' | 'speaking' | 'error';

export interface GeminiLiveToolCall {
    id: string;
    name: string;
    args: Record<string, any>;
}

export interface GeminiLiveConfig {
    apiKey: string;
    model?: string;
    voiceName?: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Aoede';
    language?: string;
    systemInstruction?: string;
    onStateChange?: (state: GeminiLiveState) => void;
    onTranscript?: (role: 'user' | 'assistant', text: string) => void;
    onToolCall?: (call: GeminiLiveToolCall) => Promise<Record<string, any>>;
    onError?: (message: string) => void;
}

const DEFAULT_LIVE_MODEL = 'models/gemini-2.5-flash-native-audio-preview-12-2025';
const LIVE_WS_BASE =
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

function floatTo16BitPCM(input: Float32Array): Int16Array {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
        const s = Math.max(-1, Math.min(1, input[i]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
}

function downsampleTo16k(buffer: Float32Array, inputSampleRate: number): Float32Array {
    if (inputSampleRate === 16000) return buffer;
    const ratio = inputSampleRate / 16000;
    const newLen = Math.round(buffer.length / ratio);
    const result = new Float32Array(newLen);
    let offsetResult = 0;
    let offsetBuffer = 0;
    while (offsetResult < result.length) {
        const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
        let accum = 0;
        let count = 0;
        for (let i = offsetBuffer; i < nextOffsetBuffer && i < buffer.length; i++) {
            accum += buffer[i];
            count++;
        }
        result[offsetResult] = count > 0 ? accum / count : 0;
        offsetResult++;
        offsetBuffer = nextOffsetBuffer;
    }
    return result;
}

function bytesToBase64(bytes: Uint8Array): string {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}

function base64ToInt16(b64: string): Int16Array {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Int16Array(bytes.buffer);
}

export class GeminiLiveClient {
    private config: GeminiLiveConfig;
    private ws: WebSocket | null = null;
    private state: GeminiLiveState = 'idle';
    private micStream: MediaStream | null = null;
    private captureCtx: AudioContext | null = null;
    private processorNode: ScriptProcessorNode | null = null;
    private playbackCtx: AudioContext | null = null;
    private nextPlayTime = 0;
    private activeSources: AudioBufferSourceNode[] = [];
    private isSetupComplete = false;

    constructor(config: GeminiLiveConfig) {
        this.config = config;
    }

    private setState(next: GeminiLiveState) {
        if (this.state !== next) {
            this.state = next;
            this.config.onStateChange?.(next);
        }
    }

    public getState(): GeminiLiveState {
        return this.state;
    }

    public async connect(): Promise<void> {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
        if (!this.config.apiKey?.trim()) {
            const err = 'Gemini API-sleutel vereist voor Realtime Live Spraak.';
            this.config.onError?.(err);
            throw new Error(err);
        }

        this.setState('connecting');
        const wsUrl = `${LIVE_WS_BASE}?key=${encodeURIComponent(this.config.apiKey.trim())}`;

        return new Promise<void>((resolve, reject) => {
            try {
                this.ws = new WebSocket(wsUrl);
                this.ws.onopen = () => {
                    this.sendSetupFrame();
                };
                this.ws.onmessage = async (evt) => {
                    await this.handleServerMessage(evt.data, resolve);
                };
                this.ws.onerror = () => {
                    this.setState('error');
                    this.config.onError?.('Verbinding met Gemini Live API mislukt.');
                    reject(new Error('Gemini Live WebSocket error'));
                };
                this.ws.onclose = () => {
                    this.cleanupAudio();
                    if (this.state !== 'error') this.setState('idle');
                };
            } catch (err: any) {
                this.setState('error');
                reject(err);
            }
        });
    }

    private sendSetupFrame() {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const isNl = (this.config.language || 'nl').toLowerCase().startsWith('nl');
        const instruction =
            this.config.systemInstruction ||
            (isNl
                ? 'Je bent Butler, een snelle, warme en beknopte Nederlandse spraakassistent. Spreek natuurlijk en kort (1-3 zinnen) zodat de gebruiker je handsfree kan gebruiken tijdens het koken of in huis. Gebruik de tools voor Home Assistant en timers.'
                : 'You are Butler, a fast, warm, concise voice assistant. Keep replies natural and brief (1-3 sentences) for hands-free use. Use tools for Home Assistant and timers.');

        const setupMsg = {
            setup: {
                model: this.config.model || DEFAULT_LIVE_MODEL,
                generationConfig: {
                    responseModalities: ['AUDIO'],
                    speechConfig: {
                        voiceConfig: {
                            prebuiltVoiceConfig: {
                                voiceName: this.config.voiceName || 'Aoede'
                            }
                        }
                    }
                },
                systemInstruction: {
                    parts: [{ text: instruction }]
                },
                tools: [
                    {
                        functionDeclarations: [
                            {
                                name: 'control_home_assistant',
                                description: 'Bedien een Home Assistant apparaat (licht, schakelaar, thermostaat, rolluik, media_player).',
                                parameters: {
                                    type: 'OBJECT',
                                    properties: {
                                        entity_id: { type: 'STRING', description: 'Bijv. light.woonkamer' },
                                        service: { type: 'STRING', description: 'Bijv. light.turn_on, light.turn_off, climate.set_temperature' },
                                        data_json: { type: 'STRING', description: 'Optionele JSON string met service_data' }
                                    },
                                    required: ['entity_id', 'service']
                                }
                            },
                            {
                                name: 'set_timer',
                                description: 'Zet een kook- of huishoudtimer in seconden.',
                                parameters: {
                                    type: 'OBJECT',
                                    properties: {
                                        seconds: { type: 'INTEGER', description: 'Aantal seconden' },
                                        label: { type: 'STRING', description: 'Naam van de timer, bijv. Pasta' }
                                    },
                                    required: ['seconds']
                                }
                            }
                        ]
                    }
                ]
            }
        };

        this.ws.send(JSON.stringify(setupMsg));
    }

    private async handleServerMessage(rawData: any, onReady?: () => void) {
        try {
            const text = rawData instanceof Blob ? await rawData.text() : String(rawData);
            const msg = JSON.parse(text);

            if (msg.setupComplete && !this.isSetupComplete) {
                this.isSetupComplete = true;
                await this.startMicStreaming();
                this.setState('listening');
                onReady?.();
                return;
            }

            // Handle true Barge-In interruption from server VAD
            if (msg.serverContent?.interrupted) {
                this.stopPlaybackQueue();
                this.setState('listening');
                return;
            }

            // Stream audio & transcript parts
            const parts = msg.serverContent?.modelTurn?.parts || [];
            for (const part of parts) {
                if (part.inlineData?.mimeType?.startsWith('audio/pcm') && part.inlineData?.data) {
                    this.setState('speaking');
                    this.enqueuePcm24k(part.inlineData.data);
                }
                if (part.text) {
                    this.config.onTranscript?.('assistant', part.text);
                }
            }

            if (msg.serverContent?.turnComplete) {
                if (this.activeSources.length === 0) {
                    this.setState('listening');
                }
            }

            // Live tool calls during active conversation
            if (msg.toolCall?.functionCalls && Array.isArray(msg.toolCall.functionCalls)) {
                const responses = [];
                for (const fc of msg.toolCall.functionCalls) {
                    let result: Record<string, any> = { ok: true };
                    if (this.config.onToolCall) {
                        try {
                            result = await this.config.onToolCall({
                                id: fc.id,
                                name: fc.name,
                                args: fc.args || {}
                            });
                        } catch (toolErr: any) {
                            result = { ok: false, error: toolErr?.message || String(toolErr) };
                        }
                    }
                    responses.push({
                        id: fc.id,
                        name: fc.name,
                        response: { output: result }
                    });
                }
                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                    this.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
                }
            }
        } catch (err) {
            logger.warn('[GeminiLive] Failed to handle server message:', err);
        }
    }

    private async startMicStreaming() {
        this.micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
                channelCount: 1,
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true
            }
        });

        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        this.captureCtx = new AudioCtx();
        const source = this.captureCtx.createMediaStreamSource(this.micStream);
        this.processorNode = this.captureCtx.createScriptProcessor(4096, 1, 1);

        this.processorNode.onaudioprocess = (e) => {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
            const inputData = e.inputBuffer.getChannelData(0);
            const pcm16k = floatTo16BitPCM(downsampleTo16k(inputData, this.captureCtx!.sampleRate));
            const b64 = bytesToBase64(new Uint8Array(pcm16k.buffer));
            this.ws.send(JSON.stringify({
                realtimeInput: {
                    mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: b64 }]
                }
            }));
        };

        source.connect(this.processorNode);
        this.processorNode.connect(this.captureCtx.destination);
    }

    private enqueuePcm24k(base64Pcm: string) {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (!this.playbackCtx) {
            this.playbackCtx = new AudioCtx({ sampleRate: 24000 });
            this.nextPlayTime = this.playbackCtx.currentTime;
        }
        if (this.playbackCtx.state === 'suspended') {
            this.playbackCtx.resume().catch(() => {});
        }

        const pcm16 = base64ToInt16(base64Pcm);
        const float32 = new Float32Array(pcm16.length);
        for (let i = 0; i < pcm16.length; i++) {
            float32[i] = pcm16[i] / 32768;
        }

        const audioBuf = this.playbackCtx.createBuffer(1, float32.length, 24000);
        audioBuf.getChannelData(0).set(float32);

        const src = this.playbackCtx.createBufferSource();
        src.buffer = audioBuf;
        src.connect(this.playbackCtx.destination);

        const startAt = Math.max(this.playbackCtx.currentTime + 0.01, this.nextPlayTime);
        src.start(startAt);
        this.nextPlayTime = startAt + audioBuf.duration;

        this.activeSources.push(src);
        src.onended = () => {
            this.activeSources = this.activeSources.filter((s) => s !== src);
            if (this.activeSources.length === 0 && this.state === 'speaking') {
                this.setState('listening');
            }
        };
    }

    public stopPlaybackQueue() {
        for (const src of this.activeSources) {
            try { src.stop(); } catch { }
        }
        this.activeSources = [];
        if (this.playbackCtx) {
            this.nextPlayTime = this.playbackCtx.currentTime;
        }
    }

    public sendText(text: string) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !text.trim()) return;
        this.stopPlaybackQueue();
        this.ws.send(JSON.stringify({
            clientContent: {
                turns: [{ role: 'user', parts: [{ text: text.trim() }] }],
                turnComplete: true
            }
        }));
    }

    private cleanupAudio() {
        this.stopPlaybackQueue();
        if (this.processorNode) {
            try { this.processorNode.disconnect(); } catch { }
            this.processorNode = null;
        }
        if (this.micStream) {
            this.micStream.getTracks().forEach((t) => { try { t.stop(); } catch { } });
            this.micStream = null;
        }
        if (this.captureCtx) {
            try { this.captureCtx.close(); } catch { }
            this.captureCtx = null;
        }
        if (this.playbackCtx) {
            try { this.playbackCtx.close(); } catch { }
            this.playbackCtx = null;
        }
        this.isSetupComplete = false;
    }

    public disconnect() {
        this.cleanupAudio();
        if (this.ws) {
            try { this.ws.close(); } catch { }
            this.ws = null;
        }
        this.setState('idle');
    }
}
