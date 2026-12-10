/**
 * React hook for Butler's Gemini Multimodal Live API (<500 ms hands-free voice + barge-in).
 * Automatically binds Home Assistant WebSocket actions & native Android timers as live tools.
 */

import { useState, useRef, useCallback, useEffect } from 'react';
import { registerPlugin } from '@capacitor/core';
import { GeminiLiveClient, GeminiLiveState, GeminiLiveToolCall } from '../services/geminiLiveService';
import { resolveAIConfig } from '../services/clientOrchestrator';
import { useApp } from '../AppContext';

export function useGeminiLive() {
    const { haWebSocket, uiState } = useApp();
    const [liveState, setLiveState] = useState<GeminiLiveState>('idle');
    const [liveError, setLiveError] = useState<string | null>(null);
    const [lastTranscript, setLastTranscript] = useState<string>('');
    const clientRef = useRef<GeminiLiveClient | null>(null);

    const handleToolCall = useCallback(async (call: GeminiLiveToolCall): Promise<Record<string, any>> => {
        if (call.name === 'set_timer') {
            const seconds = Math.max(1, Number(call.args?.seconds || 60));
            const label = String(call.args?.label || 'Timer');
            try {
                const TimerPlugin = registerPlugin<{ setTimer: (opts: { seconds: number; message: string }) => Promise<void> }>('TimerPlugin');
                await TimerPlugin.setTimer({ seconds, message: label });
                return { success: true, message: `Timer '${label}' gezet op ${seconds} seconden.` };
            } catch (e: any) {
                return { success: false, error: e?.message || 'Native timer niet beschikbaar.' };
            }
        }

        if (call.name === 'control_home_assistant') {
            const entityId = String(call.args?.entity_id || '').trim();
            const serviceFull = String(call.args?.service || '').trim();
            if (!entityId || !serviceFull.includes('.')) {
                return { success: false, error: 'Ongeldige entity_id of service.' };
            }
            if (!haWebSocket || typeof haWebSocket.sendMessage !== 'function') {
                return { success: false, error: 'Home Assistant WebSocket is niet verbonden.' };
            }
            const [domain, service] = serviceFull.split('.', 2);
            let extraData: Record<string, any> = {};
            if (typeof call.args?.data_json === 'string' && call.args.data_json.trim()) {
                try { extraData = JSON.parse(call.args.data_json); } catch { }
            }
            await haWebSocket.sendMessage({
                type: 'call_service',
                domain,
                service,
                service_data: { entity_id: entityId, ...extraData }
            });
            return { success: true, entity_id: entityId, service: serviceFull };
        }

        return { success: false, error: `Unknown tool: ${call.name}` };
    }, [haWebSocket]);

    const startLiveSession = useCallback(async (systemInstruction?: string) => {
        setLiveError(null);
        if (clientRef.current) {
            clientRef.current.disconnect();
            clientRef.current = null;
        }

        const aiConfig = resolveAIConfig();
        const geminiKey =
            localStorage.getItem('gemini_api_key')?.trim() ||
            (aiConfig.provider === 'gemini' ? aiConfig.apiKey : '');

        if (!geminiKey) {
            const msg = 'Vul een Gemini API-sleutel in via Instellingen om Realtime Live Spraak te gebruiken.';
            setLiveError(msg);
            setLiveState('error');
            return;
        }

        const client = new GeminiLiveClient({
            apiKey: geminiKey,
            language: uiState.language || 'nl',
            systemInstruction,
            onStateChange: setLiveState,
            onTranscript: (_role, text) => setLastTranscript((prev) => (prev ? `${prev} ${text}` : text).slice(-400)),
            onToolCall: handleToolCall,
            onError: setLiveError
        });

        clientRef.current = client;
        try {
            await client.connect();
        } catch (err: any) {
            setLiveError(err?.message || 'Kon geen Live sessie starten.');
            setLiveState('error');
        }
    }, [uiState.language, handleToolCall]);

    const stopLiveSession = useCallback(() => {
        if (clientRef.current) {
            clientRef.current.disconnect();
            clientRef.current = null;
        }
        setLiveState('idle');
    }, []);

    const interruptPlayback = useCallback(() => {
        clientRef.current?.stopPlaybackQueue();
    }, []);

    useEffect(() => {
        return () => {
            clientRef.current?.disconnect();
            clientRef.current = null;
        };
    }, []);

    return {
        liveState,
        liveError,
        lastTranscript,
        isLiveActive: liveState === 'connecting' || liveState === 'listening' || liveState === 'speaking',
        startLiveSession,
        stopLiveSession,
        interruptPlayback
    };
}
