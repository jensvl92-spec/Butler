/// <reference types="vite/client" />
import { useState, useRef, useEffect } from 'react';
import { useApp } from '../AppContext';
import { ChatMessage, LLMResponse } from '../../types';
import { logger } from '../../utils/logger';
import { Geolocation } from '@capacitor/geolocation';
import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import { findContactByName } from '../../utils/contactsService';
import { supabase, supabaseUrl, isSupabaseConfigured } from '../supabase';
// @ts-ignore
import { TextToSpeech } from '@capacitor-community/text-to-speech';
import { runClientReActOrchestrator, resolveAIConfig } from '../services/clientOrchestrator';
import { tryLocalFastPath } from '../services/localFastPath';
import {
    sanitizeTextForSpeech,
    synthesizeGeminiTTS,
    synthesizeDeepgramTTS,
    selectBestNativeVoiceIndex,
    getTTSConfig
} from '../../utils/speechUtils';

// Module-level GPS cache so subsequent questions don't require GPS warm-up or server retry
let lastKnownLocation: { lat: number; lon: number; timestamp: number } | null = null;

// Global callback for graph creation (set by App.tsx)
export let onGraphCreate: ((config: any) => void) | null = null;
export const setGraphCreateCallback = (cb: ((config: any) => void) | null) => { onGraphCreate = cb; };

export function useAIChatLogic() {
    const {
        activeConnection,
        entityStates,
        haWebSocket,
        haAreas,
        haDevices,
        haEntitiesRegistry,
        addChatMessage,
        uiState
    } = useApp();
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [loading, setLoading] = useState(false);
    const [isSpeaking, setIsSpeaking] = useState(false);
    const [conversationMode, setConversationMode] = useState(false);
    const isSendingRef = useRef(false);
    const activeAudioRef = useRef<HTMLAudioElement | null>(null);
    const activeAudioUrlRef = useRef<string | null>(null);
    const activeAudioCancelRef = useRef<(() => void) | null>(null);
    const ttsTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const speechSessionRef = useRef<number>(0);

    const getDynamicCoordinates = (): { lat: number; lon: number } | null => {
        if (lastKnownLocation) return { lat: lastKnownLocation.lat, lon: lastKnownLocation.lon };
        try {
            const homeZone: any = entityStates?.['zone.home'];
            const homeLat = homeZone?.attributes?.latitude;
            const homeLon = homeZone?.attributes?.longitude;
            if (typeof homeLat === 'number' && typeof homeLon === 'number') {
                return { lat: homeLat, lon: homeLon };
            }
        } catch { }
        return null;
    };

    // Local Execution Helper
    const executeActionsClientSide = async (actions: any[], originalText?: string): Promise<{ retryTriggered: boolean; generatedText?: string }> => {
        let generatedText: string | undefined = undefined;
        logger.info("🚀 executeActionsClientSide Starting...", { count: actions.length });

        for (let i = 0; i < actions.length; i++) {
            const action = actions[i];
            logger.info("👉 Processing Action:", action);

            // RECIPE TIMER HANDLER (recognize multiple service names)
            if (action.service === 'recipe.timer' || action.service === 'timer.start' || action.service === 'timer.set') {
                const minutes = action.data?.minutes || (action.data?.duration ? action.data.duration / 60 : 5);
                const label = action.data?.label || action.data?.message || 'Timer';
                const seconds = action.data?.duration || minutes * 60;

                logger.info(`⏰ Setting Timer: ${label} for ${minutes} mins (${seconds}s)`);

                // Use native Capacitor plugin for reliable timer setting
                try {
                    const { registerPlugin } = await import('@capacitor/core');
                    const TimerPlugin = registerPlugin<{ setTimer: (opts: { seconds: number; message: string }) => Promise<void> }>('TimerPlugin');
                    await TimerPlugin.setTimer({ seconds, message: label });
                    logger.info("✅ Timer Set via Native Plugin");
                } catch (e: any) {
                    logger.error("❌ Failed to set timer via plugin", e);
                }
                continue;
            }

            // ALARM HANDLER (recognize multiple service names and formats)
            if (action.service === 'alarm.set' || action.service === 'alarm.start' || action.type === 'set_alarm') {
                let hour = action.data?.hour;
                let minute = action.data?.minute || 0;
                const message = action.data?.message || action.data?.label || 'Alarm';
                const days = action.data?.days;

                // If duration is provided instead of hour/minute, calculate from current time
                if (typeof hour !== 'number' && action.data?.duration) {
                    const durationSeconds = action.data.duration;
                    const now = new Date();
                    const targetTime = new Date(now.getTime() + durationSeconds * 1000);
                    hour = targetTime.getHours();
                    minute = targetTime.getMinutes();
                    logger.info(`⏰ Calculated alarm time from duration: ${hour}:${minute.toString().padStart(2, '0')}`);
                }

                if (typeof hour !== 'number') {
                    logger.error("❌ Alarm missing required 'hour' parameter", action);
                    continue;
                }

                logger.info(`⏰ Setting Alarm: ${hour}:${minute.toString().padStart(2, '0')} - ${message}`);

                try {
                    const { registerPlugin } = await import('@capacitor/core');
                    const TimerPlugin = registerPlugin<{ setAlarm: (opts: { hour: number; minute: number; message: string; days?: number[] }) => Promise<void> }>('TimerPlugin');
                    await TimerPlugin.setAlarm({ hour, minute, message, days });
                    logger.info("✅ Alarm Set via Native Plugin");
                } catch (e: any) {
                    logger.error("❌ Failed to set alarm via plugin", e);
                }
                continue;
            }

            const hasInlineDelay = (action.data?.delay && action.data.delay > 0) || (action.delay && action.delay > 0);

            // GHOST RUNNER: Intercept Delays
            if (action.service === 'delay' || action.type === 'delay' || hasInlineDelay) {
                const sec = action.data?.seconds || action.data?.delay || action.delay || 0;

                // Determine target action: Inline uses current, Standalone uses next
                const isInline = hasInlineDelay;
                const targetAction = isInline ? action : actions[i + 1];

                if (targetAction && targetAction.entity_id && targetAction.service && haWebSocket) {
                    logger.info(`👻 Offloading to Ghost Runner: Wait ${sec}s then call ${targetAction.service} on ${targetAction.entity_id}`);

                    // Format seconds to HH:MM:SS for the script delay
                    const date = new Date(0);
                    date.setSeconds(sec);
                    const timeString = date.toISOString().substring(11, 19);

                    // Call the ghost script
                    try {
                        await haWebSocket.sendMessage({
                            type: 'call_service',
                            domain: 'script',
                            service: 'turn_on',
                            service_data: {
                                entity_id: 'script.ai_ghost_runner',
                                variables: {
                                    delay: timeString,
                                    service: targetAction.service,
                                    entity: Array.isArray(targetAction.entity_id) ? targetAction.entity_id[0] : targetAction.entity_id
                                }
                            }
                        });
                        logger.info("✅ Ghost Runner Deployed");

                        // If inline, we consumed THIS action, so continue.
                        // If standalone, we consumed NEXT action, so skip i+1.
                        if (!isInline) i++;
                        continue;
                    } catch (wsErr: any) {
                        logger.error("Ghost Runner Deployment Failed", wsErr);
                        // Fallback? Maybe just continue to standard execution
                    }
                } else {
                    // No next action to delay? Just wait locally (fallback)
                    logger.info(`⏳ Standalone Delay: Waiting ${sec}s...`);
                    await new Promise(r => setTimeout(r, sec * 1000));
                    continue;
                }
            }

            // GRAPH.CREATE: Create visualization
            if (action.service === 'graph.create') {
                logger.info("📊 Graph Create Action:", action.data);
                if (onGraphCreate && action.data) {
                    onGraphCreate(action.data);
                    logger.info("✅ Graph creation triggered");
                } else {
                    logger.warn("⚠️ Graph callback not set or missing data");
                }
                continue;
            }

            // CREATE_EVENT: Server-side executed, just acknowledge
            if (action.action === 'create_event' || action.service === 'calendar.create_event') {
                logger.info("📅 Calendar event handled server-side", action.parameters || action.data);
                continue;
            }

            // GPS REQUEST (Priority Intercept)
            // Handle both action-style (PA) and service-style (Butler) requests
            if (action.service === 'request_gps' || action.action === 'request_gps' || action.type === 'request_gps') {
                if (!originalText) {
                    logger.warn("⚠️ Received request_gps but no original text found to retry.");
                    continue;
                }
                logger.info("📡 Server requested GPS fallback. Fetching...");
                try {
                    setLoading(true);
                    const position = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 10000 });
                    const loc = { lat: position.coords.latitude, lon: position.coords.longitude };
                    lastKnownLocation = { ...loc, timestamp: Date.now() };
                    logger.info("📍 Fallback GPS Acquired. Retrying...", loc);

                    // Retry with forced location - return flag to suppress original response display
                    await sendMessage(originalText, { forcedLocation: loc });
                    return { retryTriggered: true };
                } catch (e) {
                    logger.error("❌ Failed to get fallback GPS", e);
                    // Retry with gps_unavailable flag so server doesn't request again
                    logger.info("📍 Retrying with GPS unavailable flag...");
                    await sendMessage(originalText, { gpsUnavailable: true });
                    return { retryTriggered: true };
                }
            }

            // If already executed by Client Orchestrator or is an informational tool, do not call HA
            if (
                action.result === 'success' ||
                action.executedLocally ||
                [
                    'weather', 'navigation', 'energy', 'info', 'query', 'history', 'logbook',
                    'camera', 'camera_live', 'todo', 'calendar', 'automation', 'search', 'visual_card',
                    'deep_reasoning', 'proactive_worker', 'phone_control', 'cooking',
                    'google_docs', 'google_sheets', 'gmail', 'spotify', 'youtube', 'communicate',
                    'settings_proposal', 'secure_setup_trigger', 'notification_reply_proposal', 'phone_permission_card'
                ].includes(action.type) ||
                (typeof action.entity_id === 'string' && (
                    action.entity_id.startsWith('weather.open_meteo') ||
                    action.entity_id.startsWith('device.navigation') ||
                    action.entity_id.startsWith('sensor.energy_prices')
                ))
            ) {
                logger.info("ℹ️ Skipping HA service execution for local/completed action", action);
                continue;
            }

            // Standard Service Call (Non-delayed)
            if (action.entity_id) {
                const firstEntity = Array.isArray(action.entity_id) ? action.entity_id[0] : action.entity_id;
                if (typeof firstEntity !== 'string' || !firstEntity.includes('.') || typeof action.service !== 'string' || !action.service.trim()) {
                    logger.warn('⚠️ Skipping malformed HA action (missing entity_id/service):', action);
                    continue;
                }

                let domain = firstEntity.split('.')[0];
                let service = action.service.trim();

                if (service.includes('.')) {
                    const parts = service.split('.');
                    if (parts.length === 2) {
                        domain = parts[0].toLowerCase();
                        service = parts[1].toLowerCase();
                    }
                } else {
                    domain = domain.toLowerCase();
                    service = service.toLowerCase();
                }

                const serviceData = { ...action.data, entity_id: action.entity_id };
                // Remove internal delay params if present
                delete serviceData.delay;
                delete serviceData.seconds;

                let executed = false;

                // 1. WebSocket Call (only if connected and authenticated)
                if (haWebSocket && typeof haWebSocket.isConnected === 'function' && haWebSocket.isConnected()) {
                    logger.info(`📡 Sending WS Message: ${domain}.${service}`, serviceData);
                    try {
                        await haWebSocket.sendMessage({
                            type: 'call_service',
                            domain: domain,
                            service: service,
                            service_data: serviceData
                        }, 3000);
                        logger.info(`✅ WS Message Sent`);
                        executed = true;
                    } catch (wsErr: any) {
                        logger.warn(`⚠️ WS service call failed, trying REST fallback:`, wsErr);
                    }
                }

                // 2. Direct REST API execution (Fast fallback if WS is not connected or timed out)
                if (!executed) {
                    const apiUrl = (activeConnection as any)?.api_url;
                    const apiToken = (activeConnection as any)?.token || (activeConnection as any)?.api_token;
                    if (apiUrl && apiToken) {
                        try {
                            const { callHAService } = await import('../../utils/home-assistant');
                            await callHAService(domain, service, serviceData, apiUrl, apiToken);
                            logger.info(`✅ HA Service executed via REST: ${domain}.${service}`);
                            executed = true;
                        } catch (restErr: any) {
                            logger.error("❌ HA REST service execution failed", restErr);
                        }
                    } else {
                        logger.warn("⚠️ Cannot execute HA service: WebSocket not connected and no REST credentials", action);
                    }
                }
                continue;
            } else if (action.action === 'open_url' || action.type === 'open_url') {
                const url = action.url || action.parameters?.url;
                if (url) {
                    logger.info(`🌐 Opening URL: ${url}`);

                    // Use _system for Google apps and YouTube to open in native apps
                    // Android will fall back to browser if app is not installed
                    const isGoogleApp = url.includes('docs.google.com') ||
                        url.includes('sheets.google.com') ||
                        url.includes('drive.google.com');
                    const isYouTube = url.includes('youtube.com') || url.includes('youtu.be');

                    if (Capacitor.isNativePlatform()) {
                        await Browser.open({ url });
                    } else {
                        window.open(url, '_blank', 'noopener,noreferrer');
                    }
                } else {
                    logger.warn("⚠️ open_url action missing URL");
                }
            } else if (action.action === 'open_navigation' || action.type === 'open_navigation') {
                // Open Google Maps app in turn-by-turn navigation mode
                const destination = action.destination || action.parameters?.destination;
                const mode = action.mode || action.parameters?.mode || 'driving';

                if (destination) {
                    const modeCode = mode === 'walking' ? 'w' : mode === 'bicycling' ? 'b' : 'd';
                    const navUrl = `google.navigation:q=${encodeURIComponent(destination)}&mode=${modeCode}`;
                    const webMaps = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}&travelmode=${mode}`;

                    logger.info(`🗺️ Opening Navigation to: ${destination} (mode: ${mode})`);
                    if (Capacitor.isNativePlatform()) {
                        try {
                            await Browser.open({ url: navUrl });
                        } catch {
                            await Browser.open({ url: webMaps });
                        }
                    } else {
                        window.open(webMaps, '_blank', 'noopener,noreferrer');
                    }
                } else {
                    logger.warn("⚠️ open_navigation action missing destination");
                }
            } else if (action.action === 'open_whatsapp' || action.type === 'open_whatsapp') {
                // Open WhatsApp with pre-filled message
                // Extract from action.parameters (LLM format) or direct properties
                const params = action.parameters || action.data || action;
                const phone = params.phone || action.phone || '';
                const name = params.name || action.name || '';
                const text = params.text || action.text || '';

                logger.info(`📱 WhatsApp action extracted: phone="${phone}", name="${name}", text="${text.substring(0, 30)}..."`);

                let finalPhone = phone.replace(/[^0-9+]/g, '');

                if (!finalPhone && name) {
                    logger.info(`🔍 Searching for contact: "${name}"`);
                    try {
                        const contact = await findContactByName(name);
                        if (contact && contact.phone) {
                            logger.info(`✅ Found contact: ${contact.name} (${contact.phone})`);
                            finalPhone = contact.phone.replace(/[^0-9+]/g, '');
                        } else {
                            logger.warn(`❌ Contact not found: "${name}"`);
                        }
                    } catch (contactErr: any) {
                        logger.error(`❌ Contact search error: ${contactErr.message}`);
                    }
                } else if (!finalPhone && !name) {
                    logger.warn(`⚠️ WhatsApp action missing both phone and name. Raw action: ${JSON.stringify(action)}`);
                }

                if (finalPhone) {
                    logger.info(`💬 Opening WhatsApp to: ${finalPhone} with message: "${text}"`);

                    // wa.me is the most reliable method - works on all devices
                    // Remove any non-digit characters except + at the start
                    const cleanPhone = finalPhone.replace(/^\+/, '').replace(/\D/g, '');
                    const encodedText = encodeURIComponent(text);
                    const waUrl = `https://wa.me/${cleanPhone}?text=${encodedText}`;

                    logger.info(`📲 Opening URL: ${waUrl}`);

                    try {
                        await Browser.open({ url: waUrl, presentationStyle: 'popover' });
                        logger.info('✅ WhatsApp URL opened');
                    } catch (e: any) {
                        logger.error(`❌ Failed to open WhatsApp: ${e.message}`);
                    }
                } else {
                    logger.warn(`❌ No phone number available for WhatsApp action (name was: "${name}")`);
                }
            } else if (action.action === 'open_sms' || action.type === 'open_sms') {
                // Open SMS app with pre-filled message
                const phone = action.phone || action.parameters?.phone || '';
                const name = action.name || action.parameters?.name || '';
                const text = action.text || action.parameters?.text || '';

                let finalPhone = phone.replace(/[^0-9+]/g, '');

                if (!finalPhone && name) {
                    logger.info(`🔍 Searching for contact for SMS: ${name}`);
                    const contact = await findContactByName(name);
                    if (contact && contact.phone) {
                        finalPhone = contact.phone.replace(/[^0-9+]/g, '');
                    }
                }

                if (finalPhone) {
                    logger.info(`📱 Opening SMS to: ${finalPhone} with message: "${text}"`);
                    const smsUrl = `sms:${finalPhone}?body=${encodeURIComponent(text)}`;
                    window.open(smsUrl, '_system');
                }
            } else if (action.action === 'open_line' || action.type === 'open_line') {
                // Open Line app with pre-filled message
                const text = action.text || action.parameters?.text || '';

                // Line deep link format: https://line.me/R/share?text=...
                // Use Browser.open for better Android intent handling
                const lineUrl = `https://line.me/R/share?text=${encodeURIComponent(text)}`;

                // Fallback scheme
                const lineScheme = `line://msg/text/${encodeURIComponent(text)}`;

                logger.info(`💬 Opening Line with message: "${text}"`);

                try {
                    await Browser.open({ url: lineUrl, presentationStyle: 'popover' });
                } catch (e) {
                    logger.warn('Standard Line URL failed, trying scheme...');
                    try {
                        await Browser.open({ url: lineScheme });
                    } catch (e2) {
                        logger.error('❌ Failed to open Line');
                    }
                }
            } else {
                logger.warn("⚠️ Action missing entity_id and not a recognized action, skipping:", action);
            }
        }

        // Refresh State after all actions
        return { retryTriggered: false, generatedText };
    };

    const stopCurrentSpeech = () => {
        speechSessionRef.current += 1;
        setIsSpeaking(false);
        if (ttsTimeoutRef.current) {
            clearTimeout(ttsTimeoutRef.current);
            ttsTimeoutRef.current = null;
        }
        if (activeAudioCancelRef.current) {
            try { activeAudioCancelRef.current(); } catch { }
            activeAudioCancelRef.current = null;
        }
        if (activeAudioRef.current) {
            try {
                activeAudioRef.current.pause();
                activeAudioRef.current.onended = null;
                activeAudioRef.current.onerror = null;
            } catch { }
            activeAudioRef.current = null;
        }
        if (activeAudioUrlRef.current) {
            URL.revokeObjectURL(activeAudioUrlRef.current);
            activeAudioUrlRef.current = null;
        }
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            try { window.speechSynthesis.cancel(); } catch { }
        }
        if (Capacitor.isNativePlatform()) {
            try { TextToSpeech.stop().catch(() => {}); } catch { }
        }
    };

    const playAudioBlob = (blob: Blob, sessionId: number, autoListen: boolean, isWhisper?: boolean): Promise<boolean> => {
        return new Promise((resolve) => {
            if (speechSessionRef.current !== sessionId) {
                resolve(true);
                return;
            }
            const audioUrl = URL.createObjectURL(blob);
            const audioPlayer = new Audio(audioUrl);
            activeAudioRef.current = audioPlayer;
            activeAudioUrlRef.current = audioUrl;

            if (isWhisper) audioPlayer.volume = 0.35;

            const cleanupAudio = () => {
                if (activeAudioUrlRef.current === audioUrl) {
                    URL.revokeObjectURL(audioUrl);
                    activeAudioUrlRef.current = null;
                }
                if (activeAudioRef.current === audioPlayer) {
                    activeAudioRef.current = null;
                }
                if (speechSessionRef.current === sessionId) {
                    setIsSpeaking(false);
                }
            };

            let settled = false;
            const settle = (ok: boolean) => {
                if (settled) return;
                settled = true;
                if (activeAudioCancelRef.current === cancelCurrent) {
                    activeAudioCancelRef.current = null;
                }
                resolve(ok);
            };
            const cancelCurrent = () => {
                cleanupAudio();
                settle(true);
            };
            activeAudioCancelRef.current = cancelCurrent;

            audioPlayer.onended = () => {
                cleanupAudio();
                if (autoListen && speechSessionRef.current === sessionId) {
                    window.dispatchEvent(new CustomEvent('butler-auto-listen'));
                }
                settle(true);
            };

            audioPlayer.onerror = () => {
                cleanupAudio();
                settle(false);
            };

            setIsSpeaking(true);
            audioPlayer.play().catch(() => {
                cleanupAudio();
                settle(false);
            });
        });
    };

    useEffect(() => {
        return () => {
            stopCurrentSpeech();
        };
    }, []);

    const playNativeTTS = async (rawText: string, language: string, autoListen: boolean, isWhisper?: boolean, existingSessionId?: number) => {
        const spokenText = sanitizeTextForSpeech(rawText, language);
        if (!spokenText) return;

        const sessionId = existingSessionId ?? (stopCurrentSpeech(), speechSessionRef.current);
        if (speechSessionRef.current !== sessionId) return;

        const isDutch = !language || language.toLowerCase().startsWith('nl');
        const locale = isDutch ? (language?.toLowerCase() === 'nl-be' ? 'nl-BE' : 'nl-NL') : 'en-US';
        const volume = isWhisper ? 0.35 : 1.0;
        const rate = isWhisper ? 0.9 : 0.98;
        const pitch = isWhisper ? 0.9 : 1.0;

        setIsSpeaking(true);

        try {
            if (Capacitor.isNativePlatform()) {
                let bestVoiceIdx: number | undefined = undefined;
                try {
                    const { voices } = await TextToSpeech.getSupportedVoices();
                    const picked = selectBestNativeVoiceIndex(voices || [], locale);
                    if (picked >= 0) {
                        bestVoiceIdx = picked;
                    }
                } catch { }

                if (speechSessionRef.current !== sessionId) return;

                const speakOpts: any = {
                    text: spokenText,
                    lang: locale,
                    rate,
                    pitch,
                    volume,
                    category: 'ambient',
                };
                if (bestVoiceIdx !== undefined) {
                    speakOpts.voice = bestVoiceIdx;
                }

                await TextToSpeech.speak(speakOpts);
                if (speechSessionRef.current === sessionId) {
                    setIsSpeaking(false);
                    if (autoListen) {
                        window.dispatchEvent(new CustomEvent('butler-auto-listen'));
                    }
                }
                return;
            }
            throw new Error('Web platform - use Web Speech');
        } catch {
            if (speechSessionRef.current !== sessionId) return;
            if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
                const utter = new SpeechSynthesisUtterance(spokenText);
                utter.lang = locale;
                utter.volume = volume;
                utter.rate = rate;
                utter.pitch = pitch;

                const voices = window.speechSynthesis.getVoices();
                const bestIdx = selectBestNativeVoiceIndex(voices, locale);
                if (bestIdx >= 0 && voices[bestIdx]) {
                    utter.voice = voices[bestIdx];
                }

                const finish = () => {
                    if (ttsTimeoutRef.current) {
                        clearTimeout(ttsTimeoutRef.current);
                        ttsTimeoutRef.current = null;
                    }
                    if (speechSessionRef.current === sessionId) {
                        setIsSpeaking(false);
                        if (autoListen) {
                            window.dispatchEvent(new CustomEvent('butler-auto-listen'));
                        }
                    }
                };

                utter.onend = finish;
                utter.onerror = finish;

                ttsTimeoutRef.current = setTimeout(() => {
                    ttsTimeoutRef.current = null;
                    if (window.speechSynthesis.speaking) {
                        window.speechSynthesis.cancel();
                    }
                    finish();
                }, Math.min(35000, (spokenText.length * 100) + 4000));

                window.speechSynthesis.speak(utter);
            } else {
                setIsSpeaking(false);
                if (autoListen) {
                    globalThis.dispatchEvent(new CustomEvent('butler-auto-listen'));
                }
            }
        }
    };

    const speakResponse = async (rawText: string, language: string, autoListen: boolean, isWhisper?: boolean) => {
        const ttsConfig = getTTSConfig();
        if (!ttsConfig.enabled) return;

        const cleanSpoken = sanitizeTextForSpeech(rawText, language);
        if (!cleanSpoken) return;

        stopCurrentSpeech();
        const sessionId = speechSessionRef.current;

        const isDutch = !language || language.toLowerCase().startsWith('nl');
        const geminiApiKey = (
            localStorage.getItem('butler.gemini_api_key') ||
            (import.meta as any).env?.VITE_GEMINI_API_KEY ||
            ''
        ).trim();

        const tryGemini = async (): Promise<boolean> => {
            if (!geminiApiKey) return false;
            const res = await synthesizeGeminiTTS(cleanSpoken, geminiApiKey, ttsConfig.geminiVoice, {
                isWhisper,
                language
            });
            if (!res || speechSessionRef.current !== sessionId) return false;
            return playAudioBlob(res.blob, sessionId, autoListen, isWhisper);
        };

        const tryDeepgram = async (): Promise<boolean> => {
            if (!isSupabaseConfigured || !supabaseUrl) return false;
            try {
                const { data: sessionData } = await supabase.auth.getSession();
                const jwt = sessionData?.session?.access_token;
                if (!jwt) return false;
                const voice = isDutch ? ttsConfig.deepgramVoiceNl : ttsConfig.deepgramVoiceEn;
                const res = await synthesizeDeepgramTTS(cleanSpoken, supabaseUrl, jwt, language, voice);
                if (!res || speechSessionRef.current !== sessionId) return false;
                return playAudioBlob(res.blob, sessionId, autoListen, isWhisper);
            } catch {
                return false;
            }
        };

        if (ttsConfig.provider === 'native') {
            await playNativeTTS(cleanSpoken, language, autoListen, isWhisper, sessionId);
            return;
        }

        if (ttsConfig.provider === 'deepgram') {
            if (await tryDeepgram()) return;
            if (speechSessionRef.current !== sessionId) return;
            if (await tryGemini()) return;
            if (speechSessionRef.current !== sessionId) return;
            await playNativeTTS(cleanSpoken, language, autoListen, isWhisper, sessionId);
            return;
        }

        if (ttsConfig.provider === 'gemini') {
            if (await tryGemini()) return;
            if (speechSessionRef.current !== sessionId) return;
            await playNativeTTS(cleanSpoken, language, autoListen, isWhisper, sessionId);
            return;
        }

        // 'auto' (default): Gemini Neural TTS (studio Dutch/Flemish/English via user's Gemini key)
        // -> Deepgram Aura-2 (Dutch/English) -> Smart Native Android Neural Voice
        if (await tryGemini()) return;
        if (speechSessionRef.current !== sessionId) return;
        if (await tryDeepgram()) return;
        if (speechSessionRef.current !== sessionId) return;
        await playNativeTTS(cleanSpoken, language, autoListen, isWhisper, sessionId);
    };

    const sendMessage = async (
        text: string,
        options?: {
            forcedLocation?: any;
            gpsUnavailable?: boolean;
            isWhisper?: boolean;
            settingsAssistantMode?: boolean;
            attachments?: Array<{ kind: 'image' | 'pdf'; mimeType: string; fileName?: string; dataUrl: string }>;
        }
    ) => {
        const hasAtt = Array.isArray(options?.attachments) && options!.attachments!.length > 0;
        if ((!activeConnection && !options?.settingsAssistantMode && !hasAtt) || (!text.trim() && !hasAtt)) return;
        const effectiveText = text.trim() || (options?.attachments?.[0]?.kind === 'pdf'
            ? `Analyseer dit PDF-document (${options.attachments[0].fileName || 'document.pdf'}) en vat de belangrijkste punten samen.`
            : 'Analyseer deze afbeelding en vertel wat je ziet of waarmee ik kan helpen.');
        const effectiveConnectionId = activeConnection?.id || 'setup_assistant';
        if (isSendingRef.current && !options?.forcedLocation && !options?.gpsUnavailable) {
            logger.warn('⏳ Ignoring duplicate sendMessage while already processing');
            return;
        }
        isSendingRef.current = true;
        setLoading(true);
        stopCurrentSpeech();

        const tempId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

        try {
            logger.info('Sending message', { textLength: text.length, connectionId: effectiveConnectionId });

            const optimisticMsg: ChatMessage = {
                id: tempId,
                connection_id: effectiveConnectionId,
                user_message: hasAtt
                    ? `${options!.attachments!.map(a => (a.kind === 'pdf' ? `📄 ${a.fileName || 'PDF'}` : `📷 ${a.fileName || 'Foto'}`)).join(' ')}\n${effectiveText}`
                    : effectiveText,
                ai_response: '',
                language: uiState.language || 'nl',
                actions_taken: [],
                created_at: new Date().toISOString()
            };
            setMessages(prev => [...prev, optimisticMsg]);

            // 1. Gather Context & Enrich every entity with HA Device Registry + Area names
            // (so appliances like Wasmachine / Droogkast are ALWAYS discoverable even if entity_id is generic!)
            const areaById = new Map<string, string>();
            (haAreas || []).forEach((a: any) => {
                if (a?.area_id) areaById.set(a.area_id, a.name || a.area_id);
            });
            const deviceById = new Map<string, any>();
            (haDevices || []).forEach((d: any) => {
                if (d?.id) deviceById.set(d.id, d);
            });
            const regByEntityId = new Map<string, any>();
            (haEntitiesRegistry || []).forEach((e: any) => {
                if (e?.entity_id) regByEntityId.set(e.entity_id, e);
            });

            const enrichDevice = (s: any) => {
                const reg = regByEntityId.get(s.entity_id);
                const dev = reg?.device_id ? deviceById.get(reg.device_id) : undefined;
                const areaId = dev?.area_id || reg?.area_id;
                const areaName = areaId ? areaById.get(areaId) : undefined;
                const deviceName = dev?.name_by_user || dev?.name || undefined;
                const devIdentPlatform = Array.isArray(dev?.identifiers) && Array.isArray(dev.identifiers[0])
                    ? dev.identifiers[0][0]
                    : undefined;
                const platform = reg?.platform || dev?.platform || devIdentPlatform || undefined;
                return {
                    entity_id: s.entity_id,
                    ...s,
                    device_id: reg?.device_id || undefined,
                    entity_category: reg?.entity_category || undefined,
                    device_name: deviceName,
                    manufacturer: dev?.manufacturer || undefined,
                    model: dev?.model || undefined,
                    area_name: areaName,
                    platform
                };
            };

            let devices = Object.values(entityStates || {})
                .filter((s: any) => s?.entity_id)
                .map(enrichDevice);

            if (devices.length === 0 && activeConnection) {
                try {
                    const cachedStatesRaw = localStorage.getItem(`ha_entity_states_${activeConnection.id}`);
                    if (cachedStatesRaw) {
                        const statesObj = JSON.parse(cachedStatesRaw);
                        if (statesObj && typeof statesObj === 'object') {
                            devices = Object.values(statesObj).filter((d: any) => d?.entity_id).map(enrichDevice);
                        }
                    }
                    if (devices.length === 0) {
                        const cachedTilesRaw = localStorage.getItem(`dashboard_tiles_${activeConnection.id}`);
                        if (cachedTilesRaw) {
                            const tiles = JSON.parse(cachedTilesRaw);
                            const extracted: any[] = [];
                            if (Array.isArray(tiles)) {
                                tiles.forEach((t: any) => {
                                    if (Array.isArray(t.deviceGroups)) {
                                        t.deviceGroups.forEach((g: any) => {
                                            (g.entities || []).forEach((d: any) => {
                                                const eid = d.entityId || d.entity_id;
                                                if (eid) extracted.push({
                                                    entity_id: eid,
                                                    state: 'unknown',
                                                    device_name: g.name,
                                                    area_name: t.roomName,
                                                    attributes: { friendly_name: d.name }
                                                });
                                            });
                                        });
                                    } else if (Array.isArray(t.devices)) {
                                        t.devices.forEach((d: any) => {
                                            const eid = d.entityId || d.entity_id;
                                            if (eid) extracted.push({
                                                entity_id: eid,
                                                state: d.state || 'unknown',
                                                area_name: t.roomName,
                                                attributes: { friendly_name: d.name }
                                            });
                                        });
                                    }
                                });
                            }
                            if (extracted.length > 0) devices = extracted;
                        }
                    }
                } catch (cacheErr) {
                    logger.warn('Failed to parse cached devices:', cacheErr);
                }
            }

            // 2. Acquire GPS / home coordinates (NON-BLOCKING unless query actually needs live location!)
            const needsLiveGps = /\b(weer|regen|buien|temperatuur|luchtvochtigheid|vochtigheid|buitentemperatuur|buiten|openweather|openmeteo|voorspelling|route|navigeer|navigatie|waze|rijtijd|file|afstand|dichtstbij|in\s+de\s+buurt|waar\s+ben\s+ik|weather|traffic|directions|nearby)\b/i.test(effectiveText);
            let userLocation: { lat: number; lon: number } | null = null;
            if (options?.forcedLocation) {
                userLocation = options.forcedLocation;
                lastKnownLocation = { ...options.forcedLocation, timestamp: Date.now() };
            } else if (lastKnownLocation && (Date.now() - lastKnownLocation.timestamp < 30 * 60 * 1000)) {
                userLocation = { lat: lastKnownLocation.lat, lon: lastKnownLocation.lon };
            } else if (!options?.gpsUnavailable) {
                if (needsLiveGps) {
                    try {
                        const getLocationPromise = Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 1200 });
                        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject('Timeout'), 900));
                        const position: any = await Promise.race([getLocationPromise, timeoutPromise]);
                        userLocation = { lat: position.coords.latitude, lon: position.coords.longitude };
                        lastKnownLocation = { ...userLocation, timestamp: Date.now() };
                    } catch { }
                } else {
                    // Warm GPS cache silently in background (0ms latency impact!)
                    Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 3000 })
                        .then((pos: any) => {
                            if (pos?.coords) {
                                lastKnownLocation = { lat: pos.coords.latitude, lon: pos.coords.longitude, timestamp: Date.now() };
                            }
                        })
                        .catch(() => {});
                }
            }

            if (!userLocation) {
                const dynCoords = getDynamicCoordinates();
                if (dynCoords) userLocation = dynCoords;
            }

            const recentHistory = messages.slice(-6).map(m => ([
                { role: 'user', content: m.user_message },
                { role: 'assistant', content: m.ai_response }
            ])).flat().filter(m => m.content && m.content.trim());

            let aiData: LLMResponse = {} as LLMResponse;

            // 1.5 SOTA Local Fast-Path (<150ms, 0 LLM tokens for unambiguous lights/switches/climate/timers)
            const fastPathResult = (options?.settingsAssistantMode || hasAtt) ? null : await tryLocalFastPath({
                text: effectiveText,
                language: uiState.language || 'nl',
                devices,
                haWebSocket
            });

            if (fastPathResult) {
                logger.info('⚡ Executed via Local Fast-Path (0 LLM tokens)');
                aiData = fastPathResult;
            } else {
                const aiConfig = resolveAIConfig();

                if (aiConfig.apiKey) {
                    try {
                        logger.info(`🧠 Running SOTA Unified ReAct [${aiConfig.provider.toUpperCase()} - ${aiConfig.model}] (${devices.length} entities)`);
                        aiData = await runClientReActOrchestrator({
                            apiKey: aiConfig.apiKey,
                            model: aiConfig.model,
                            provider: aiConfig.provider,
                            userMessage: effectiveText,
                            recentHistory,
                            language: uiState.language || 'nl',
                            devices,
                            haUrl: activeConnection?.api_url,
                            haToken: activeConnection?.api_token || activeConnection?.token,
                            haWebSocket,
                            location: userLocation,
                            connectionId: activeConnection?.id,
                            settingsAssistantMode: options?.settingsAssistantMode,
                            attachments: options?.attachments
                        });
                    } catch (clientErr: any) {
                        logger.error('Client ReAct Orchestrator error:', clientErr);
                        aiData = {
                            text: (uiState.language || 'nl').startsWith('nl')
                                ? `Fout bij uitvoeren van AI: ${clientErr?.message || 'Onbekende fout'}. Controleer je Gemini / OpenRouter API-sleutel in Instellingen.`
                                : `AI execution error: ${clientErr?.message || 'Unknown error'}. Please check your Gemini / OpenRouter API key in Settings.`,
                            actions: [],
                            language: uiState.language || 'nl',
                            confidence: 0,
                            logs: [`[Client] Error: ${clientErr?.message}`]
                        };
                    }
                } else {
                    aiData = {
                        text: (uiState.language || 'nl').startsWith('nl')
                            ? 'Vul eenmalig je Gemini (of OpenRouter) API-sleutel in via Instellingen (⚙️) om Butler AI te activeren.'
                            : 'Please enter your Gemini (or OpenRouter) API key in Settings (⚙️) to activate Butler AI.',
                        actions: [],
                        language: uiState.language || 'nl',
                        confidence: 1.0,
                        logs: ['[Client] No API key configured.']
                    };
                }
            }

            // Execute non-locally-executed client actions (timers, alarms, graphs, etc.)
            let retryTriggered = false;
            let actionGeneratedText: string | undefined = undefined;
            const clientPendingActions = (aiData.actions || []).filter(a => !a.executedLocally);
            if (clientPendingActions.length > 0) {
                const result = await executeActionsClientSide(clientPendingActions, text);
                retryTriggered = result.retryTriggered;
                actionGeneratedText = result.generatedText;
            }

            if (retryTriggered) {
                setMessages(prev => prev.filter(m => m.id !== tempId));
                return;
            }

            const responseText = aiData.text || actionGeneratedText || (
                (uiState.language || 'nl').startsWith('nl')
                    ? 'Ik kon geen antwoord genereren. Probeer het nog eens.'
                    : 'I could not generate an answer. Please try again.'
            );

            const responseLanguage = aiData.language || uiState.language || 'nl-BE';

            // 3. UI Update
            const completedMsg: ChatMessage = {
                ...optimisticMsg,
                ai_response: responseText,
                language: responseLanguage,
                actions_taken: aiData.actions || [],
                scheduled_actions: aiData.scheduled_actions || []
            };

            setMessages(prev => prev.map(m => m.id === tempId ? completedMsg : m));
            addChatMessage(completedMsg);

            // 4. Persist NEW row to Supabase chat_history (strip large base64 camera images before DB insert!)
            try {
                const sanitizedActions = (aiData.actions || []).map(a => {
                    if (a.type === 'camera' && a.data?.snapshot_data_url) {
                        const { snapshot_data_url: _omitted, ...restData } = a.data;
                        return { ...a, data: restData };
                    }
                    return a;
                });

                if (activeConnection?.id) {
                    const { error: insertErr } = await supabase.from('chat_history').insert({
                        connection_id: activeConnection.id,
                        user_message: text,
                        ai_response: { text: responseText, actions: sanitizedActions },
                        actions_taken: sanitizedActions,
                        metadata: { language: responseLanguage }
                    });
                    if (insertErr) {
                        logger.warn('⚠️ chat_history insert error:', insertErr.message);
                    }
                }
            } catch (persistErr) {
                logger.warn('⚠️ Failed to persist chat history to Supabase:', persistErr);
            }

            if (aiData.conversation_mode !== undefined) {
                setConversationMode(aiData.conversation_mode);
            }

            // 5. Neural TTS Playback (Dedicated conversational spoken_text channel — never stiff lists or markdown!)
            const textToSpeak = (aiData.spoken_text || responseText || '').trim();
            if (textToSpeak) {
                const shouldAutoListen = conversationMode || !!aiData.conversation_mode;
                speakResponse(textToSpeak, responseLanguage, shouldAutoListen, options?.isWhisper).catch(() => {});
            }
        } catch (e: any) {
            logger.error('AI Logic Exception', e);
            const errorMsg: ChatMessage = {
                id: tempId,
                connection_id: activeConnection?.id || 'setup_assistant',
                user_message: text,
                ai_response: `⚠️ Fout: ${e?.message || 'Netwerkfout'}`,
                language: uiState.language || 'nl',
                actions_taken: [],
                created_at: new Date().toISOString()
            };
            setMessages(prev => prev.map(m => m.id === tempId ? errorMsg : m));
            addChatMessage(errorMsg);
        } finally {
            isSendingRef.current = false;
            setLoading(false);
        }
    };

    return {
        messages,
        setMessages,
        sendMessage,
        loading,
        isSpeaking,
        stopCurrentSpeech,
        conversationMode,
        setConversationMode
    };
}
