import React, { useState, useEffect } from 'react';
import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { signOut } from '../utils/auth';
import { supabase, supabaseUrl, supabaseAnonKey } from '../lib/supabase';
import { useApp } from '../lib/AppContext';
import {
    GEMINI_MODEL_PRESETS,
    OPENROUTER_MODEL_PRESETS,
    DEFAULT_GEMINI_MODEL,
    DEFAULT_OPENROUTER_MODEL,
    GOOGLE_GEMINI_API_URL,
    OPENROUTER_API_URL,
    ReasoningEffort,
    sanitizeModelId,
    supportsReasoningEffort
} from '../lib/services/modelRegistry';
import { PROACTIVE_WORKERS, triggerProactiveWorker, ProactiveWorkerId } from '../lib/services/proactiveWorkers';
import {
    getConnectedAccountsStatus,
    ConnectedAccountStatus
} from '../lib/services/googleWorkspaceService';
import {
    GEMINI_TTS_VOICES,
    DEEPGRAM_TTS_VOICES_NL,
    TTSProviderPreference,
    getTTSConfig,
    saveTTSConfig,
    synthesizeGeminiTTS,
    synthesizeDeepgramTTS
} from '../utils/speechUtils';
import {
    STTProviderPreference,
    getSTTConfig,
    saveSTTConfig
} from '../utils/turnDetector';
import {
    SITUATION_PROFILES,
    SituationProfileId,
    SecureSetupTarget
} from '../lib/services/settingsCatalog';
import {
    AppliedUndoRecord,
    readAllSettingsSnapshot,
    applyConfirmedSettingsChanges,
    undoSettingsChange,
    triggerAskButlerAboutSetting
} from '../lib/services/settingsBridge';
import {
    getPhoneDeviceContext,
    openNotificationAccessSettings,
    openDndAccessSettings,
    openWriteSettingsAccess,
    openDefaultAssistantSettings,
    getNfcMappings,
    deleteNfcMapping,
    openExternalUrl,
    PhoneDeviceContext,
    NfcTagMapping
} from '../lib/services/deviceControlService';
import { logger } from '../utils/logger';
import { getPlatformCapabilities, isTauriDesktop, isAndroidNative } from '../utils/platform';
import { fetchWithTimeout } from '../utils/home-assistant';
import {
    NativePresenceStatus,
    getNativePresenceStatus,
    configureAndStartPresence,
    stopNativePresence,
    learnHomeWifiSsid,
    syncNativePresenceNow,
    requestPresenceLocationPermissions,
    requestPresenceBatteryExemption
} from '../lib/services/presenceService';

interface FloatingButtonPlugin {
    start(): Promise<{ started: boolean }>;
    stop(): Promise<{ stopped: boolean }>;
    hasOverlayPermission(): Promise<{ hasPermission: boolean }>;
    requestOverlayPermission(): Promise<void>;
    checkPendingVoiceInput(): Promise<{ pending: boolean }>;
}

const FloatingButton = registerPlugin<FloatingButtonPlugin>('FloatingButton');

export const GEMINI_MODELS = GEMINI_MODEL_PRESETS;
export const OPENROUTER_MODELS = OPENROUTER_MODEL_PRESETS;

interface SettingsProps {
    onClose?: () => void;
    focusSection?: SecureSetupTarget | null;
    onOpenOnboarding?: () => void;
}

export const Settings: React.FC<SettingsProps> = ({ onClose, focusSection, onOpenOnboarding }) => {
    const {
        activeConnection,
        entityStates,
        haDevices,
        haEntitiesRegistry,
        haSyncSource,
        haLastError,
        primaryApiUrl,
        fallbackApiUrl,
        resolvedApiUrl,
        saveFallbackApiUrl,
        refreshHAFromServer
    } = useApp();
    const [fallbackUrlInput, setFallbackUrlInput] = useState<string>(fallbackApiUrl || '');
    const [savingFallbackUrl, setSavingFallbackUrl] = useState<boolean>(false);
    const [fallbackUrlNotice, setFallbackUrlNotice] = useState<string | null>(null);
    useEffect(() => { setFallbackUrlInput(fallbackApiUrl || ''); }, [fallbackApiUrl]);
    const platformCaps = getPlatformCapabilities();
    const [floatingEnabled, setFloatingEnabled] = useState(false);
    const [hasPermission, setHasPermission] = useState(false);
    const [snoozeUntil, setSnoozeUntil] = useState<number | null>(null);
    const [voiceAlertsEnabled, setVoiceAlertsEnabled] = useState(true);
    const [clearingHistory, setClearingHistory] = useState(false);

    // SOTA STT Voice Input Settings
    const initialStt = getSTTConfig();
    const [sttProvider, setSttProvider] = useState<STTProviderPreference>(initialStt.provider);
    const [sttBackgroundFilter, setSttBackgroundFilter] = useState<boolean>(initialStt.backgroundFilter);

    // Neural TTS Voice Settings
    const initialTts = getTTSConfig();
    const [ttsEnabled, setTtsEnabled] = useState<boolean>(initialTts.enabled);
    const [ttsProvider, setTtsProvider] = useState<TTSProviderPreference>(initialTts.provider);
    const [ttsGeminiVoice, setTtsGeminiVoice] = useState<string>(initialTts.geminiVoice);
    const [ttsDeepgramVoiceNl, setTtsDeepgramVoiceNl] = useState<string>(initialTts.deepgramVoiceNl);
    const [testingVoice, setTestingVoice] = useState<boolean>(false);
    const [voiceTestStatus, setVoiceTestStatus] = useState<string | null>(null);

    // AI Brain Settings (Client-Side Google Gemini / OpenRouter)
    const [aiProvider, setAiProvider] = useState<'gemini' | 'openrouter'>('gemini');
    const [apiKeyInput, setApiKeyInput] = useState('');
    const [llmModel, setLlmModel] = useState(DEFAULT_GEMINI_MODEL);
    const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('auto');
    const [isCustomModel, setIsCustomModel] = useState(false);
    const [showApiKey, setShowApiKey] = useState(false);
    const [testingKey, setTestingKey] = useState(false);
    const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);
    const [keySaved, setKeySaved] = useState(false);

    // Proactive Workers on-demand runner state
    const [runningWorker, setRunningWorker] = useState<ProactiveWorkerId | null>(null);
    const [workerStatus, setWorkerStatus] = useState<Record<string, { ok: boolean; msg: string }>>({});

    // Connected Personal Assistant Accounts (Google Workspace & Spotify)
    const emptyAccount: ConnectedAccountStatus = { connected: false, expired: false, hasRefreshToken: false, needsReconnect: false, expiresAt: null };
    const [connectedAccounts, setConnectedAccounts] = useState<{ google: ConnectedAccountStatus; spotify: ConnectedAccountStatus }>({
        google: emptyAccount,
        spotify: emptyAccount
    });
    const [linkingProvider, setLinkingProvider] = useState<'google' | 'spotify' | null>(null);
    const [accountNotice, setAccountNotice] = useState<string | null>(null);

    // SOTA Conversational Settings, Situation Profiles & Budget Guardrails state
    const [activeProfile, setActiveProfile] = useState<string>(() => localStorage.getItem('butler.active_profile') || 'balanced');
    const [profileUndo, setProfileUndo] = useState<AppliedUndoRecord | null>(null);
    const [profileBusy, setProfileBusy] = useState<string | null>(null);
    const [dailyBudgetInput, setDailyBudgetInput] = useState<number>(5);
    const [monthlyBudgetInput, setMonthlyBudgetInput] = useState<number>(25);
    const [byokModeInput, setByokModeInput] = useState<boolean>(true);
    const [dailySpentUsd, setDailySpentUsd] = useState<number>(0);
    const [monthlySpentUsd, setMonthlySpentUsd] = useState<number>(0);
    const [savingBudget, setSavingBudget] = useState<boolean>(false);
    const [budgetNotice, setBudgetNotice] = useState<string | null>(null);
    const [habitTipsOptIn, setHabitTipsOptIn] = useState<boolean>(() => localStorage.getItem('butler.proactive_suggestions_opt_in') !== 'false');
    const [phoneContext, setPhoneContext] = useState<PhoneDeviceContext | null>(null);
    const [nfcMappings, setNfcMappings] = useState<NfcTagMapping[]>(() => getNfcMappings());
    const [presenceStatus, setPresenceStatus] = useState<NativePresenceStatus | null>(null);
    const [presenceBusy, setPresenceBusy] = useState<boolean>(false);
    const [presenceNotice, setPresenceNotice] = useState<string | null>(null);
    const [presenceRadiusInput, setPresenceRadiusInput] = useState<number>(120);

    const refreshPresenceStatus = async () => {
        if (!isAndroidNative()) return;
        try {
            const st = await getNativePresenceStatus();
            if (st) {
                setPresenceStatus(st);
                if (st.radiusMeters >= 60) setPresenceRadiusInput(st.radiusMeters);
            }
        } catch { }
    };

    const refreshPhoneCapabilities = async () => {
        try {
            const ctx = await getPhoneDeviceContext();
            setPhoneContext(ctx);
            setNfcMappings(getNfcMappings());
            await refreshPresenceStatus();
        } catch { }
    };

    const loadBudgetAndMeta = async () => {
        try {
            const snap = await readAllSettingsSnapshot(activeConnection?.id);
            setActiveProfile(snap.active_profile || 'balanced');
            setDailyBudgetInput(snap.wallet_usage.daily_limit_usd);
            setMonthlyBudgetInput(snap.wallet_usage.monthly_limit_usd);
            setByokModeInput(snap.wallet_usage.byok_mode);
            setDailySpentUsd(snap.wallet_usage.daily_spent_usd);
            setMonthlySpentUsd(snap.wallet_usage.monthly_spent_usd);
            setHabitTipsOptIn(snap.values.proactive_suggestions_opt_in !== false);
            setTtsEnabled(Boolean(snap.values.tts_enabled));
            setTtsProvider(snap.values.tts_provider as TTSProviderPreference);
            setTtsGeminiVoice(String(snap.values.tts_gemini_voice || 'Orus'));
            setTtsDeepgramVoiceNl(String(snap.values.tts_deepgram_voice_nl || 'aura-2-sander-nl'));
            setSttProvider(snap.values.stt_provider as STTProviderPreference);
            setSttBackgroundFilter(Boolean(snap.values.stt_background_filter));
            setVoiceAlertsEnabled(Boolean(snap.values.voice_alerts_enabled));
            setFloatingEnabled(Boolean(snap.values.floating_button_enabled));
        } catch { }
    };

    const askButlerAboutSection = (topicPrompt: string) => {
        onClose?.();
        setTimeout(() => triggerAskButlerAboutSetting(topicPrompt, true), 120);
    };

    const handleApplySituationProfile = async (profileId: SituationProfileId) => {
        const prof = SITUATION_PROFILES.find(p => p.id === profileId);
        if (!prof || profileBusy) return;
        setProfileBusy(profileId);
        const res = await applyConfirmedSettingsChanges(prof.changes, {
            source: 'profile',
            summary: `Situatieprofiel: ${prof.name}`,
            profileId,
            connectionId: activeConnection?.id
        });
        setProfileBusy(null);
        if (res.success && res.undoRecord) {
            setActiveProfile(profileId);
            setProfileUndo(res.undoRecord);
            loadBudgetAndMeta();
        }
    };

    const handleUndoProfile = async () => {
        if (!profileUndo) return;
        setProfileBusy('undo');
        await undoSettingsChange(profileUndo);
        setProfileBusy(null);
        setProfileUndo(null);
        loadBudgetAndMeta();
    };

    const handleSaveBudgetGuardrails = async () => {
        setSavingBudget(true);
        setBudgetNotice(null);
        const res = await applyConfirmedSettingsChanges(
            [
                { setting_id: 'daily_budget_usd', value: Math.max(0, Number(dailyBudgetInput) || 0) },
                { setting_id: 'monthly_budget_usd', value: Math.max(0, Number(monthlyBudgetInput) || 0) },
                { setting_id: 'byok_mode', value: byokModeInput }
            ],
            {
                source: 'manual',
                summary: 'Budget & guardrails bijgewerkt',
                connectionId: activeConnection?.id
            }
        );
        setSavingBudget(false);
        setBudgetNotice(res.success ? '✅ Budget & guardrails opgeslagen' : `❌ ${res.error}`);
        if (res.success) setTimeout(() => setBudgetNotice(null), 3500);
    };

    const refreshConnectedAccounts = async (autoRefresh = true) => {
        try {
            const status = await getConnectedAccountsStatus({ autoRefresh });
            setConnectedAccounts(status);
        } catch { }
    };

    const startProviderOAuthLink = async (provider: 'google' | 'spotify') => {
        setLinkingProvider(provider);
        setAccountNotice(null);
        const label = provider === 'google' ? 'Google Workspace' : 'Spotify';
        const expectedHost = provider === 'google' ? 'https://accounts.google.com/' : 'https://accounts.spotify.com/';
        const fnSlug = provider === 'google' ? 'auth-google-init' : 'auth-spotify-init';

        try {
            const sbUrl = supabaseUrl.replace(/\/+$/, '');
            const sbAnon = supabaseAnonKey;
            const { data: sessionData } = await supabase.auth.getSession();
            const jwt = sessionData?.session?.access_token;
            if (!sbUrl || !jwt) {
                setAccountNotice(`⚠️ Log eerst in met je account om ${label} te koppelen.`);
                return;
            }

            const initEndpoint = `${sbUrl}/functions/v1/${fnSlug}`;
            const authHeaders: Record<string, string> = {
                Authorization: `Bearer ${jwt}`,
                ...(sbAnon ? { apikey: sbAnon } : {})
            };

            let authUrl = '';

            if (Capacitor.isNativePlatform()) {
                const res = await CapacitorHttp.get({
                    url: `${initEndpoint}?format=json`,
                    headers: authHeaders,
                    disableRedirects: true,
                    connectTimeout: 10000,
                    readTimeout: 10000
                });

                const hdrs = res.headers || {};
                const locHeader = hdrs.Location || hdrs.location || Object.entries(hdrs).find(([k]) => k.toLowerCase() === 'location')?.[1] || '';
                const jsonUrl = typeof res.data === 'object' && res.data?.url ? String(res.data.url) : '';
                const finalUrl = typeof res.url === 'string' && res.url.startsWith(expectedHost) ? res.url : '';
                authUrl = String(jsonUrl || locHeader || finalUrl || '').trim();

                if (!authUrl) {
                    const errDetail = typeof res.data === 'object'
                        ? (res.data?.error || res.data?.message || JSON.stringify(res.data))
                        : String(res.data || `HTTP ${res.status}`);
                    throw new Error(`Kon ${label}-login niet starten (${res.status}): ${errDetail}`);
                }
            } else {
                const res = await fetchWithTimeout(`${initEndpoint}?format=json`, {
                    method: 'GET',
                    headers: authHeaders,
                    redirect: 'manual'
                }, 10000);
                const locHeader = res.headers.get('location') || '';
                if (locHeader) {
                    authUrl = locHeader;
                } else if (res.ok) {
                    const body = await res.json().catch(() => null);
                    authUrl = body?.url || '';
                } else {
                    const txt = await res.text().catch(() => '');
                    throw new Error(`HTTP ${res.status}: ${txt}`);
                }
            }

            if (!authUrl.startsWith(expectedHost)) {
                throw new Error(`Ongeldige ${label} URL ontvangen: ${authUrl.slice(0, 80)}`);
            }

            const parsed = new URL(authUrl);
            if (!parsed.searchParams.get('client_id')) {
                throw new Error(`${provider === 'google' ? 'GOOGLE_CLIENT_ID' : 'SPOTIFY_CLIENT_ID'} ontbreekt in je Supabase Edge Function secrets.`);
            }

            if (isTauriDesktop()) {
                const { openUrl } = await import('@tauri-apps/plugin-opener');
                await openUrl(authUrl);
            } else if (Capacitor.isNativePlatform()) {
                const finishListener = await Browser.addListener('browserFinished', () => {
                    refreshConnectedAccounts(true);
                    finishListener.remove().catch(() => {});
                });
                await Browser.open({ url: authUrl });
            } else {
                window.open(authUrl, '_blank', 'noopener,noreferrer');
            }
            setAccountNotice(`✅ ${label}-inlogscherm geopend. Na éénmalige toestemming blijft je account permanent gekoppeld (ook na herstart of app-update).`);
        } catch (e: any) {
            setAccountNotice(`❌ Fout bij ${label} koppelen: ${e?.message || e}`);
        } finally {
            setLinkingProvider(null);
        }
    };

    useEffect(() => {
        const savedEnabled = localStorage.getItem('floatingButton.enabled') === 'true';
        const savedSnooze = localStorage.getItem('floatingButton.snoozeUntil');

        const savedProvider = (localStorage.getItem('butler.ai_provider') as 'gemini' | 'openrouter') || 'gemini';
        setAiProvider(savedProvider);

        const providerKey = savedProvider === 'gemini'
            ? (localStorage.getItem('butler.gemini_api_key') || (import.meta as any).env?.VITE_GEMINI_API_KEY || '')
            : (localStorage.getItem('butler.openrouter_api_key') || (import.meta as any).env?.VITE_OPENROUTER_API_KEY || '');
        setApiKeyInput(providerKey);

        const savedModelRaw = savedProvider === 'gemini'
            ? (localStorage.getItem('butler.gemini_model') || localStorage.getItem('butler.llm_model') || DEFAULT_GEMINI_MODEL)
            : (localStorage.getItem('butler.openrouter_model') || localStorage.getItem('butler.llm_model') || DEFAULT_OPENROUTER_MODEL);
        const cleanSavedModel = sanitizeModelId(savedModelRaw, savedProvider);
        setLlmModel(cleanSavedModel);

        const presets = savedProvider === 'gemini' ? GEMINI_MODELS : OPENROUTER_MODELS;
        setIsCustomModel(!presets.some(m => m.id === cleanSavedModel));

        const savedEffort = localStorage.getItem('butler.reasoning_effort') as ReasoningEffort | null;
        if (savedEffort && ['auto', 'low', 'medium', 'high'].includes(savedEffort)) {
            setReasoningEffort(savedEffort);
        }

        if (savedSnooze) {
            const snoozeTime = parseInt(savedSnooze, 10);
            if (snoozeTime > Date.now()) {
                setSnoozeUntil(snoozeTime);
                setFloatingEnabled(false);
            } else {
                localStorage.removeItem('floatingButton.snoozeUntil');
                setFloatingEnabled(savedEnabled);
            }
        } else {
            setFloatingEnabled(savedEnabled);
        }

        checkPermission();
        refreshConnectedAccounts();

        const onVisChange = () => {
            if (document.visibilityState === 'visible') {
                checkPermission();
                refreshConnectedAccounts(true);
            }
        };
        const onWindowFocus = () => {
            refreshConnectedAccounts(true);
        };
        document.addEventListener('visibilitychange', onVisChange);
        window.addEventListener('focus', onWindowFocus);

        const { data: authSub } = supabase.auth.onAuthStateChange((_event, session) => {
            if (session?.user?.id) {
                refreshConnectedAccounts(true);
            }
        });

        let appStateHandle: { remove: () => Promise<void> } | null = null;
        if (Capacitor.isNativePlatform()) {
            CapacitorApp.addListener('appStateChange', ({ isActive }) => {
                if (isActive) {
                    checkPermission();
                    refreshConnectedAccounts(true);
                }
            }).then((h) => { appStateHandle = h; }).catch(() => {});
        }

        const savedVoiceAlerts = localStorage.getItem('settings.voiceAlerts');
        if (savedVoiceAlerts !== null) {
            setVoiceAlertsEnabled(savedVoiceAlerts === 'true');
        }

        loadBudgetAndMeta();
        refreshPhoneCapabilities();
        const onSettingsSynced = () => {
            loadBudgetAndMeta();
            refreshPhoneCapabilities();
        };
        window.addEventListener('butler-settings-updated', onSettingsSynced);

        return () => {
            document.removeEventListener('visibilitychange', onVisChange);
            window.removeEventListener('focus', onWindowFocus);
            window.removeEventListener('butler-settings-updated', onSettingsSynced);
            authSub?.subscription?.unsubscribe();
            appStateHandle?.remove().catch(() => {});
        };
    }, []);

    useEffect(() => {
        if (!focusSection) return;
        const targetId =
            focusSection === 'byok_api_keys'
                ? 'settings-section-ai-brain'
                : focusSection === 'google_oauth' || focusSection === 'spotify_oauth'
                    ? 'settings-section-accounts'
                    : focusSection === 'home_assistant_setup'
                        ? 'settings-section-ha'
                        : focusSection === 'presence_setup'
                            ? 'settings-section-presence'
                            : null;
        if (!targetId) return;
        const timer = setTimeout(() => {
            const el = document.getElementById(targetId);
            if (el) {
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        }, 180);
        return () => clearTimeout(timer);
    }, [focusSection]);

    const checkPermission = async () => {
        if (!isAndroidNative()) return;
        try {
            const result = await FloatingButton.hasOverlayPermission();
            setHasPermission(result.hasPermission);
        } catch (e) {
            logger.warn('FloatingButton plugin not available (web mode)');
        }
    };

    const handleToggle = async () => {
        if (!isAndroidNative()) return;
        if (!floatingEnabled) {
            // Turning ON
            if (!hasPermission) {
                await FloatingButton.requestOverlayPermission();
                return;
            }

            try {
                await FloatingButton.start();
                setFloatingEnabled(true);
                localStorage.setItem('floatingButton.enabled', 'true');
                localStorage.removeItem('floatingButton.snoozeUntil');
                setSnoozeUntil(null);
            } catch (e: any) {
                logger.error('Failed to start floating button:', e);
                alert('Failed to enable floating button. Please grant overlay permission in settings.');
            }
        } else {
            // Turning OFF (indefinitely)
            await stopFloatingButton();
            localStorage.setItem('floatingButton.enabled', 'false');
        }
    };

    const stopFloatingButton = async () => {
        if (!isAndroidNative()) return;
        try {
            await FloatingButton.stop();
            setFloatingEnabled(false);
        } catch (e) {
            logger.warn('FloatingButton plugin not available');
        }
    };

    const handleSnooze = async (hours: number) => {
        const snoozeMs = hours * 60 * 60 * 1000;
        const snoozeTime = Date.now() + snoozeMs;

        await stopFloatingButton();
        setSnoozeUntil(snoozeTime);
        localStorage.setItem('floatingButton.snoozeUntil', snoozeTime.toString());
        localStorage.setItem('floatingButton.enabled', 'true'); // Remember it was enabled
    };

    const handleSnoozeUntilTomorrow = async () => {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(8, 0, 0, 0); // 8 AM tomorrow

        await stopFloatingButton();
        setSnoozeUntil(tomorrow.getTime());
        localStorage.setItem('floatingButton.snoozeUntil', tomorrow.getTime().toString());
        localStorage.setItem('floatingButton.enabled', 'true');
    };

    const formatSnoozeRemaining = () => {
        if (!snoozeUntil) return '';
        const remaining = snoozeUntil - Date.now();
        const hours = Math.floor(remaining / (60 * 60 * 1000));
        const minutes = Math.floor((remaining % (60 * 60 * 1000)) / (60 * 1000));
        return `${hours}h ${minutes}m remaining`;
    };

    return (
        <div className="settings-panel" style={{
            padding: '20px',
            background: 'var(--bg-card)',
            borderRadius: '16px',
            border: '1px solid var(--border)',
            maxHeight: '80vh',
            overflowY: 'auto'
        }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <h2 style={{ margin: 0 }}>⚙️ Settings</h2>
                    <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '2px 7px', borderRadius: '999px', background: 'rgba(99,102,241,0.18)', color: '#a5b4fc' }}>v3.16.0</span>
                </div>
                {onClose && <button onClick={onClose} style={{ background: 'none', border: 'none', fontSize: '1.5rem', cursor: 'pointer' }}>×</button>}
            </div>

            {/* SOTA Conversational Setup Assistant & Situation Profiles */}
            <div style={{
                marginBottom: '20px',
                padding: '15px',
                background: 'linear-gradient(145deg, rgba(99, 102, 241, 0.16), rgba(16, 185, 129, 0.08))',
                borderRadius: '14px',
                border: '1px solid rgba(129, 140, 248, 0.38)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px'
            }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                    <h3 style={{ margin: 0, fontSize: '0.96rem', color: '#e0e7ff' }}>✨ Stel Butler in met AI</h3>
                    <span style={{ fontSize: '0.7rem', color: '#a5b4fc', fontWeight: 700 }}>Veilig met bevestiging</span>
                </div>
                <p style={{ margin: 0, fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                    Laat Butler elke instelling in gewone mensentaal uitleggen of direct voor je klaarzetten — inclusief kostenindicatie en 1-tik <em>Ongedaan maken</em>.
                </p>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button
                        type="button"
                        onClick={() =>
                            askButlerAboutSection(
                                'Help me mijn Butler-instellingen te bekijken en optimaal in te stellen. Leg kort uit hoe ik er nu voor sta (incl. eventuele verbeterpunten) en vraag wat ik wil aanpassen.'
                            )
                        }
                        style={{
                            flex: 1,
                            minWidth: '150px',
                            padding: '9px 12px',
                            borderRadius: '10px',
                            border: 'none',
                            background: 'linear-gradient(135deg, #6366f1, #4f46e5)',
                            color: '#ffffff',
                            fontSize: '0.8rem',
                            fontWeight: 700,
                            cursor: 'pointer'
                        }}
                    >
                        💬 Stel in via Chat
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            if (onOpenOnboarding) {
                                onOpenOnboarding();
                            } else {
                                onClose?.();
                                window.dispatchEvent(new CustomEvent('butler-open-onboarding'));
                            }
                        }}
                        style={{
                            flex: 1,
                            minWidth: '140px',
                            padding: '9px 12px',
                            borderRadius: '10px',
                            border: '1px solid rgba(165, 180, 252, 0.4)',
                            background: 'rgba(99, 102, 241, 0.14)',
                            color: '#e0e7ff',
                            fontSize: '0.8rem',
                            fontWeight: 700,
                            cursor: 'pointer'
                        }}
                    >
                        🧭 Setup-Gids (4 stappen)
                    </button>
                </div>

                {/* Situation Profiles Quick Switcher */}
                <div style={{ paddingTop: '6px', borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                    <div style={{ fontSize: '0.73rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '6px' }}>
                        ⚡ Situatieprofielen (1 tik → bundel instellingen)
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {SITUATION_PROFILES.map(p => {
                            const isActive = activeProfile === p.id;
                            return (
                                <button
                                    key={p.id}
                                    type="button"
                                    disabled={profileBusy !== null}
                                    onClick={() => handleApplySituationProfile(p.id)}
                                    title={`${p.plainExplanation} (${p.estimatedCostNote})`}
                                    style={{
                                        padding: '6px 10px',
                                        borderRadius: '999px',
                                        border: isActive ? '1.5px solid #818cf8' : '1px solid rgba(255,255,255,0.14)',
                                        background: isActive ? 'rgba(99, 102, 241, 0.28)' : 'rgba(255,255,255,0.04)',
                                        color: isActive ? '#ffffff' : '#cbd5e1',
                                        fontSize: '0.74rem',
                                        fontWeight: isActive ? 700 : 600,
                                        cursor: 'pointer'
                                    }}
                                >
                                    {profileBusy === p.id ? '⏳' : p.icon} {p.name.split(' (')[0]}
                                </button>
                            );
                        })}
                    </div>
                    {profileUndo && (
                        <div style={{
                            marginTop: '8px',
                            padding: '7px 10px',
                            borderRadius: '9px',
                            background: 'rgba(16, 185, 129, 0.14)',
                            border: '1px solid rgba(16, 185, 129, 0.35)',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '8px',
                            fontSize: '0.75rem',
                            color: '#6ee7b7'
                        }}>
                            <span>✅ {profileUndo.summary} toegepast</span>
                            <button
                                type="button"
                                onClick={handleUndoProfile}
                                style={{
                                    padding: '4px 9px',
                                    borderRadius: '7px',
                                    border: '1px solid rgba(251, 191, 36, 0.45)',
                                    background: 'rgba(245, 158, 11, 0.16)',
                                    color: '#fde68a',
                                    fontSize: '0.72rem',
                                    fontWeight: 700,
                                    cursor: 'pointer'
                                }}
                            >
                                ↩️ Ongedaan maken
                            </button>
                        </div>
                    )}
                </div>
            </div>

            {/* AI Brain Section (Google Gemini & OpenRouter) */}
            <div id="settings-section-ai-brain" style={{
                marginBottom: '24px',
                padding: '16px',
                background: 'rgba(99, 102, 241, 0.08)',
                borderRadius: '12px',
                border: focusSection === 'byok_api_keys' ? '2px solid #6366f1' : '1px solid rgba(99, 102, 241, 0.25)'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px', gap: '8px' }}>
                    <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
                        🧠 AI Brain (Client-Side ReAct)
                    </h3>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <button
                            type="button"
                            onClick={() => askButlerAboutSection('Leg me in eenvoudige taal het verschil uit tussen de AI-modellen (Flash-Lite, 3.8 Flash, Hydrogen, Argon) en de denkdiepte (reasoning effort), inclusief wat het ongeveer kost en wat bij mij past.')}
                            title="Vraag Butler uitleg over AI Brain"
                            style={{ background: 'rgba(99,102,241,0.18)', border: '1px solid rgba(129,140,248,0.4)', color: '#c7d2fe', borderRadius: '999px', padding: '2px 8px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer' }}
                        >
                            ? Uitleg
                        </button>
                        <span style={{
                            fontSize: '0.75rem',
                            fontWeight: 600,
                            padding: '2px 8px',
                            borderRadius: '999px',
                            background: apiKeyInput ? '#dcfce7' : '#fef9c3',
                            color: apiKeyInput ? '#15803d' : '#854d0e'
                        }}>
                            {apiKeyInput ? (aiProvider === 'gemini' ? '🟢 Gemini Direct' : '🟢 OpenRouter') : '🟡 Sleutel Vereist'}
                        </span>
                    </div>
                </div>
                <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '14px', lineHeight: '1.4' }}>
                    Butler draait direct op jouw toestel via een Single ReAct Orchestrator met live tools voor weer (dauwpunt & windstoten), Home Assistant besturing en geheugen.
                </p>

                {/* Provider Selector Tabs */}
                <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
                    <button
                        type="button"
                        onClick={() => {
                            setAiProvider('gemini');
                            const storedKey = localStorage.getItem('butler.gemini_api_key') || (import.meta as any).env?.VITE_GEMINI_API_KEY || '';
                            setApiKeyInput(storedKey);
                            const storedModel = sanitizeModelId(
                                localStorage.getItem('butler.gemini_model') || DEFAULT_GEMINI_MODEL,
                                'gemini'
                            );
                            setLlmModel(storedModel);
                            setIsCustomModel(!GEMINI_MODELS.some(m => m.id === storedModel));
                            setTestResult(null);
                        }}
                        style={{
                            flex: 1,
                            padding: '8px 10px',
                            borderRadius: '8px',
                            border: aiProvider === 'gemini' ? '2px solid #4f46e5' : '1px solid var(--border, #3a3a4a)',
                            background: aiProvider === 'gemini' ? 'rgba(79, 70, 229, 0.2)' : 'var(--bg-card, #1a1a24)',
                            color: 'var(--text-primary, #ffffff)',
                            fontWeight: aiProvider === 'gemini' ? 600 : 400,
                            cursor: 'pointer',
                            fontSize: '0.85rem'
                        }}
                    >
                        🔵 Google Gemini (Aanbevolen)
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            setAiProvider('openrouter');
                            const storedKey = localStorage.getItem('butler.openrouter_api_key') || (import.meta as any).env?.VITE_OPENROUTER_API_KEY || '';
                            setApiKeyInput(storedKey);
                            const storedModel = sanitizeModelId(
                                localStorage.getItem('butler.openrouter_model') || DEFAULT_OPENROUTER_MODEL,
                                'openrouter'
                            );
                            setLlmModel(storedModel);
                            setIsCustomModel(!OPENROUTER_MODELS.some(m => m.id === storedModel));
                            setTestResult(null);
                        }}
                        style={{
                            flex: 1,
                            padding: '8px 10px',
                            borderRadius: '8px',
                            border: aiProvider === 'openrouter' ? '2px solid #4f46e5' : '1px solid var(--border, #3a3a4a)',
                            background: aiProvider === 'openrouter' ? 'rgba(79, 70, 229, 0.2)' : 'var(--bg-card, #1a1a24)',
                            color: 'var(--text-primary, #ffffff)',
                            fontWeight: aiProvider === 'openrouter' ? 600 : 400,
                            cursor: 'pointer',
                            fontSize: '0.85rem'
                        }}
                    >
                        🟣 OpenRouter
                    </button>
                </div>

                {/* Model Selector */}
                <div style={{ marginBottom: '12px' }}>
                    <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px', color: 'var(--text-primary, #ffffff)' }}>
                        AI Model ({aiProvider === 'gemini' ? 'Google AI Studio' : 'OpenRouter'})
                    </label>
                    <select
                        value={isCustomModel ? 'custom' : llmModel}
                        onChange={(e) => {
                            const val = e.target.value;
                            if (val === 'custom') {
                                setIsCustomModel(true);
                            } else {
                                setIsCustomModel(false);
                                setLlmModel(val);
                            }
                        }}
                        style={{
                            width: '100%',
                            padding: '10px 12px',
                            borderRadius: '8px',
                            border: isCustomModel ? '2px solid #818cf8' : '1px solid var(--border, #3a3a4a)',
                            background: 'var(--bg-elevated, #252532)',
                            color: 'var(--text-primary, #ffffff)',
                            fontSize: '0.85rem',
                            outline: 'none'
                        }}
                    >
                        {(aiProvider === 'gemini' ? GEMINI_MODELS : OPENROUTER_MODELS).map((m) => (
                            <option key={m.id} value={m.id} style={{ background: '#1a1a24', color: '#ffffff' }}>
                                {m.label}
                            </option>
                        ))}
                        <option value="custom" style={{ background: '#1a1a24', color: '#818cf8', fontWeight: 600 }}>
                            ✏️ Ander / Aangepast model (handmatig invoeren)...
                        </option>
                    </select>

                    {isCustomModel ? (
                        <div style={{
                            marginTop: '8px',
                            padding: '10px 12px',
                            background: 'rgba(99, 102, 241, 0.12)',
                            borderRadius: '8px',
                            border: '1px solid rgba(99, 102, 241, 0.35)'
                        }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                                <span style={{ fontSize: '0.75rem', fontWeight: 600, color: '#818cf8' }}>
                                    ✏️ Aangepast Model ID:
                                </span>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setIsCustomModel(false);
                                        setLlmModel(aiProvider === 'gemini' ? DEFAULT_GEMINI_MODEL : DEFAULT_OPENROUTER_MODEL);
                                    }}
                                    style={{
                                        background: 'none',
                                        border: 'none',
                                        color: 'var(--text-secondary, #9ca3af)',
                                        fontSize: '0.75rem',
                                        cursor: 'pointer',
                                        textDecoration: 'underline'
                                    }}
                                >
                                    Standaard model herstellen
                                </button>
                            </div>
                            <input
                                type="text"
                                value={llmModel}
                                autoFocus
                                onChange={(e) => setLlmModel(e.target.value)}
                                onBlur={() => {
                                    const clean = sanitizeModelId(llmModel, aiProvider);
                                    setLlmModel(clean);
                                    const presets = aiProvider === 'gemini' ? GEMINI_MODELS : OPENROUTER_MODELS;
                                    if (presets.some(m => m.id === clean)) {
                                        setIsCustomModel(false);
                                    }
                                }}
                                placeholder={aiProvider === 'gemini' ? `bijv. ${DEFAULT_GEMINI_MODEL}` : `bijv. ${DEFAULT_OPENROUTER_MODEL}`}
                                style={{
                                    width: '100%',
                                    padding: '8px 10px',
                                    borderRadius: '6px',
                                    border: '1px solid var(--border, #3a3a4a)',
                                    background: 'var(--bg-elevated, #252532)',
                                    color: 'var(--text-primary, #ffffff)',
                                    caretColor: '#6366f1',
                                    fontSize: '0.85rem',
                                    fontFamily: 'monospace',
                                    outline: 'none'
                                }}
                            />
                            <p style={{ margin: '6px 0 0 0', fontSize: '0.72rem', color: 'var(--text-secondary, #9ca3af)', lineHeight: '1.3' }}>
                                💡 <strong>Tip:</strong> Butler migreert verlopen modellen automatisch naar het nieuwste actieve alternatief en valt bij rate-limits automatisch terug op de failover-keten.
                            </p>
                        </div>
                    ) : (
                        <div style={{ marginTop: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary, #9ca3af)' }}>
                                Actief model: <code style={{ color: '#818cf8', fontWeight: 600 }}>{llmModel}</code>
                            </span>
                            <button
                                type="button"
                                onClick={() => setIsCustomModel(true)}
                                style={{
                                    background: 'none',
                                    border: 'none',
                                    color: '#818cf8',
                                    fontSize: '0.75rem',
                                    cursor: 'pointer',
                                    textDecoration: 'underline',
                                    padding: '0'
                                }}
                            >
                                ✏️ Ander model invoeren
                            </button>
                        </div>
                    )}
                </div>

                {/* Reasoning Effort Selector */}
                {supportsReasoningEffort(llmModel) && (
                    <div style={{ marginBottom: '12px' }}>
                        <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px', color: 'var(--text-primary, #ffffff)' }}>
                            Denkniveau (Snelheid vs. Logica)
                        </label>
                        <select
                            value={reasoningEffort}
                            onChange={(e) => setReasoningEffort(e.target.value as ReasoningEffort)}
                            style={{
                                width: '100%',
                                padding: '9px 12px',
                                borderRadius: '8px',
                                border: '1px solid var(--border, #3a3a4a)',
                                background: 'var(--bg-elevated, #252532)',
                                color: 'var(--text-primary, #ffffff)',
                                fontSize: '0.85rem',
                                outline: 'none'
                            }}
                        >
                            <option value="auto" style={{ background: '#1a1a24', color: '#ffffff' }}>
                                ✨ Automatisch / Adaptief (Aanbevolen — 3-laags: Lokaal → Flash-Lite → Flash / Hydrogen)
                            </option>
                            <option value="low" style={{ background: '#1a1a24', color: '#ffffff' }}>
                                ⚡ Altijd Laag (Snelste spraak & smart home acties)
                            </option>
                            <option value="medium" style={{ background: '#1a1a24', color: '#ffffff' }}>
                                ⚖️ Altijd Gemiddeld (Extra nauwkeurig met ruimere denktijd)
                            </option>
                            <option value="high" style={{ background: '#1a1a24', color: '#ffffff' }}>
                                🧠 Altijd Hoog (Maximaal redeneren, tot 60s denktijd)
                            </option>
                        </select>
                        {reasoningEffort === 'auto' && (
                            <p style={{ margin: '5px 0 0 0', fontSize: '0.72rem', color: 'var(--text-secondary, #9ca3af)', lineHeight: '1.35' }}>
                                <strong>3-laags SOTA routing:</strong> snelle vragen gaan via <strong>Flash-Lite (&lt;1s)</strong>, foto&apos;s/mails/grafieken/meerdere domeinen schakelen zelf op naar <strong>Gemini 3.5/3.6 Flash (~1,3s)</strong> en complexe automatiseringen of berekeningen naar <strong>Gemini 4 Hydrogen</strong> met adaptieve denktijd (tot 60s).
                            </p>
                        )}
                    </div>
                )}

                {/* API Key Input */}
                <div style={{ marginBottom: '12px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                        <label style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-primary, #ffffff)' }}>
                            {aiProvider === 'gemini' ? 'Google Gemini API-Sleutel (AIzaSy...)' : 'OpenRouter API-Sleutel (sk-or-...)'}
                        </label>
                        {aiProvider === 'gemini' && (
                            <a
                                href="https://aistudio.google.com/app/apikey"
                                onClick={(e) => {
                                    e.preventDefault();
                                    openExternalUrl('https://aistudio.google.com/app/apikey');
                                }}
                                style={{ fontSize: '0.75rem', color: '#818cf8', textDecoration: 'none', cursor: 'pointer' }}
                            >
                                🔗 Gratis ophalen bij Google
                            </a>
                        )}
                    </div>
                    <div style={{ display: 'flex', gap: '8px' }}>
                        <input
                            type={showApiKey ? 'text' : 'password'}
                            value={apiKeyInput}
                            onChange={(e) => {
                                const val = e.target.value;
                                setApiKeyInput(val);
                                if (val.startsWith('AIzaSy') && aiProvider !== 'gemini') {
                                    setAiProvider('gemini');
                                    setLlmModel(DEFAULT_GEMINI_MODEL);
                                    setIsCustomModel(false);
                                } else if (val.startsWith('sk-or-') && aiProvider !== 'openrouter') {
                                    setAiProvider('openrouter');
                                    setLlmModel(DEFAULT_OPENROUTER_MODEL);
                                    setIsCustomModel(false);
                                }
                            }}
                            placeholder={aiProvider === 'gemini' ? 'AIzaSy...' : 'sk-or-v1-...'}
                            style={{
                                flex: 1,
                                padding: '10px 12px',
                                borderRadius: '8px',
                                border: '1px solid var(--border, #3a3a4a)',
                                background: 'var(--bg-elevated, #252532)',
                                color: 'var(--text-primary, #ffffff)',
                                caretColor: '#6366f1',
                                fontSize: '0.9rem',
                                outline: 'none'
                            }}
                        />
                        <button
                            type="button"
                            onClick={() => setShowApiKey(!showApiKey)}
                            style={{
                                padding: '8px 14px',
                                borderRadius: '8px',
                                border: '1px solid var(--border, #3a3a4a)',
                                background: 'var(--bg-card, #1a1a24)',
                                color: 'var(--text-primary, #ffffff)',
                                cursor: 'pointer',
                                fontSize: '0.8rem'
                            }}
                        >
                            {showApiKey ? 'Verberg' : 'Toon'}
                        </button>
                    </div>
                </div>

                {/* Action Buttons */}
                <div style={{ display: 'flex', gap: '8px', marginTop: '10px' }}>
                    <button
                        onClick={() => {
                            const trimmed = apiKeyInput.trim();
                            const resolvedProvider: 'gemini' | 'openrouter' = trimmed.startsWith('sk-or-')
                                ? 'openrouter'
                                : trimmed.startsWith('AIzaSy')
                                    ? 'gemini'
                                    : aiProvider;
                            const cleanModel = sanitizeModelId(llmModel, resolvedProvider);
                            setAiProvider(resolvedProvider);
                            setLlmModel(cleanModel);
                            const activePresets = resolvedProvider === 'gemini' ? GEMINI_MODELS : OPENROUTER_MODELS;
                            setIsCustomModel(!activePresets.some(m => m.id === cleanModel));

                            localStorage.setItem('butler.ai_provider', resolvedProvider);
                            if (resolvedProvider === 'gemini') {
                                localStorage.setItem('butler.gemini_api_key', trimmed);
                                localStorage.setItem('butler.gemini_model', cleanModel);
                            } else {
                                localStorage.setItem('butler.openrouter_api_key', trimmed);
                                localStorage.setItem('butler.openrouter_model', cleanModel);
                            }
                            localStorage.setItem('butler.api_key', trimmed);
                            localStorage.setItem('butler.llm_model', cleanModel);
                            localStorage.setItem('butler.reasoning_effort', reasoningEffort);
                            setKeySaved(true);
                            setTimeout(() => setKeySaved(false), 2500);
                        }}
                        style={{
                            flex: 1,
                            padding: '10px 12px',
                            borderRadius: '8px',
                            background: '#4f46e5',
                            color: '#ffffff',
                            border: 'none',
                            fontWeight: 600,
                            cursor: 'pointer',
                            fontSize: '0.85rem'
                        }}
                    >
                        {keySaved ? '✅ Opgeslagen!' : '💾 Opslaan'}
                    </button>
                    <button
                        onClick={async () => {
                            const trimmed = apiKeyInput.trim();
                            const resolvedProvider: 'gemini' | 'openrouter' = trimmed.startsWith('sk-or-')
                                ? 'openrouter'
                                : trimmed.startsWith('AIzaSy')
                                    ? 'gemini'
                                    : aiProvider;
                            const isGemini = resolvedProvider === 'gemini';
                            const keyToTest = trimmed ||
                                (isGemini
                                    ? localStorage.getItem('butler.gemini_api_key') || (import.meta as any).env?.VITE_GEMINI_API_KEY
                                    : localStorage.getItem('butler.openrouter_api_key') || (import.meta as any).env?.VITE_OPENROUTER_API_KEY);

                            if (!keyToTest) {
                                setTestResult({ success: false, message: 'Vul eerst een API-sleutel in.' });
                                return;
                            }
                            setTestingKey(true);
                            setTestResult(null);

                            const cleanModel = sanitizeModelId(llmModel, resolvedProvider);
                            setLlmModel(cleanModel);
                            const activePresets = isGemini ? GEMINI_MODELS : OPENROUTER_MODELS;
                            setIsCustomModel(!activePresets.some(m => m.id === cleanModel));

                            try {
                                const start = Date.now();
                                const url = isGemini ? GOOGLE_GEMINI_API_URL : OPENROUTER_API_URL;
                                const headers: Record<string, string> = isGemini
                                    ? {
                                        'Content-Type': 'application/json',
                                        'Authorization': `Bearer ${keyToTest}`,
                                        'x-goog-api-key': keyToTest
                                    }
                                    : {
                                        'Content-Type': 'application/json',
                                        'Authorization': `Bearer ${keyToTest}`,
                                        'HTTP-Referer': 'https://aiha.app',
                                        'X-Title': 'Butler AI App'
                                    };
                                const payload: Record<string, any> = {
                                    model: cleanModel,
                                    messages: [{ role: 'user', content: 'Antwoord met precies één woord: OK' }],
                                    max_tokens: 64
                                };
                                if (supportsReasoningEffort(cleanModel)) {
                                    payload.reasoning_effort = 'low';
                                }

                                const res = await fetchWithTimeout(url, {
                                    method: 'POST',
                                    headers,
                                    body: JSON.stringify(payload)
                                }, 15000);
                                const elapsed = Date.now() - start;

                                if (res.ok) {
                                    setTestResult({
                                        success: true,
                                        message: `✅ Verbinding geslaagd! ${cleanModel} via ${isGemini ? 'Google AI Studio' : 'OpenRouter'} reageerde in ${elapsed}ms.`
                                    });
                                } else {
                                    const err = await res.text();
                                    setTestResult({
                                        success: false,
                                        message: `❌ Fout (${res.status}): ${err.substring(0, 180)}`
                                    });
                                }
                            } catch (e: any) {
                                setTestResult({ success: false, message: `❌ Netwerkfout: ${e.message}` });
                            } finally {
                                setTestingKey(false);
                            }
                        }}
                        disabled={testingKey}
                        style={{
                            padding: '10px 14px',
                            borderRadius: '8px',
                            background: 'var(--bg-card, #1a1a24)',
                            border: '1px solid var(--border, #3a3a4a)',
                            color: 'var(--text-primary, #ffffff)',
                            fontWeight: 500,
                            cursor: testingKey ? 'wait' : 'pointer',
                            fontSize: '0.85rem'
                        }}
                    >
                        {testingKey ? '⏳ Testen...' : '🧪 Test Verbinding'}
                    </button>
                </div>

                {testResult && (
                    <div style={{
                        marginTop: '10px',
                        padding: '8px 10px',
                        borderRadius: '6px',
                        fontSize: '0.8rem',
                        background: testResult.success ? '#dcfce7' : '#fee2e2',
                        color: testResult.success ? '#15803d' : '#b91c1c'
                    }}>
                        {testResult.message}
                    </div>
                )}
            </div>

            {/* Budget & Spend-Cap Guardrails Section */}
            <div style={{
                marginBottom: '24px',
                padding: '16px',
                background: 'rgba(245, 158, 11, 0.07)',
                borderRadius: '12px',
                border: '1px solid rgba(245, 158, 11, 0.26)'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px', gap: '8px' }}>
                    <h3 style={{ margin: 0 }}>💰 Budget & Guardrails</h3>
                    <button
                        type="button"
                        onClick={() => askButlerAboutSection('Leg me uit hoe de dag- en maandlimieten (guardrails) en BYOK werken, hoeveel ik deze maand heb verbruikt, en welk budget realistisch is voor mij.')}
                        style={{ background: 'rgba(245,158,11,0.18)', border: '1px solid rgba(251,191,36,0.4)', color: '#fde68a', borderRadius: '999px', padding: '2px 8px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer' }}
                    >
                        ? Uitleg
                    </button>
                </div>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '10px', lineHeight: 1.4 }}>
                    Stel een harde dag- en maandlimiet in zodat je AI-verbruik nooit onverwacht oploopt. Serververbruik: <strong>€{dailySpentUsd.toFixed(3)}</strong> vandaag · <strong>€{monthlySpentUsd.toFixed(3)}</strong> deze maand.
                </p>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                    <div>
                        <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 600, marginBottom: '4px' }}>Daglimiet (€)</label>
                        <input
                            type="number"
                            min={0}
                            max={100}
                            step={0.5}
                            value={dailyBudgetInput}
                            onChange={e => setDailyBudgetInput(Number(e.target.value))}
                            style={{ width: '100%', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--border, #3a3a4a)', background: 'var(--bg-elevated, #252532)', color: 'var(--text-primary, #fff)', fontSize: '0.84rem' }}
                        />
                    </div>
                    <div>
                        <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 600, marginBottom: '4px' }}>Maandlimiet (€)</label>
                        <input
                            type="number"
                            min={0}
                            max={500}
                            step={1}
                            value={monthlyBudgetInput}
                            onChange={e => setMonthlyBudgetInput(Number(e.target.value))}
                            style={{ width: '100%', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--border, #3a3a4a)', background: 'var(--bg-elevated, #252532)', color: 'var(--text-primary, #fff)', fontSize: '0.84rem' }}
                        />
                    </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', marginBottom: '10px' }}>
                    <span style={{ fontSize: '0.8rem' }}>🔑 BYOK (eigen API-sleutels gebruiken)</span>
                    <label className="toggle-switch">
                        <input type="checkbox" checked={byokModeInput} onChange={e => setByokModeInput(e.target.checked)} />
                        <span className="toggle-slider" />
                    </label>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', marginBottom: '10px' }}>
                    <span style={{ fontSize: '0.8rem' }}>💡 Slimme gewoonte-suggesties (opt-in)</span>
                    <label className="toggle-switch">
                        <input
                            type="checkbox"
                            checked={habitTipsOptIn}
                            onChange={async (e) => {
                                const next = e.target.checked;
                                setHabitTipsOptIn(next);
                                await applyConfirmedSettingsChanges([{ setting_id: 'proactive_suggestions_opt_in', value: next }], {
                                    source: 'manual',
                                    summary: `Gewoonte-suggesties ${next ? 'aan' : 'uit'}`,
                                    connectionId: activeConnection?.id
                                });
                            }}
                        />
                        <span className="toggle-slider" />
                    </label>
                </div>
                <button
                    type="button"
                    disabled={savingBudget}
                    onClick={handleSaveBudgetGuardrails}
                    style={{ width: '100%', padding: '9px 12px', borderRadius: '9px', border: 'none', background: 'linear-gradient(135deg, #f59e0b, #d97706)', color: '#0f172a', fontWeight: 700, fontSize: '0.82rem', cursor: 'pointer' }}
                >
                    {savingBudget ? '⏳ Opslaan...' : '💾 Budget & Guardrails Opslaan'}
                </button>
                {budgetNotice && <div style={{ marginTop: '6px', fontSize: '0.76rem', color: budgetNotice.startsWith('✅') ? '#6ee7b7' : '#f87171' }}>{budgetNotice}</div>}
            </div>

            {/* Connected Accounts Section (Google Workspace & Spotify) */}
            <div id="settings-section-accounts" style={{
                marginBottom: '24px',
                padding: '16px',
                background: 'rgba(16, 185, 129, 0.07)',
                borderRadius: '12px',
                border: (focusSection === 'google_oauth' || focusSection === 'spotify_oauth') ? '2px solid #10b981' : '1px solid rgba(16, 185, 129, 0.25)'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px', gap: '8px' }}>
                    <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
                        🔗 Gekoppelde Accounts
                    </h3>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <button
                            type="button"
                            onClick={() => askButlerAboutSection('Leg me uit wat ik allemaal met Butler kan doen als ik Google Workspace en Spotify koppel, en of mijn tokens veilig blijven.')}
                            style={{ background: 'rgba(16,185,129,0.18)', border: '1px solid rgba(52,211,153,0.4)', color: '#6ee7b7', borderRadius: '999px', padding: '2px 8px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer' }}
                        >
                            ? Uitleg
                        </button>
                        <button
                            type="button"
                            onClick={() => refreshConnectedAccounts(true)}
                            style={{
                                background: 'none',
                                border: 'none',
                                color: '#6ee7b7',
                                fontSize: '0.75rem',
                                cursor: 'pointer',
                                textDecoration: 'underline'
                            }}
                        >
                            ↻ Vernieuw status
                        </button>
                    </div>
                </div>
                <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginBottom: '12px', lineHeight: '1.4' }}>
                    Koppel Google voor Agenda, Docs, Sheets, Tasks, Gmail en YouTube — en Spotify voor directe muziekbediening. Eenmalig koppelen is voldoende; tokens worden server-side versleuteld bewaard en automatisch vernieuwd.
                </p>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {/* Google Workspace Row */}
                    <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        padding: '10px 12px',
                        borderRadius: '10px',
                        background: 'rgba(255,255,255,0.04)',
                        border: '1px solid rgba(255,255,255,0.09)'
                    }}>
                        <div>
                            <div style={{ fontWeight: 700, fontSize: '0.88rem', color: 'var(--text-primary, #ffffff)' }}>
                                📆 Google Workspace
                            </div>
                            <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary, #9ca3af)' }}>
                                Agenda, Docs, Sheets, Tasks, Gmail & YouTube
                            </div>
                            <span style={{
                                display: 'inline-block',
                                marginTop: '4px',
                                fontSize: '0.7rem',
                                fontWeight: 700,
                                padding: '2px 7px',
                                borderRadius: '999px',
                                background: connectedAccounts.google.connected
                                    ? (connectedAccounts.google.needsReconnect ? 'rgba(245, 158, 11, 0.2)' : 'rgba(16, 185, 129, 0.2)')
                                    : 'rgba(148, 163, 184, 0.16)',
                                color: connectedAccounts.google.connected
                                    ? (connectedAccounts.google.needsReconnect ? '#fbbf24' : '#34d399')
                                    : '#cbd5e1'
                            }}>
                                {connectedAccounts.google.connected
                                    ? (connectedAccounts.google.needsReconnect
                                        ? '🟡 Opnieuw koppelen vereist'
                                        : (connectedAccounts.google.hasRefreshToken ? '🟢 Permanent verbonden (auto-refresh)' : '🟢 Verbonden'))
                                    : '⚪ Niet gekoppeld'}
                            </span>
                        </div>
                        <button
                            type="button"
                            disabled={linkingProvider !== null}
                            onClick={() => startProviderOAuthLink('google')}
                            style={{
                                padding: '8px 12px',
                                borderRadius: '8px',
                                border: 'none',
                                background: '#4f46e5',
                                color: '#ffffff',
                                fontWeight: 700,
                                fontSize: '0.78rem',
                                cursor: linkingProvider ? 'wait' : 'pointer',
                                whiteSpace: 'nowrap'
                            }}
                        >
                            {linkingProvider === 'google'
                                ? '⏳ ...'
                                : (connectedAccounts.google.connected && !connectedAccounts.google.needsReconnect ? '↻ Herkoppel Google' : '🔗 Koppel Google')}
                        </button>
                    </div>

                    {/* Spotify Row */}
                    <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        padding: '10px 12px',
                        borderRadius: '10px',
                        background: 'rgba(255,255,255,0.04)',
                        border: '1px solid rgba(255,255,255,0.09)'
                    }}>
                        <div>
                            <div style={{ fontWeight: 700, fontSize: '0.88rem', color: 'var(--text-primary, #ffffff)' }}>
                                🎵 Spotify
                            </div>
                            <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary, #9ca3af)' }}>
                                Afspelen, pauzeren, nummers kiezen & volume
                            </div>
                            <span style={{
                                display: 'inline-block',
                                marginTop: '4px',
                                fontSize: '0.7rem',
                                fontWeight: 700,
                                padding: '2px 7px',
                                borderRadius: '999px',
                                background: connectedAccounts.spotify.connected
                                    ? (connectedAccounts.spotify.needsReconnect ? 'rgba(245, 158, 11, 0.2)' : 'rgba(16, 185, 129, 0.2)')
                                    : 'rgba(148, 163, 184, 0.16)',
                                color: connectedAccounts.spotify.connected
                                    ? (connectedAccounts.spotify.needsReconnect ? '#fbbf24' : '#34d399')
                                    : '#cbd5e1'
                            }}>
                                {connectedAccounts.spotify.connected
                                    ? (connectedAccounts.spotify.needsReconnect
                                        ? '🟡 Opnieuw koppelen vereist'
                                        : (connectedAccounts.spotify.hasRefreshToken ? '🟢 Permanent verbonden (auto-refresh)' : '🟢 Verbonden'))
                                    : '⚪ Niet gekoppeld (app-fallback actief)'}
                            </span>
                        </div>
                        <button
                            type="button"
                            disabled={linkingProvider !== null}
                            onClick={() => startProviderOAuthLink('spotify')}
                            style={{
                                padding: '8px 12px',
                                borderRadius: '8px',
                                border: 'none',
                                background: '#16a34a',
                                color: '#ffffff',
                                fontWeight: 700,
                                fontSize: '0.78rem',
                                cursor: linkingProvider ? 'wait' : 'pointer',
                                whiteSpace: 'nowrap'
                            }}
                        >
                            {linkingProvider === 'spotify'
                                ? '⏳ ...'
                                : (connectedAccounts.spotify.connected && !connectedAccounts.spotify.needsReconnect ? '↻ Herkoppel Spotify' : '🎵 Koppel Spotify')}
                        </button>
                    </div>
                </div>

                {accountNotice && (
                    <p style={{ margin: '10px 0 0 0', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                        {accountNotice}
                    </p>
                )}
            </div>

            {/* Home Assistant Integrations & Sync Diagnostics */}
            {activeConnection && (() => {
                const entityCount = Object.keys(entityStates || {}).length;
                const devById = new Map<string, any>();
                (haDevices || []).forEach((d: any) => { if (d?.id) devById.set(d.id, d); });

                const integrationMap = new Map<string, { name: string; entities: number; deviceIds: Set<string> }>();
                (haEntitiesRegistry || []).forEach((e: any) => {
                    if (!e?.entity_id || e.disabled_by || e.hidden_by) return;
                    const dev = e.device_id ? devById.get(e.device_id) : null;
                    const identPlat = Array.isArray(dev?.identifiers) && Array.isArray(dev.identifiers[0])
                        ? dev.identifiers[0][0]
                        : '';
                    const plat = (e.platform || dev?.platform || identPlat || '').toLowerCase().trim();
                    if (!plat) return;
                    if (!integrationMap.has(plat)) {
                        integrationMap.set(plat, { name: plat, entities: 0, deviceIds: new Set() });
                    }
                    const entry = integrationMap.get(plat)!;
                    entry.entities += 1;
                    if (e.device_id) entry.deviceIds.add(e.device_id);
                });

                const integrations = Array.from(integrationMap.values()).sort((a, b) => b.entities - a.entities);
                const syncBadge =
                    haSyncSource === 'websocket' ? { text: '🟢 Live (WS)', bg: '#dcfce7', color: '#15803d' } :
                    haSyncSource === 'rest' ? { text: '🔵 Live (REST)', bg: '#dbeafe', color: '#1d4ed8' } :
                    haSyncSource === 'cache' ? { text: '🟠 Offline (cache)', bg: '#fef3c7', color: '#92400e' } :
                    haLastError ? { text: '🔴 Verbinding mislukt', bg: '#fee2e2', color: '#b91c1c' } :
                    { text: '⚪ Wachten...', bg: '#e5e7eb', color: '#374151' };

                const handleSaveFallbackUrl = async () => {
                    setSavingFallbackUrl(true);
                    setFallbackUrlNotice(null);
                    try {
                        saveFallbackApiUrl(fallbackUrlInput);
                        const res = await refreshHAFromServer();
                        if (res.error) {
                            setFallbackUrlNotice(`Opgeslagen, maar HA reageert nog niet: ${res.error}`);
                        } else {
                            setFallbackUrlNotice(`✅ Opgeslagen & live verbonden (${res.source === 'websocket' ? 'WS' : 'REST'})!`);
                        }
                    } catch (e: any) {
                        setFallbackUrlNotice(`❌ ${e?.message || 'Opslaan mislukt'}`);
                    } finally {
                        setSavingFallbackUrl(false);
                    }
                };

                return (
                    <div style={{
                        marginBottom: '24px',
                        padding: '16px',
                        background: 'rgba(59, 130, 246, 0.07)',
                        borderRadius: '12px',
                        border: '1px solid rgba(59, 130, 246, 0.25)'
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px', gap: '8px' }}>
                            <h3 style={{ margin: 0 }}>🔌 Home Assistant Verbinding</h3>
                            <span style={{
                                fontSize: '0.72rem',
                                fontWeight: 600,
                                padding: '2px 8px',
                                borderRadius: '999px',
                                background: syncBadge.bg,
                                color: syncBadge.color,
                                whiteSpace: 'nowrap'
                            }}>
                                {syncBadge.text}
                            </span>
                        </div>
                        <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginBottom: '8px', lineHeight: 1.4 }}>
                            <strong>{entityCount}</strong> entiteiten • <strong>{haDevices?.length || 0}</strong> apparaten • <strong>{integrations.length}</strong> integraties
                            {resolvedApiUrl && (
                                <>
                                    <br />
                                    <span style={{ fontSize: '0.74rem', opacity: 0.85 }}>Actieve URL: <code>{resolvedApiUrl}</code></span>
                                </>
                            )}
                        </p>
                        {(haSyncSource === 'cache' || haSyncSource === 'none') && haLastError && (
                            <div style={{
                                marginBottom: '10px',
                                padding: '8px 10px',
                                borderRadius: '8px',
                                background: haSyncSource === 'cache' ? 'rgba(245, 158, 11, 0.14)' : 'rgba(239, 68, 68, 0.14)',
                                border: haSyncSource === 'cache' ? '1px solid rgba(245, 158, 11, 0.35)' : '1px solid rgba(239, 68, 68, 0.35)',
                                fontSize: '0.75rem',
                                color: haSyncSource === 'cache' ? '#fde68a' : '#fecaca'
                            }}>
                                ⚠️ {haLastError}
                            </div>
                        )}

                        {/* Dual-URL Auto-Failover (Local Wi-Fi <-> Tailscale/External) */}
                        <div style={{
                            marginBottom: '12px',
                            padding: '10px',
                            borderRadius: '10px',
                            background: 'rgba(255, 255, 255, 0.04)',
                            border: '1px solid rgba(255, 255, 255, 0.08)'
                        }}>
                            <div style={{ fontSize: '0.76rem', fontWeight: 600, marginBottom: '4px' }}>
                                🔄 2e URL voor Wi-Fi ↔ Tailscale auto-switch (optioneel)
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '8px', lineHeight: 1.35 }}>
                                Hoofd-URL: <code>{primaryApiUrl || '—'}</code>. Vul hier je tweede adres in (bv. lokale Wi-Fi <code>http://192.168.x.x:8123</code> of externe Tailscale <code>https://...ts.net</code>), dan schakelt Butler automatisch om net zoals de Home Assistant app.
                            </div>
                            <div style={{ display: 'flex', gap: '6px' }}>
                                <input
                                    type="url"
                                    value={fallbackUrlInput}
                                    onChange={(e) => setFallbackUrlInput(e.target.value)}
                                    placeholder={/^http:\/\//i.test(primaryApiUrl) ? 'https://jouw-ha.tailxxxx.ts.net' : 'http://192.168.1.x:8123'}
                                    style={{
                                        flex: 1,
                                        minWidth: 0,
                                        padding: '7px 10px',
                                        borderRadius: '8px',
                                        border: '1px solid var(--border, rgba(255,255,255,0.14))',
                                        background: 'rgba(0,0,0,0.2)',
                                        color: 'var(--text-primary, #fff)',
                                        fontSize: '0.78rem'
                                    }}
                                />
                                <button
                                    type="button"
                                    disabled={savingFallbackUrl}
                                    onClick={handleSaveFallbackUrl}
                                    style={{
                                        padding: '7px 12px',
                                        borderRadius: '8px',
                                        border: 'none',
                                        background: '#4f46e5',
                                        color: '#ffffff',
                                        fontSize: '0.76rem',
                                        fontWeight: 600,
                                        cursor: savingFallbackUrl ? 'wait' : 'pointer',
                                        whiteSpace: 'nowrap'
                                    }}
                                >
                                    {savingFallbackUrl ? 'Testen...' : 'Opslaan'}
                                </button>
                            </div>
                            {fallbackUrlNotice && (
                                <div style={{ fontSize: '0.72rem', marginTop: '6px', color: fallbackUrlNotice.startsWith('✅') ? '#6ee7b7' : '#fde68a' }}>
                                    {fallbackUrlNotice}
                                </div>
                            )}
                        </div>
                        {integrations.length > 0 ? (
                            <div style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                gap: '6px',
                                maxHeight: '140px',
                                overflowY: 'auto',
                                padding: '4px 0'
                            }}>
                                {integrations.map((intg) => (
                                    <span
                                        key={intg.name}
                                        style={{
                                            fontSize: '0.74rem',
                                            padding: '4px 9px',
                                            borderRadius: '999px',
                                            background: intg.name.includes('localthings')
                                                ? 'rgba(16, 185, 129, 0.22)'
                                                : 'rgba(255, 255, 255, 0.06)',
                                            border: intg.name.includes('localthings')
                                                ? '1px solid rgba(16, 185, 129, 0.5)'
                                                : '1px solid var(--border, rgba(255,255,255,0.12))',
                                            color: intg.name.includes('localthings') ? '#6ee7b7' : 'var(--text-primary, #ffffff)',
                                            fontWeight: intg.name.includes('localthings') ? 600 : 500
                                        }}
                                    >
                                        {intg.name} ({intg.deviceIds.size > 0 ? `${intg.deviceIds.size} app · ` : ''}{intg.entities})
                                    </span>
                                ))}
                            </div>
                        ) : (
                            <p style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', margin: 0 }}>
                                Integratie-metadata wordt opgehaald vanuit Home Assistant...
                            </p>
                        )}
                    </div>
                );
            })()}

            {/* Proactive Backend Workers (On-Demand Control) */}
            <div style={{
                marginBottom: '24px',
                padding: '16px',
                background: 'rgba(16, 185, 129, 0.06)',
                borderRadius: '12px',
                border: '1px solid rgba(16, 185, 129, 0.22)'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px', gap: '8px' }}>
                    <h3 style={{ margin: 0 }}>🤖 Proactieve Butler Workers</h3>
                    <button
                        type="button"
                        onClick={() => askButlerAboutSection('Leg me in eenvoudige taal uit wat de proactieve Butler Workers (ochtendbriefing, energie-scheduler, anomalie-detectie, gewoontes leren) doen, wat ze ongeveer kosten, en welke bij mij aan staan.')}
                        style={{ background: 'rgba(16,185,129,0.18)', border: '1px solid rgba(52,211,153,0.4)', color: '#6ee7b7', borderRadius: '999px', padding: '2px 8px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer' }}
                    >
                        ? Uitleg
                    </button>
                </div>
                <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '12px', lineHeight: '1.4' }}>
                    Alle proactieve achtergrondwerkers blijven automatisch draaien via de backend, en je kan elke worker hier (of via spraak/chat) direct handmatig starten.
                </p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {PROACTIVE_WORKERS.map((worker) => {
                        const isRunning = runningWorker === worker.id;
                        const st = workerStatus[worker.id];
                        return (
                            <div
                                key={worker.id}
                                style={{
                                    padding: '10px 12px',
                                    borderRadius: '8px',
                                    background: 'var(--bg-card, #1a1a24)',
                                    border: '1px solid var(--border, #3a3a4a)',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: '6px'
                                }}
                            >
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                                    <div style={{ flex: 1 }}>
                                        <div style={{ fontSize: '0.88rem', fontWeight: 600 }}>
                                            {worker.icon} {worker.name}
                                        </div>
                                        <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '2px' }}>
                                            {worker.description}
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        disabled={!!runningWorker || !activeConnection?.id}
                                        onClick={async () => {
                                            if (!activeConnection?.id) return;
                                            setRunningWorker(worker.id);
                                            try {
                                                const res = await triggerProactiveWorker(worker.id, activeConnection.id);
                                                const summary = typeof res.data?.message === 'string'
                                                    ? res.data.message
                                                    : typeof res.data?.summary === 'string'
                                                        ? res.data.summary
                                                        : 'Voltooid';
                                                setWorkerStatus(prev => ({
                                                    ...prev,
                                                    [worker.id]: {
                                                        ok: res.success,
                                                        msg: res.success
                                                            ? `✅ ${summary} (${res.durationMs}ms)`
                                                            : `❌ ${res.error || 'Worker fout'}`
                                                    }
                                                }));
                                            } catch (err: any) {
                                                setWorkerStatus(prev => ({
                                                    ...prev,
                                                    [worker.id]: { ok: false, msg: `❌ ${err.message}` }
                                                }));
                                            } finally {
                                                setRunningWorker(null);
                                            }
                                        }}
                                        style={{
                                            padding: '6px 12px',
                                            borderRadius: '6px',
                                            background: isRunning ? '#4b5563' : '#059669',
                                            color: '#ffffff',
                                            border: 'none',
                                            fontSize: '0.78rem',
                                            fontWeight: 600,
                                            cursor: (!!runningWorker || !activeConnection?.id) ? 'not-allowed' : 'pointer',
                                            opacity: (!activeConnection?.id || (runningWorker && !isRunning)) ? 0.55 : 1,
                                            whiteSpace: 'nowrap'
                                        }}
                                    >
                                        {isRunning ? '⏳ Bezig...' : '▶ Start'}
                                    </button>
                                </div>
                                {st && (
                                    <div style={{
                                        fontSize: '0.75rem',
                                        padding: '4px 8px',
                                        borderRadius: '4px',
                                        background: st.ok ? 'rgba(22, 163, 74, 0.15)' : 'rgba(220, 38, 38, 0.15)',
                                        color: st.ok ? '#4ade80' : '#f87171'
                                    }}>
                                        {st.msg}
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            </div>

            {/* Platform-Specific Native Superpowers Hub (Android / Windows Desktop / iPhone & iPadOS) */}
            {platformCaps.kind === 'windows' && (
                <div style={{
                    marginBottom: '24px',
                    padding: '16px',
                    background: 'rgba(99, 102, 241, 0.08)',
                    borderRadius: '12px',
                    border: '1px solid rgba(129, 140, 248, 0.3)'
                }}>
                    <h3 style={{ margin: '0 0 8px 0' }}>💻 Windows Desktop Superkrachten</h3>
                    <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '0 0 10px 0', lineHeight: 1.45 }}>
                        Butler draait native via <strong>Tauri 2</strong> met directe CORS-vrije Home Assistant-verbinding, systeemvak-icoon en native Windows-bediening:
                    </p>
                    <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.65 }}>
                        <li><strong>Globale sneltoets:</strong> druk overal in Windows op <code>Ctrl + Shift + Space</code> om Butler direct naar voren te halen en te spreken.</li>
                        <li><strong>Lokale bediening:</strong> mediatoetsen (pauze/play/volgende/vorige), Windows-volume, laptop-batterijstatus, klembord en apps openen.</li>
                        <li><strong>Native PDF &amp; OAuth:</strong> sleep/kies PDF&apos;s tot 50 MB en koppel Google/Spotify via <code>butler://</code>.</li>
                    </ul>
                </div>
            )}

            {platformCaps.kind === 'ios' && (
                <div style={{
                    marginBottom: '24px',
                    padding: '16px',
                    background: 'rgba(56, 189, 248, 0.08)',
                    borderRadius: '12px',
                    border: '1px solid rgba(56, 189, 248, 0.3)'
                }}>
                    <h3 style={{ margin: '0 0 8px 0' }}>🍎 iPhone &amp; iPadOS Superkrachten</h3>
                    <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '0 0 10px 0', lineHeight: 1.45 }}>
                        Butler draait native op iPhone &amp; iPad (incl. iPad Pro Split View &amp; lokaal Home Assistant-netwerk):
                    </p>
                    <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.65 }}>
                        <li><strong>Siri / Actieknop Shortcut:</strong> maak in de Apple Opdrachten-app een snelkoppeling die URL <code>butler://voice</code> opent om Butler hands-free via Siri of de Actieknop te starten.</li>
                        <li><strong>Directe apps &amp; hardware:</strong> Waze, Google Maps, Apple Maps, WhatsApp, Contacten, GPS, zaklamp, schermhelderheid, klembord, batterij en native 50 MB PDF-analyse.</li>
                    </ul>
                </div>
            )}

            {platformCaps.kind === 'android' && (
            <div id="settings-section-presence" style={{
                marginBottom: '24px',
                padding: '16px',
                background: 'rgba(16, 185, 129, 0.08)',
                borderRadius: '12px',
                border: '1px solid rgba(16, 185, 129, 0.34)'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px', gap: '8px' }}>
                    <h3 style={{ margin: 0 }}>📍 SOTA Aanwezigheidsdetectie</h3>
                    <span style={{
                        fontSize: '0.72rem',
                        fontWeight: 700,
                        padding: '3px 9px',
                        borderRadius: '999px',
                        background: presenceStatus?.enabled
                            ? (presenceStatus.state === 'home' ? 'rgba(16,185,129,0.22)' : 'rgba(245,158,11,0.22)')
                            : 'rgba(148,163,184,0.18)',
                        color: presenceStatus?.enabled
                            ? (presenceStatus.state === 'home' ? '#34d399' : '#fbbf24')
                            : '#94a3b8'
                    }}>
                        {presenceStatus?.enabled
                            ? (presenceStatus.state === 'home' ? '🏠 Thuis' : presenceStatus.state === 'not_home' ? '🚗 Afwezig' : '⏳ Synchroniseren')
                            : 'Uitgeschakeld'}
                    </span>
                </div>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: 0, marginBottom: '12px', lineHeight: 1.5 }}>
                    Combineert Android <strong>Hardware Geofencing</strong> (Google Play Services, vrijwel 0% batterij) met <strong>directe Thuis-Wi-Fi herkenning (&lt;2 sec bij thuiskomst)</strong> en dual-URL failover (Wi-Fi + Tailscale). Werkt 100% zelfstandig via <code>{presenceStatus?.entityId || 'device_tracker.butler_phone'}</code> — zelfs als de HA Companion App niet bijwerkt!
                </p>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '12px', fontSize: '0.74rem' }}>
                    <span style={{ padding: '4px 8px', borderRadius: '8px', background: presenceStatus?.backgroundLocationGranted ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)', color: presenceStatus?.backgroundLocationGranted ? '#34d399' : '#fbbf24' }}>
                        {presenceStatus?.backgroundLocationGranted ? '✅ Locatie: Altijd' : presenceStatus?.fineLocationGranted ? '⚠️ Locatie: Alleen bij gebruik' : '❌ Locatie vereist'}
                    </span>
                    <span style={{ padding: '4px 8px', borderRadius: '8px', background: presenceStatus?.batteryUnrestricted ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)', color: presenceStatus?.batteryUnrestricted ? '#34d399' : '#fbbf24' }}>
                        {presenceStatus?.batteryUnrestricted ? '✅ Batterij: Onbeperkt' : '⚠️ Batterij-besparing actief'}
                    </span>
                    <span style={{ padding: '4px 8px', borderRadius: '8px', background: presenceStatus?.homeWifiSsid ? 'rgba(56,189,248,0.16)' : 'rgba(148,163,184,0.16)', color: presenceStatus?.homeWifiSsid ? '#7dd3fc' : '#cbd5e1' }}>
                        📶 Thuis-Wi-Fi: {presenceStatus?.homeWifiSsid || 'Nog niet ingesteld'}
                    </span>
                </div>

                {(!presenceStatus?.backgroundLocationGranted || !presenceStatus?.batteryUnrestricted) && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
                        {!presenceStatus?.backgroundLocationGranted && (
                            <button
                                type="button"
                                onClick={async () => {
                                    await requestPresenceLocationPermissions();
                                    setTimeout(refreshPresenceStatus, 800);
                                }}
                                style={{ padding: '7px 10px', borderRadius: '8px', border: '1px solid rgba(251,191,36,0.45)', background: 'rgba(245,158,11,0.15)', color: '#fde68a', fontSize: '0.76rem', fontWeight: 600, cursor: 'pointer' }}
                            >
                                📍 Zet Locatie op &quot;Altijd toestaan&quot;
                            </button>
                        )}
                        {!presenceStatus?.batteryUnrestricted && (
                            <button
                                type="button"
                                onClick={async () => {
                                    await requestPresenceBatteryExemption();
                                    setTimeout(refreshPresenceStatus, 800);
                                }}
                                style={{ padding: '7px 10px', borderRadius: '8px', border: '1px solid rgba(251,191,36,0.45)', background: 'rgba(245,158,11,0.15)', color: '#fde68a', fontSize: '0.76rem', fontWeight: 600, cursor: 'pointer' }}
                            >
                                🔋 Batterij op &quot;Onbeperkt&quot;
                            </button>
                        )}
                    </div>
                )}

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', marginBottom: '10px', fontSize: '0.78rem' }}>
                    <label htmlFor="presence-radius-range" style={{ color: 'var(--text-secondary)' }}>
                        Geofence-straal rond <code>zone.home</code>: <strong>{presenceRadiusInput}m</strong>
                    </label>
                    <input
                        id="presence-radius-range"
                        type="range"
                        min={80}
                        max={300}
                        step={10}
                        value={presenceRadiusInput}
                        onChange={(e) => setPresenceRadiusInput(Number(e.target.value))}
                        style={{ width: '140px' }}
                    />
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                    <button
                        type="button"
                        disabled={presenceBusy}
                        onClick={async () => {
                            setPresenceBusy(true);
                            setPresenceNotice(null);
                            try {
                                if (presenceStatus?.enabled) {
                                    const st = await stopNativePresence();
                                    if (st) setPresenceStatus(st);
                                    setPresenceNotice('⏹️ SOTA Aanwezigheidsdetectie uitgeschakeld.');
                                } else {
                                    const zoneHome: any = entityStates?.['zone.home'];
                                    const homeLat = typeof zoneHome?.attributes?.latitude === 'number' ? zoneHome.attributes.latitude : presenceStatus?.homeLat ?? undefined;
                                    const homeLon = typeof zoneHome?.attributes?.longitude === 'number' ? zoneHome.attributes.longitude : presenceStatus?.homeLon ?? undefined;
                                    const haToken = activeConnection?.api_token || (activeConnection as any)?.token || '';
                                    if (!activeConnection?.api_url || !haToken) {
                                        setPresenceNotice('❌ Koppel eerst je Home Assistant-verbinding.');
                                    } else if (homeLat === undefined || homeLon === undefined) {
                                        setPresenceNotice('❌ Geen zone.home coördinaten gevonden in Home Assistant.');
                                    } else {
                                        const st = await configureAndStartPresence({
                                            enabled: true,
                                            homeLat,
                                            homeLon,
                                            radiusMeters: presenceRadiusInput,
                                            haUrl: primaryApiUrl || activeConnection.api_url,
                                            haFallbackUrl: fallbackApiUrl || undefined,
                                            haToken
                                        });
                                        if (st) setPresenceStatus(st);
                                        if (st?.syncSuccess) {
                                            setPresenceNotice(`✅ Actief! ${st.entityId} direct gesynchroniseerd naar HA (${st.state === 'home' ? 'Thuis' : 'Afwezig'})${st.geofenceWarning ? ` • Let op: ${st.geofenceWarning}` : ''}`);
                                        } else {
                                            setPresenceNotice(`⚠️ Gestart, maar eerste HA-sync gaf: ${st?.syncError || st?.geofenceWarning || 'controleer locatierechten'}`);
                                        }
                                    }
                                }
                            } catch (err: any) {
                                setPresenceNotice(`❌ Fout: ${err?.message || err}`);
                            } finally {
                                setPresenceBusy(false);
                            }
                        }}
                        style={{
                            flex: 1,
                            minWidth: '150px',
                            padding: '9px 12px',
                            borderRadius: '8px',
                            border: 'none',
                            background: presenceStatus?.enabled ? 'rgba(239,68,68,0.2)' : '#10b981',
                            color: presenceStatus?.enabled ? '#fca5a5' : '#052e16',
                            fontWeight: 700,
                            fontSize: '0.82rem',
                            cursor: presenceBusy ? 'wait' : 'pointer'
                        }}
                    >
                        {presenceBusy ? '⏳ Bezig...' : presenceStatus?.enabled ? '⏹️ Uitschakelen' : '⚡ Inschakelen & Sync'}
                    </button>

                    <button
                        type="button"
                        disabled={presenceBusy}
                        onClick={async () => {
                            setPresenceBusy(true);
                            setPresenceNotice(null);
                            try {
                                const st = await learnHomeWifiSsid();
                                if (st) setPresenceStatus(st);
                                setPresenceNotice(`✅ Thuis-Wi-Fi opgeslagen: "${st?.learnedSsid || st?.homeWifiSsid}"`);
                            } catch (err: any) {
                                setPresenceNotice(`⚠️ ${err?.message || 'Kon Wi-Fi SSID niet lezen (controleer of Locatie & Wi-Fi aan staan).'}`);
                            } finally {
                                setPresenceBusy(false);
                            }
                        }}
                        style={{
                            padding: '9px 12px',
                            borderRadius: '8px',
                            border: '1px solid rgba(56,189,248,0.4)',
                            background: 'rgba(56,189,248,0.14)',
                            color: '#7dd3fc',
                            fontWeight: 600,
                            fontSize: '0.78rem',
                            cursor: presenceBusy ? 'wait' : 'pointer'
                        }}
                    >
                        📶 Huidige Wi-Fi = Thuis
                    </button>

                    {presenceStatus?.enabled && (
                        <button
                            type="button"
                            disabled={presenceBusy}
                            onClick={async () => {
                                setPresenceBusy(true);
                                setPresenceNotice(null);
                                try {
                                    const st = await syncNativePresenceNow();
                                    if (st) setPresenceStatus(st);
                                    setPresenceNotice(st?.syncSuccess
                                        ? `✅ Gesynchroniseerd: ${st.entityId} = ${st.state} (${st.lastReason || 'ok'})`
                                        : `❌ Sync mislukt: ${st?.syncError || st?.lastError || 'onbekend'}`);
                                } catch (err: any) {
                                    setPresenceNotice(`❌ ${err?.message || err}`);
                                } finally {
                                    setPresenceBusy(false);
                                }
                            }}
                            style={{
                                padding: '9px 12px',
                                borderRadius: '8px',
                                border: '1px solid rgba(16,185,129,0.45)',
                                background: 'rgba(16,185,129,0.15)',
                                color: '#6ee7b7',
                                fontWeight: 600,
                                fontSize: '0.78rem',
                                cursor: presenceBusy ? 'wait' : 'pointer'
                            }}
                        >
                            🔄 Sync nu
                        </button>
                    )}
                </div>

                {presenceStatus?.lastSyncMs ? (
                    <div style={{ marginTop: '8px', fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
                        Laatste HA-sync: <strong>{new Date(presenceStatus.lastSyncMs).toLocaleString('nl-BE')}</strong>
                        {presenceStatus.lastReason ? ` (${presenceStatus.lastReason})` : ''}
                        {presenceStatus.lastError ? ` • ⚠️ ${presenceStatus.lastError}` : ''}
                    </div>
                ) : null}

                {presenceNotice && (
                    <div style={{ marginTop: '8px', fontSize: '0.76rem', color: '#e2e8f0', padding: '7px 10px', borderRadius: '8px', background: 'rgba(15,23,42,0.55)' }}>
                        {presenceNotice}
                    </div>
                )}
            </div>
            )}

            {platformCaps.kind === 'android' && (
            <div style={{
                marginBottom: '24px',
                padding: '16px',
                background: 'rgba(56, 189, 248, 0.07)',
                borderRadius: '12px',
                border: '1px solid rgba(56, 189, 248, 0.28)'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px', gap: '8px' }}>
                    <h3 style={{ margin: 0 }}>📱 Smartphone Superkrachten</h3>
                    <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                            type="button"
                            onClick={() => askButlerAboutSection('Leg me uit welke lokale smartphone-functies Butler nu ondersteunt (notificaties + direct antwoorden, universele media, Niet Storen, schermhelderheid, klembord, Quick Settings tegel, foto/PDF delen en NFC-tags) en hoe ik ze handig gebruik.')}
                            style={{ background: 'rgba(56,189,248,0.18)', border: '1px solid rgba(56,189,248,0.4)', color: '#7dd3fc', borderRadius: '999px', padding: '2px 8px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer' }}
                        >
                            ? Uitleg
                        </button>
                        <button
                            type="button"
                            onClick={refreshPhoneCapabilities}
                            style={{ background: 'none', border: 'none', color: '#7dd3fc', fontSize: '0.74rem', cursor: 'pointer', textDecoration: 'underline' }}
                        >
                            ↻
                        </button>
                    </div>
                </div>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '12px', lineHeight: 1.4 }}>
                    Alle machtigingen zijn optioneel, 100% lokaal en hebben 0% achtergrond-batterijverbruik.
                </p>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {/* 1. Notification Access */}
                    <div style={{ padding: '10px 12px', borderRadius: '9px', background: 'var(--bg-card, #1a1a24)', border: '1px solid var(--border, #3a3a4a)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                        <div style={{ flex: 1 }}>
                            <div style={{ fontSize: '0.82rem', fontWeight: 700 }}>🔔 Notificatie-Assistent & Now Playing</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>Meldingen samenvatten, direct antwoorden & zien wat er speelt</div>
                        </div>
                        <button
                            type="button"
                            onClick={() => openNotificationAccessSettings()}
                            style={{
                                padding: '5px 10px',
                                borderRadius: '8px',
                                border: 'none',
                                background: phoneContext?.notificationAccessGranted ? 'rgba(16,185,129,0.2)' : '#0284c7',
                                color: phoneContext?.notificationAccessGranted ? '#6ee7b7' : '#fff',
                                fontSize: '0.74rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                                whiteSpace: 'nowrap'
                            }}
                        >
                            {phoneContext?.notificationAccessGranted ? '🟢 Actief' : 'Inschakelen'}
                        </button>
                    </div>

                    {/* 2. Do Not Disturb */}
                    <div style={{ padding: '10px 12px', borderRadius: '9px', background: 'var(--bg-card, #1a1a24)', border: '1px solid var(--border, #3a3a4a)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                        <div style={{ flex: 1 }}>
                            <div style={{ fontSize: '0.82rem', fontWeight: 700 }}>🌙 Echt Niet Storen (DND)</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>Zet je toestel écht stil bij "Ik ga slapen" of vergaderingen</div>
                        </div>
                        <button
                            type="button"
                            onClick={() => openDndAccessSettings()}
                            style={{
                                padding: '5px 10px',
                                borderRadius: '8px',
                                border: 'none',
                                background: phoneContext?.dndAccessGranted ? 'rgba(16,185,129,0.2)' : '#0284c7',
                                color: phoneContext?.dndAccessGranted ? '#6ee7b7' : '#fff',
                                fontSize: '0.74rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                                whiteSpace: 'nowrap'
                            }}
                        >
                            {phoneContext?.dndAccessGranted ? '🟢 Actief' : 'Inschakelen'}
                        </button>
                    </div>

                    {/* 3. Brightness */}
                    <div style={{ padding: '10px 12px', borderRadius: '9px', background: 'var(--bg-card, #1a1a24)', border: '1px solid var(--border, #3a3a4a)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                        <div style={{ flex: 1 }}>
                            <div style={{ fontSize: '0.82rem', fontWeight: 700 }}>☀️ Schermhelderheid</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>"Zet scherm op 20% / automatisch" via spraak of chat</div>
                        </div>
                        <button
                            type="button"
                            onClick={() => openWriteSettingsAccess()}
                            style={{
                                padding: '5px 10px',
                                borderRadius: '8px',
                                border: 'none',
                                background: phoneContext?.writeSettingsGranted ? 'rgba(16,185,129,0.2)' : '#0284c7',
                                color: phoneContext?.writeSettingsGranted ? '#6ee7b7' : '#fff',
                                fontSize: '0.74rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                                whiteSpace: 'nowrap'
                            }}
                        >
                            {phoneContext?.writeSettingsGranted ? '🟢 Actief' : 'Inschakelen'}
                        </button>
                    </div>

                    {/* 4. Default Digital Assistant + Quick Settings Tile tip */}
                    <div style={{ padding: '10px 12px', borderRadius: '9px', background: 'var(--bg-card, #1a1a24)', border: '1px solid var(--border, #3a3a4a)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                        <div style={{ flex: 1 }}>
                            <div style={{ fontSize: '0.82rem', fontWeight: 700 }}>⚡ Standaard-Assistent & Snelle Tegel</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>Power-knop / hoek-swipe én Quick Settings tegel (0% batterij)</div>
                        </div>
                        <button
                            type="button"
                            onClick={() => openDefaultAssistantSettings()}
                            style={{
                                padding: '5px 10px',
                                borderRadius: '8px',
                                border: '1px solid rgba(56,189,248,0.4)',
                                background: 'rgba(56,189,248,0.14)',
                                color: '#7dd3fc',
                                fontSize: '0.74rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                                whiteSpace: 'nowrap'
                            }}
                        >
                            Instellen
                        </button>
                    </div>

                    {/* 5. NFC Sticker Mappings */}
                    <div style={{ padding: '10px 12px', borderRadius: '9px', background: 'var(--bg-card, #1a1a24)', border: '1px solid var(--border, #3a3a4a)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                            <span style={{ fontSize: '0.82rem', fontWeight: 700 }}>🏷️ NFC-Tag Automatiseringen ({nfcMappings.length})</span>
                            <span style={{ fontSize: '0.7rem', color: phoneContext?.nfcEnabled ? '#6ee7b7' : '#94a3b8' }}>
                                {phoneContext ? (phoneContext.nfcEnabled ? '🟢 NFC aan' : phoneContext.nfcSupported ? 'NFC uit' : 'Geen NFC') : 'Android'}
                            </span>
                        </div>
                        <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: nfcMappings.length > 0 ? '8px' : 0 }}>
                            Houd een NFC-sticker tegen je telefoon terwijl Butler open staat om er direct een commando of scene aan te koppelen.
                        </div>
                        {nfcMappings.map(m => (
                            <div key={m.uid} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', padding: '5px 0', borderTop: '1px solid rgba(255,255,255,0.06)', fontSize: '0.75rem' }}>
                                <div>
                                    <strong>{m.label}</strong> <span style={{ opacity: 0.7 }}>→ {m.command}</span>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setNfcMappings(deleteNfcMapping(m.uid))}
                                    style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer', fontSize: '0.82rem' }}
                                >
                                    🗑️
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
            </div>
            )}

            {/* Floating Button Section (Android only) */}
            {platformCaps.floatingOverlay && (
            <div style={{ marginBottom: '24px' }}>
                <h3 style={{ marginBottom: '12px' }}>🔵 Floating Button</h3>
                <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginBottom: '12px' }}>
                    Show a floating mic button on top of all apps
                </p>

                {/* Main Toggle */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '12px' }}>
                    <label className="toggle-switch">
                        <input
                            type="checkbox"
                            checked={floatingEnabled && !snoozeUntil}
                            onChange={handleToggle}
                        />
                        <span className="toggle-slider"></span>
                    </label>
                    <span>{floatingEnabled && !snoozeUntil ? 'Enabled' : snoozeUntil ? 'Snoozed' : 'Disabled'}</span>
                </div>

                {/* Snooze Status */}
                {snoozeUntil && (
                    <div style={{
                        background: 'rgba(255, 193, 7, 0.1)',
                        padding: '12px',
                        borderRadius: '8px',
                        marginBottom: '12px'
                    }}>
                        <p style={{ margin: 0, fontSize: '0.9rem' }}>
                            ⏸️ Snoozed — {formatSnoozeRemaining()}
                        </p>
                        <button
                            onClick={() => {
                                localStorage.removeItem('floatingButton.snoozeUntil');
                                setSnoozeUntil(null);
                                handleToggle();
                            }}
                            style={{ marginTop: '8px', padding: '4px 12px', fontSize: '0.85rem' }}
                        >
                            Resume Now
                        </button>
                    </div>
                )}

                {/* Snooze Options (only show when enabled) */}
                {floatingEnabled && !snoozeUntil && (
                    <div>
                        <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                            Hide temporarily:
                        </p>
                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                            <button onClick={() => handleSnooze(1)} style={{ padding: '6px 12px', fontSize: '0.85rem' }}>1 hour</button>
                            <button onClick={() => handleSnooze(4)} style={{ padding: '6px 12px', fontSize: '0.85rem' }}>4 hours</button>
                            <button onClick={handleSnoozeUntilTomorrow} style={{ padding: '6px 12px', fontSize: '0.85rem' }}>Until tomorrow</button>
                        </div>
                    </div>
                )}

                {/* Permission Warning */}
                {!hasPermission && (
                    <p style={{
                        fontSize: '0.85rem',
                        color: '#ef4444',
                        marginTop: '12px'
                    }}>
                        ⚠️ Overlay permission required. Tap the toggle to grant.
                    </p>
                )}
            </div>
            )}

            {/* Account Section */}
            <div style={{ marginBottom: '24px' }}>
                <h3 style={{ marginBottom: '12px' }}>👤 Account</h3>
                <button
                    onClick={async () => {
                        await signOut();
                        if (onClose) onClose();
                    }}
                    style={{
                        padding: '10px 16px',
                        fontSize: '0.9rem',
                        backgroundColor: '#fee2e2',
                        color: '#dc2626',
                        border: '1px solid #fecaca',
                        borderRadius: '8px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '8px',
                        width: '100%',
                        cursor: 'pointer',
                        fontWeight: 500
                    }}
                >
                    Log Out
                </button>
            </div>

            {/* SOTA Speech-to-Text Section */}
            <div style={{
                marginBottom: '24px',
                padding: '16px',
                background: 'rgba(239, 68, 68, 0.07)',
                borderRadius: '12px',
                border: '1px solid rgba(239, 68, 68, 0.25)'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px', gap: '8px' }}>
                    <h3 style={{ margin: 0 }}>🎙️ Spraakherkenning (SOTA STT)</h3>
                    <button
                        type="button"
                        onClick={() => askButlerAboutSection('Leg me uit wat het verschil is tussen Deepgram Nova-3 en apparaat-spraakherkenning, en wat de achtergrondspraak/TV-filter precies doet.')}
                        style={{ background: 'rgba(239,68,68,0.16)', border: '1px solid rgba(248,113,113,0.38)', color: '#fca5a5', borderRadius: '999px', padding: '2px 8px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer' }}
                    >
                        ? Uitleg
                    </button>
                </div>
                <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginBottom: '12px', lineHeight: 1.4 }}>
                    Onbeperkte spreekduur met slimme pauzedetectie (stopt vlot na een afgeronde zin, wacht automatisch als je midden in een zin nadenkt). Tip: houd de microfoon ingedrukt voor Push-to-Talk.
                </p>

                <div style={{ marginBottom: '12px' }}>
                    <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, marginBottom: '4px', color: 'var(--text-primary, #ffffff)' }}>
                        Spraakherkenning-engine
                    </label>
                    <select
                        value={sttProvider}
                        onChange={(e) => {
                            const val = e.target.value as STTProviderPreference;
                            setSttProvider(val);
                            saveSTTConfig({ provider: val });
                        }}
                        style={{
                            width: '100%',
                            padding: '9px 12px',
                            borderRadius: '8px',
                            border: '1px solid var(--border, #3a3a4a)',
                            background: 'var(--bg-elevated, #252532)',
                            color: 'var(--text-primary, #ffffff)',
                            fontSize: '0.84rem'
                        }}
                    >
                        <option value="deepgram" style={{ background: '#1a1a24', color: '#ffffff' }}>
                            ✨ Deepgram Nova-3 Streaming (Aanbevolen — lange opdrachten & ruisfilter)
                        </option>
                        <option value="native" style={{ background: '#1a1a24', color: '#ffffff' }}>
                            📱 Apparaat (Android/Web Speech — gratis offline fallback)
                        </option>
                    </select>
                </div>

                {sttProvider === 'deepgram' && (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
                        <div>
                            <div style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-primary, #ffffff)' }}>
                                🎯 Achtergrondspraak &amp; TV-filter
                            </div>
                            <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', lineHeight: 1.35 }}>
                                Near-field microfoongate + spreker-lock negeert tv en gesprekken op afstand.
                            </div>
                        </div>
                        <label className="toggle-switch">
                            <input
                                type="checkbox"
                                checked={sttBackgroundFilter}
                                onChange={() => {
                                    const next = !sttBackgroundFilter;
                                    setSttBackgroundFilter(next);
                                    saveSTTConfig({ backgroundFilter: next });
                                }}
                            />
                            <span className="toggle-slider"></span>
                        </label>
                    </div>
                )}
            </div>

            {/* Neural Voice & TTS Section */}
            <div style={{
                marginBottom: '24px',
                padding: '16px',
                background: 'rgba(16, 185, 129, 0.08)',
                borderRadius: '12px',
                border: '1px solid rgba(16, 185, 129, 0.25)'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px', gap: '8px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <h3 style={{ margin: 0 }}>🗣️ Stem & Spraak (Neural TTS)</h3>
                        <button
                            type="button"
                            onClick={() => askButlerAboutSection('Leg me uit welke stemmen en TTS-opties ik kan kiezen, hoe mijn stem nu staat ingesteld, en wat het kost.')}
                            style={{ background: 'rgba(16,185,129,0.18)', border: '1px solid rgba(52,211,153,0.4)', color: '#6ee7b7', borderRadius: '999px', padding: '2px 8px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer' }}
                        >
                            ? Uitleg
                        </button>
                    </div>
                    <label className="toggle-switch">
                        <input
                            type="checkbox"
                            checked={ttsEnabled}
                            onChange={() => {
                                const next = !ttsEnabled;
                                setTtsEnabled(next);
                                saveTTSConfig({ enabled: next });
                            }}
                        />
                        <span className="toggle-slider"></span>
                    </label>
                </div>
                <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginBottom: '12px', lineHeight: 1.4 }}>
                    Butler spreekt antwoorden uit met een natuurlijke AI-stem (zonder sterretjes of opmaaktekens voor te lezen).
                </p>

                {ttsEnabled && (
                    <>
                        <div style={{ marginBottom: '10px' }}>
                            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, marginBottom: '4px', color: 'var(--text-primary, #ffffff)' }}>
                                Stem-engine
                            </label>
                            <select
                                value={ttsProvider}
                                onChange={(e) => {
                                    const val = e.target.value as TTSProviderPreference;
                                    setTtsProvider(val);
                                    saveTTSConfig({ provider: val });
                                }}
                                style={{
                                    width: '100%',
                                    padding: '9px 12px',
                                    borderRadius: '8px',
                                    border: '1px solid var(--border, #3a3a4a)',
                                    background: 'var(--bg-elevated, #252532)',
                                    color: 'var(--text-primary, #ffffff)',
                                    fontSize: '0.84rem'
                                }}
                            >
                                <option value="auto" style={{ background: '#1a1a24', color: '#ffffff' }}>
                                    ✨ Automatisch (Gemini Neural → Deepgram Aura-2 → Android)
                                </option>
                                <option value="gemini" style={{ background: '#1a1a24', color: '#ffffff' }}>
                                    🔵 Google Gemini Neural (Studio Nederlands/Vlaams)
                                </option>
                                <option value="deepgram" style={{ background: '#1a1a24', color: '#ffffff' }}>
                                    🟢 Deepgram Aura-2 (Ultrasnel Nederlands)
                                </option>
                                <option value="native" style={{ background: '#1a1a24', color: '#ffffff' }}>
                                    📱 Apparaatstem (Offline, beste Android stem)
                                </option>
                            </select>
                        </div>

                        {(ttsProvider === 'auto' || ttsProvider === 'gemini') && (
                            <div style={{ marginBottom: '10px' }}>
                                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, marginBottom: '4px', color: 'var(--text-primary, #ffffff)' }}>
                                    Gemini Studio Stem
                                </label>
                                <select
                                    value={ttsGeminiVoice}
                                    onChange={(e) => {
                                        setTtsGeminiVoice(e.target.value);
                                        saveTTSConfig({ geminiVoice: e.target.value });
                                    }}
                                    style={{
                                        width: '100%',
                                        padding: '9px 12px',
                                        borderRadius: '8px',
                                        border: '1px solid var(--border, #3a3a4a)',
                                        background: 'var(--bg-elevated, #252532)',
                                        color: 'var(--text-primary, #ffffff)',
                                        fontSize: '0.84rem'
                                    }}
                                >
                                    {GEMINI_TTS_VOICES.map((v) => (
                                        <option key={v.id} value={v.id} style={{ background: '#1a1a24', color: '#ffffff' }}>
                                            {v.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}

                        {(ttsProvider === 'auto' || ttsProvider === 'deepgram') && (
                            <div style={{ marginBottom: '12px' }}>
                                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, marginBottom: '4px', color: 'var(--text-primary, #ffffff)' }}>
                                    Deepgram Aura-2 Nederlandse Stem
                                </label>
                                <select
                                    value={ttsDeepgramVoiceNl}
                                    onChange={(e) => {
                                        setTtsDeepgramVoiceNl(e.target.value);
                                        saveTTSConfig({ deepgramVoiceNl: e.target.value });
                                    }}
                                    style={{
                                        width: '100%',
                                        padding: '9px 12px',
                                        borderRadius: '8px',
                                        border: '1px solid var(--border, #3a3a4a)',
                                        background: 'var(--bg-elevated, #252532)',
                                        color: 'var(--text-primary, #ffffff)',
                                        fontSize: '0.84rem'
                                    }}
                                >
                                    {DEEPGRAM_TTS_VOICES_NL.map((v) => (
                                        <option key={v.id} value={v.id} style={{ background: '#1a1a24', color: '#ffffff' }}>
                                            {v.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}

                        <button
                            type="button"
                            disabled={testingVoice}
                            onClick={async () => {
                                setTestingVoice(true);
                                setVoiceTestStatus(null);
                                const sample = 'Hallo, ik ben Butler. Mijn stem klinkt nu een stuk natuurlijker en ik lees geen sterretjes meer voor.';
                                try {
                                    const gKey = (localStorage.getItem('butler.gemini_api_key') || (import.meta as any).env?.VITE_GEMINI_API_KEY || '').trim();
                                    let blob: Blob | null = null;
                                    let usedEngine = '';

                                    if ((ttsProvider === 'auto' || ttsProvider === 'gemini') && gKey) {
                                        const res = await synthesizeGeminiTTS(sample, gKey, ttsGeminiVoice, { language: 'nl-BE' });
                                        if (res) {
                                            blob = res.blob;
                                            usedEngine = `Gemini (${ttsGeminiVoice})`;
                                        }
                                    }

                                    if (!blob && (ttsProvider === 'auto' || ttsProvider === 'deepgram')) {
                                        const sbUrl = supabaseUrl;
                                        const { data: sessionData } = await supabase.auth.getSession();
                                        const jwt = sessionData?.session?.access_token;
                                        if (sbUrl && jwt) {
                                            const res = await synthesizeDeepgramTTS(sample, sbUrl, jwt, 'nl-BE', ttsDeepgramVoiceNl);
                                            if (res) {
                                                blob = res.blob;
                                                usedEngine = `Deepgram (${res.voice})`;
                                            }
                                        }
                                    }

                                    if (blob) {
                                        const url = URL.createObjectURL(blob);
                                        const audio = new Audio(url);
                                        audio.onended = () => URL.revokeObjectURL(url);
                                        await audio.play();
                                        setVoiceTestStatus(`✅ Actief via ${usedEngine}`);
                                    } else {
                                        setVoiceTestStatus('ℹ️ Cloud-stem niet bereikbaar — apparaatstem wordt gebruikt.');
                                    }
                                } catch (err: any) {
                                    setVoiceTestStatus(`⚠️ Test mislukt: ${err?.message || 'Onbekende fout'}`);
                                } finally {
                                    setTestingVoice(false);
                                }
                            }}
                            style={{
                                width: '100%',
                                padding: '9px 12px',
                                borderRadius: '8px',
                                background: 'rgba(16, 185, 129, 0.2)',
                                color: '#6ee7b7',
                                border: '1px solid rgba(16, 185, 129, 0.4)',
                                fontWeight: 600,
                                cursor: testingVoice ? 'wait' : 'pointer',
                                fontSize: '0.84rem'
                            }}
                        >
                            {testingVoice ? '⏳ Stem genereren...' : '🔊 Test Stem'}
                        </button>
                        {voiceTestStatus && (
                            <p style={{ margin: '8px 0 0 0', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                                {voiceTestStatus}
                            </p>
                        )}
                    </>
                )}
            </div>

            {/* Voice Alerts Section */}
            <div style={{ marginBottom: '24px' }}>
                <h3 style={{ marginBottom: '12px' }}>📢 Voice Alerts</h3>
                <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginBottom: '12px' }}>
                    Butler speaks proactive suggestions and alerts aloud
                </p>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                    <label className="toggle-switch">
                        <input
                            type="checkbox"
                            checked={voiceAlertsEnabled}
                            onChange={() => {
                                const newValue = !voiceAlertsEnabled;
                                setVoiceAlertsEnabled(newValue);
                                localStorage.setItem('settings.voiceAlerts', String(newValue));
                            }}
                        />
                        <span className="toggle-slider"></span>
                    </label>
                    <span>{voiceAlertsEnabled ? 'Enabled' : 'Disabled'}</span>
                </div>
            </div>

            {/* Recommendation History Section */}
            <div style={{ marginBottom: '24px' }}>
                <h3 style={{ marginBottom: '12px' }}>🧠 Recommendation History</h3>
                <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginBottom: '12px' }}>
                    Butler learns from automations you ignore. Clearing this history resets that learning.
                </p>
                <button
                    onClick={async () => {
                        if (!activeConnection?.id) {
                            alert('No active connection found.');
                            return;
                        }
                        const confirmed = window.confirm(
                            'This will reset your AI learning for rejected automations.\n\n' +
                            'Butler will start suggesting these types of automations to you again.\n\n' +
                            'Are you sure you want to continue?'
                        );
                        if (!confirmed) return;

                        setClearingHistory(true);
                        try {
                            const { error } = await supabase
                                .from('suggestions')
                                .delete()
                                .eq('connection_id', activeConnection.id)
                                .eq('status', 'rejected');

                            // Also clear denied_proposals scoped to this connection
                            await supabase
                                .from('denied_proposals')
                                .delete()
                                .eq('connection_id', activeConnection.id);

                            if (error) {
                                alert('Failed to clear history: ' + error.message);
                            } else {
                                alert('✅ Recommendation history cleared!');
                            }
                        } catch (e: any) {
                            alert('Error: ' + e.message);
                        } finally {
                            setClearingHistory(false);
                        }
                    }}
                    disabled={clearingHistory}
                    style={{
                        padding: '10px 16px',
                        fontSize: '0.9rem',
                        backgroundColor: '#fef3c7',
                        color: '#92400e',
                        border: '1px solid #fcd34d',
                        borderRadius: '8px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '8px',
                        width: '100%',
                        cursor: clearingHistory ? 'wait' : 'pointer',
                        fontWeight: 500,
                        opacity: clearingHistory ? 0.6 : 1
                    }}
                >
                    {clearingHistory ? '⏳ Clearing...' : '🗑️ Clear Rejected Proposals'}
                </button>
            </div>

            {/* Platform Quick-Access Info */}
            {platformCaps.kind === 'windows' ? (
                <div>
                    <h3 style={{ marginBottom: '12px' }}>🖥️ Windows Sneltoets & Systeemvak</h3>
                    <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
                        Roep Butler overal op je pc direct op met <strong>Ctrl + Shift + Spatie</strong> om meteen te spreken.
                    </p>
                    <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginTop: '8px' }}>
                        Butler blijft ook bereikbaar via het pictogram in je Windows systeemvak (rechtsonder naast de klok).
                    </p>
                </div>
            ) : platformCaps.kind === 'ios' ? (
                <div>
                    <h3 style={{ marginBottom: '12px' }}>🍎 iPadOS & iOS Snelle Toegang</h3>
                    <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
                        Koppel <code>butler://voice</code> in de Apple Opdrachten-app (Shortcuts) om spraak direct vanaf je beginscherm of Siri te starten.
                    </p>
                </div>
            ) : (
                <div>
                    <h3 style={{ marginBottom: '12px' }}>📱 Home Screen Widget</h3>
                    <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>
                        Add the Butler widget to your home screen for quick voice access.
                    </p>
                    <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginTop: '8px' }}>
                        Long-press your home screen → Widgets → Butler
                    </p>
                </div>
            )}
        </div>
    );
};
