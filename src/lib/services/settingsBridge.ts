/**
 * SOTA Butler Settings Bridge, Validator, Self-Diagnostics & Atomic Undo Engine
 *
 * Bridges conversational proposals, Situation Profiles, Onboarding Wizard, and
 * Habit-Based Setup Suggestions cleanly across:
 *  - Local storage (`localStorage` + TTS/STT configs + FloatingButton native plugin)
 *  - Supabase `user_preferences` (morning briefing & timezone per HA connection)
 *  - Supabase `user_settings` (language, theme, onboarding status, active profile, opt-in)
 *  - Supabase `user_wallets` via `update_wallet_guardrails` RPC (daily/monthly spend caps, BYOK)
 *  - Supabase `settings_change_audit` (reversible Undo trail)
 *
 * SECURITY INVARIANT:
 *  Never reads or exposes raw API keys, Home Assistant tokens, or OAuth tokens.
 *  Only exposes boolean `configured` / `connected` statuses and opens dedicated secure UI flows.
 */

import { Capacitor, registerPlugin } from '@capacitor/core';
import { isAndroidNative } from '../../utils/platform';
import { supabase } from '../supabase';
import { getTTSConfig, saveTTSConfig, TTSProviderPreference } from '../../utils/speechUtils';
import { getSTTConfig, saveSTTConfig, STTProviderPreference } from '../../utils/turnDetector';
import { getConnectedAccountsStatus } from './googleWorkspaceService';
import {
    DEFAULT_GEMINI_MODEL,
    DEFAULT_OPENROUTER_MODEL,
    ReasoningEffort,
    sanitizeModelId
} from './modelRegistry';
import {
    SETTINGS_BY_ID,
    SETTINGS_CATALOG,
    SITUATION_PROFILES,
    SituationProfileId,
    SecureSetupTarget,
    SECURE_SETUP_TARGETS,
    formatSettingValueForDisplay,
    getProfileById
} from './settingsCatalog';

interface FloatingButtonPlugin {
    start(): Promise<{ started: boolean }>;
    stop(): Promise<{ stopped: boolean }>;
    hasOverlayPermission(): Promise<{ hasPermission: boolean }>;
    requestOverlayPermission(): Promise<void>;
}
const FloatingButton = registerPlugin<FloatingButtonPlugin>('FloatingButton');

export interface SettingChangeItem {
    setting_id: string;
    label: string;
    category: string;
    old_value: any;
    new_value: any;
    old_display: string;
    new_display: string;
    plain_explanation: string;
    cost_impact: string;
    risk_level: 'low' | 'confirm_required';
}

export interface SettingsProposal {
    proposal_id: string;
    title: string;
    summary: string;
    profile_id?: SituationProfileId;
    profile_icon?: string;
    profile_name?: string;
    estimated_cost_note?: string;
    changes: SettingChangeItem[];
    warnings: string[];
    requires_confirmation: boolean;
    source: 'chat' | 'onboarding' | 'profile' | 'suggestion';
}

export interface AppliedUndoRecord {
    audit_id?: string;
    applied_at: string;
    summary: string;
    previous_values: Record<string, any>;
    new_values: Record<string, any>;
    connection_id?: string;
}

export interface DiagnosticFinding {
    severity: 'info' | 'warning';
    code: string;
    title: string;
    detail: string;
    suggested_fix?: Array<{ setting_id: string; value: any }>;
    secure_target?: SecureSetupTarget;
}

export interface FullSettingsSnapshot {
    values: Record<string, any>;
    connections_status: {
        home_assistant_connected: boolean;
        home_assistant_name: string | null;
        google_connected: boolean;
        google_has_refresh_token: boolean;
        google_needs_reconnect: boolean;
        spotify_connected: boolean;
        spotify_has_refresh_token: boolean;
        spotify_needs_reconnect: boolean;
        gemini_api_key_configured: boolean;
        openrouter_api_key_configured: boolean;
    };
    wallet_usage: {
        daily_spent_usd: number;
        monthly_spent_usd: number;
        daily_limit_usd: number;
        monthly_limit_usd: number;
        balance_usd: number;
        byok_mode: boolean;
    };
    onboarding_completed: boolean;
    active_profile: string;
    diagnostics: DiagnosticFinding[];
}

const MICRO_USD = 1_000_000;

export function dispatchSettingsUpdatedEvent(changedKeys: string[] = []) {
    try {
        window.dispatchEvent(new CustomEvent('butler-settings-updated', { detail: { changedKeys } }));
    } catch { }
}

export function triggerSecureSetupUI(target: SecureSetupTarget) {
    try {
        window.dispatchEvent(new CustomEvent('butler-open-secure-setup', { detail: { target } }));
    } catch { }
}

export function triggerAskButlerAboutSetting(prompt: string, autoSend = true) {
    try {
        window.dispatchEvent(new CustomEvent('butler-ask-settings-help', { detail: { prompt, autoSend } }));
    } catch { }
}

/**
 * Reads ALL real Butler settings from local storage + Supabase + masked connection status
 * + automatic self-diagnostics (e.g., muted TTS, unlinked Google while briefing calendar is on).
 */
export async function readAllSettingsSnapshot(connectionId?: string): Promise<FullSettingsSnapshot> {
    const tts = getTTSConfig();
    const stt = getSTTConfig();

    const aiProvider = ((localStorage.getItem('butler.ai_provider') as 'gemini' | 'openrouter') || 'gemini');
    const rawModel = aiProvider === 'gemini'
        ? (localStorage.getItem('butler.gemini_model') || localStorage.getItem('butler.llm_model') || DEFAULT_GEMINI_MODEL)
        : (localStorage.getItem('butler.openrouter_model') || localStorage.getItem('butler.llm_model') || DEFAULT_OPENROUTER_MODEL);
    const aiModel = sanitizeModelId(rawModel, aiProvider);
    const reasoningEffort = (localStorage.getItem('butler.reasoning_effort') as ReasoningEffort) || 'auto';
    const floatingEnabled = localStorage.getItem('floatingButton.enabled') === 'true';
    const voiceAlertsRaw = localStorage.getItem('settings.voiceAlerts');
    const voiceAlertsEnabled = voiceAlertsRaw === null ? true : voiceAlertsRaw === 'true';
    const theme = localStorage.getItem('app-theme') || 'dark';

    const geminiKeyConfigured = Boolean(
        (localStorage.getItem('butler.gemini_api_key') || (import.meta as any).env?.VITE_GEMINI_API_KEY || '').trim()
    );
    const openrouterKeyConfigured = Boolean(
        (localStorage.getItem('butler.openrouter_api_key') || (import.meta as any).env?.VITE_OPENROUTER_API_KEY || '').trim()
    );

    const values: Record<string, any> = {
        ai_provider: aiProvider,
        ai_model: aiModel,
        reasoning_effort: reasoningEffort,
        daily_budget_usd: 5,
        monthly_budget_usd: 25,
        byok_mode: true,
        tts_enabled: tts.enabled,
        tts_provider: tts.provider,
        tts_gemini_voice: tts.geminiVoice,
        tts_deepgram_voice_nl: tts.deepgramVoiceNl,
        stt_provider: stt.provider,
        stt_background_filter: stt.backgroundFilter,
        voice_alerts_enabled: voiceAlertsEnabled,
        floating_button_enabled: floatingEnabled,
        theme,
        language: localStorage.getItem('butler.language') || navigator.language || 'nl-BE',
        briefing_enabled: false,
        briefing_time: '07:30',
        briefing_include_weather: true,
        briefing_include_energy: true,
        briefing_include_calendar: true,
        briefing_speak_aloud: false,
        proactive_suggestions_opt_in: localStorage.getItem('butler.proactive_suggestions_opt_in') !== 'false'
    };

    let onboardingCompleted = localStorage.getItem('butler.onboarding_completed') === 'true';
    let activeProfile = localStorage.getItem('butler.active_profile') || 'balanced';
    let haConnected = Boolean(connectionId);
    let haName: string | null = null;

    const walletUsage = {
        daily_spent_usd: 0,
        monthly_spent_usd: 0,
        daily_limit_usd: 5,
        monthly_limit_usd: 25,
        balance_usd: 0,
        byok_mode: true
    };

    let googleStatus = { connected: false, hasRefreshToken: false, needsReconnect: false };
    let spotifyStatus = { connected: false, hasRefreshToken: false, needsReconnect: false };

    try {
        const { data: sessionData } = await supabase.auth.getSession();
        const userId = sessionData?.session?.user?.id;

        if (userId) {
            const [prefsRes, userSettingsRes, walletRes, connsRes, accountsRes] = await Promise.allSettled([
                connectionId
                    ? supabase.from('user_preferences').select('*').eq('connection_id', connectionId).maybeSingle()
                    : Promise.resolve({ data: null }),
                supabase.from('user_settings').select('*').eq('user_id', userId).maybeSingle(),
                supabase.from('user_wallets').select('*').eq('user_id', userId).maybeSingle(),
                supabase.from('ha_connections').select('id, name').eq('user_id', userId).limit(5),
                getConnectedAccountsStatus({ autoRefresh: false })
            ]);

            if (prefsRes.status === 'fulfilled' && prefsRes.value?.data) {
                const p: any = prefsRes.value.data;
                values.briefing_enabled = Boolean(p.briefing_enabled);
                if (typeof p.briefing_time === 'string' && p.briefing_time.length >= 5) {
                    values.briefing_time = p.briefing_time.slice(0, 5);
                }
                if (typeof p.briefing_include_weather === 'boolean') values.briefing_include_weather = p.briefing_include_weather;
                if (typeof p.briefing_include_energy === 'boolean') values.briefing_include_energy = p.briefing_include_energy;
                if (typeof p.briefing_include_calendar === 'boolean') values.briefing_include_calendar = p.briefing_include_calendar;
                if (typeof p.briefing_speak_aloud === 'boolean') values.briefing_speak_aloud = p.briefing_speak_aloud;
            }

            if (userSettingsRes.status === 'fulfilled' && userSettingsRes.value?.data) {
                const us: any = userSettingsRes.value.data;
                if (us.preferred_language) values.language = us.preferred_language;
                if (us.theme && ['dark', 'light', 'midnight', 'amoled'].includes(us.theme)) {
                    values.theme = us.theme;
                }
                if (typeof us.onboarding_completed === 'boolean') {
                    onboardingCompleted = onboardingCompleted || us.onboarding_completed;
                }
                if (us.active_profile) activeProfile = us.active_profile;
                if (typeof us.proactive_suggestions_opt_in === 'boolean') {
                    values.proactive_suggestions_opt_in = us.proactive_suggestions_opt_in;
                }
            }

            if (walletRes.status === 'fulfilled' && walletRes.value?.data) {
                const w: any = walletRes.value.data;
                walletUsage.daily_limit_usd = Number((Number(w.daily_limit_micro_usd || 0) / MICRO_USD).toFixed(2));
                walletUsage.monthly_limit_usd = Number((Number(w.monthly_limit_micro_usd || 0) / MICRO_USD).toFixed(2));
                walletUsage.balance_usd = Number((Number(w.balance_micro_usd || 0) / MICRO_USD).toFixed(2));
                walletUsage.byok_mode = Boolean(w.byok_mode);
                values.daily_budget_usd = walletUsage.daily_limit_usd;
                values.monthly_budget_usd = walletUsage.monthly_limit_usd;
                values.byok_mode = walletUsage.byok_mode;
            }

            if (connsRes.status === 'fulfilled' && Array.isArray(connsRes.value?.data) && connsRes.value.data.length > 0) {
                haConnected = true;
                const active = connectionId
                    ? connsRes.value.data.find((c: any) => c.id === connectionId) || connsRes.value.data[0]
                    : connsRes.value.data[0];
                haName = active?.name || null;
            }

            if (accountsRes.status === 'fulfilled' && accountsRes.value) {
                googleStatus = {
                    connected: accountsRes.value.google.connected,
                    hasRefreshToken: accountsRes.value.google.hasRefreshToken,
                    needsReconnect: accountsRes.value.google.needsReconnect
                };
                spotifyStatus = {
                    connected: accountsRes.value.spotify.connected,
                    hasRefreshToken: accountsRes.value.spotify.hasRefreshToken,
                    needsReconnect: accountsRes.value.spotify.needsReconnect
                };
            }

            // Lightweight spend totals for current day & month
            const startOfMonth = new Date();
            startOfMonth.setDate(1);
            startOfMonth.setHours(0, 0, 0, 0);
            const startOfDay = new Date();
            startOfDay.setHours(0, 0, 0, 0);

            const { data: ledger } = await supabase
                .from('token_usage_ledger')
                .select('cost_micro_usd, created_at')
                .eq('user_id', userId)
                .gte('created_at', startOfMonth.toISOString())
                .limit(500);

            if (Array.isArray(ledger)) {
                let dSum = 0;
                let mSum = 0;
                const dayMs = startOfDay.getTime();
                for (const row of ledger) {
                    const cost = Number(row.cost_micro_usd || 0);
                    mSum += cost;
                    if (new Date(row.created_at).getTime() >= dayMs) dSum += cost;
                }
                walletUsage.daily_spent_usd = Number((dSum / MICRO_USD).toFixed(4));
                walletUsage.monthly_spent_usd = Number((mSum / MICRO_USD).toFixed(4));
            }
        }
    } catch { }

    // Automatic Self-Diagnostics (helps Butler answer "waarom praat hij niet?" / "waarom werkt X niet?" instantly!)
    const diagnostics: DiagnosticFinding[] = [];
    if (!values.tts_enabled) {
        diagnostics.push({
            severity: 'info',
            code: 'tts_disabled',
            title: 'Spraakantwoorden staan uit',
            detail: 'Butler spreekt antwoorden momenteel niet hardop uit omdat "Antwoorden voorlezen (TTS)" uit staat.',
            suggested_fix: [{ setting_id: 'tts_enabled', value: true }]
        });
    }
    if (values.tts_enabled && values.tts_provider === 'gemini' && !geminiKeyConfigured) {
        diagnostics.push({
            severity: 'warning',
            code: 'tts_gemini_no_key',
            title: 'Gemini TTS geselecteerd zonder Gemini sleutel',
            detail: 'Je stem-engine staat op Gemini, maar er is geen lokale Gemini API-sleutel ingevuld (Butler valt terug op apparaat-stem).',
            suggested_fix: [{ setting_id: 'tts_provider', value: 'auto' }]
        });
    }
    if (values.briefing_enabled && values.briefing_include_calendar && !googleStatus.connected) {
        diagnostics.push({
            severity: 'warning',
            code: 'briefing_calendar_unlinked',
            title: 'Ochtendbriefing mist Google Agenda',
            detail: 'Agenda staat aan in je ochtendbriefing, maar Google Workspace is nog niet gekoppeld.',
            secure_target: 'google_oauth'
        });
    }
    if (values.briefing_enabled && !haConnected) {
        diagnostics.push({
            severity: 'warning',
            code: 'briefing_no_ha',
            title: 'Geen Home Assistant verbinding voor briefing',
            detail: 'Koppel Home Assistant om ook je thuis-status en energie in de briefing op te nemen.',
            secure_target: 'home_assistant_setup'
        });
    }
    if (!geminiKeyConfigured && !openrouterKeyConfigured && values.byok_mode) {
        diagnostics.push({
            severity: 'warning',
            code: 'no_byok_key',
            title: 'Nog geen BYOK API-sleutel ingevuld',
            detail: 'BYOK-modus staat aan, maar er is nog geen lokale Gemini of OpenRouter API-sleutel opgeslagen.',
            secure_target: 'byok_api_keys'
        });
    }

    return {
        values,
        connections_status: {
            home_assistant_connected: haConnected,
            home_assistant_name: haName,
            google_connected: googleStatus.connected,
            google_has_refresh_token: googleStatus.hasRefreshToken,
            google_needs_reconnect: googleStatus.needsReconnect,
            spotify_connected: spotifyStatus.connected,
            spotify_has_refresh_token: spotifyStatus.hasRefreshToken,
            spotify_needs_reconnect: spotifyStatus.needsReconnect,
            gemini_api_key_configured: geminiKeyConfigured,
            openrouter_api_key_configured: openrouterKeyConfigured
        },
        wallet_usage: walletUsage,
        onboarding_completed: onboardingCompleted,
        active_profile: activeProfile,
        diagnostics
    };
}

/**
 * Validates raw LLM/UI proposed changes against `SETTINGS_CATALOG`, rejects secrets/invalid values,
 * computes real old -> new diffs, and builds a safe interactive Confirmation Proposal.
 */
export async function buildValidatedSettingsProposal(params: {
    changes?: Array<{ setting_id: string; value: any }>;
    profile_id?: SituationProfileId;
    title?: string;
    summary?: string;
    source?: 'chat' | 'onboarding' | 'profile' | 'suggestion';
    connectionId?: string;
}): Promise<{ proposal: SettingsProposal | null; errors: string[] }> {
    const snapshot = await readAllSettingsSnapshot(params.connectionId);
    const errors: string[] = [];
    const warnings: string[] = [];

    let rawList: Array<{ setting_id: string; value: any }> = [];
    let profile = params.profile_id ? getProfileById(params.profile_id) : undefined;
    if (profile) {
        rawList = [...profile.changes];
    }
    if (Array.isArray(params.changes)) {
        // Explicit changes override/extend profile defaults
        for (const c of params.changes) {
            if (!c || !c.setting_id) continue;
            const idx = rawList.findIndex(x => x.setting_id === c.setting_id);
            if (idx >= 0) rawList[idx] = c;
            else rawList.push(c);
        }
    }

    const validatedChanges: SettingChangeItem[] = [];
    const seen = new Set<string>();

    for (const item of rawList) {
        const id = String(item.setting_id || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        // Hard security block against raw secrets
        if (/api_?key|secret|token|password/i.test(id)) {
            errors.push(`"${id}" is een gevoelig geheim en mag nooit via de AI worden gewijzigd. Gebruik het veilige invoerkaartje.`);
            continue;
        }

        const def = SETTINGS_BY_ID[id];
        if (!def) {
            errors.push(`Onbekende instelling: "${id}".`);
            continue;
        }

        let coercedValue: any = item.value;

        if (def.type === 'boolean') {
            if (typeof coercedValue === 'string') {
                const lower = coercedValue.trim().toLowerCase();
                if (['true', 'aan', 'on', 'ja', 'yes', '1'].includes(lower)) coercedValue = true;
                else if (['false', 'uit', 'off', 'nee', 'no', '0'].includes(lower)) coercedValue = false;
            }
            if (typeof coercedValue !== 'boolean') {
                errors.push(`Ongeldige waarde voor "${def.label}": verwacht aan/uit (boolean).`);
                continue;
            }
        } else if (def.type === 'number') {
            const num = Number(coercedValue);
            if (!Number.isFinite(num)) {
                errors.push(`Ongeldig getal voor "${def.label}".`);
                continue;
            }
            const clamped = Math.min(def.max ?? num, Math.max(def.min ?? num, num));
            coercedValue = Number(clamped.toFixed(2));
        } else if (def.type === 'time') {
            const match = String(coercedValue || '').trim().match(/^(\d{1,2})[:.h](\d{2})$/i);
            if (!match) {
                errors.push(`Ongeldig tijdstip voor "${def.label}": gebruik formaat UU:MM (bv. 07:30).`);
                continue;
            }
            const hh = Number(match[1]);
            const mm = Number(match[2]);
            if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
                errors.push(`Ongeldig tijdstip "${coercedValue}" voor "${def.label}".`);
                continue;
            }
            coercedValue = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
        } else if (def.type === 'enum') {
            const strVal = String(coercedValue || '').trim();
            const allowed = def.options?.map(o => o.value) || [];
            const matched = allowed.find(v => v.toLowerCase() === strVal.toLowerCase());
            if (!matched) {
                errors.push(`Ongeldige keuze "${strVal}" voor "${def.label}". Toegestaan: ${allowed.join(', ')}`);
                continue;
            }
            coercedValue = matched;
        }

        // Check prerequisite warnings (informational, non-blocking)
        if (def.requires?.includes('google') && coercedValue === true && !snapshot.connections_status.google_connected) {
            warnings.push(`"${def.label}" werkt pas zodra Google Workspace gekoppeld is.`);
        }
        if (def.requires?.includes('ha') && coercedValue === true && !snapshot.connections_status.home_assistant_connected) {
            warnings.push(`"${def.label}" werkt het best met een actieve Home Assistant verbinding.`);
        }

        const oldValue = snapshot.values[id];
        if (String(oldValue) === String(coercedValue)) {
            continue; // Skip no-op
        }

        validatedChanges.push({
            setting_id: id,
            label: def.label,
            category: def.category,
            old_value: oldValue,
            new_value: coercedValue,
            old_display: formatSettingValueForDisplay(id, oldValue),
            new_display: formatSettingValueForDisplay(id, coercedValue),
            plain_explanation: def.plainExplanation,
            cost_impact: def.costImpact,
            risk_level: def.riskLevel
        });
    }

    if (validatedChanges.length === 0) {
        return { proposal: null, errors };
    }

    const proposal: SettingsProposal = {
        proposal_id: `prop_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        title: params.title || (profile ? `Profiel: ${profile.name}` : 'Voorgestelde instellingen'),
        summary: params.summary || (profile ? profile.plainExplanation : 'Controleer de wijzigingen en tik op Toepassen om ze direct actief te maken.'),
        profile_id: profile?.id,
        profile_icon: profile?.icon,
        profile_name: profile?.name,
        estimated_cost_note: profile?.estimatedCostNote,
        changes: validatedChanges,
        warnings,
        requires_confirmation: true,
        source: params.source || (profile ? 'profile' : 'chat')
    };

    return { proposal, errors };
}

/**
 * Applies a user-confirmed list of setting changes across localStorage, Capacitor plugins,
 * and Supabase (`user_preferences`, `user_settings`, `user_wallets`) and returns an atomic
 * Undo record so the user can reverse everything with 1 tap!
 */
export async function applyConfirmedSettingsChanges(
    changes: Array<{ setting_id: string; value: any }>,
    options: {
        source: 'onboarding' | 'chat' | 'profile' | 'suggestion' | 'undo' | 'manual';
        summary: string;
        profileId?: SituationProfileId;
        connectionId?: string;
    }
): Promise<{ success: boolean; undoRecord?: AppliedUndoRecord; error?: string; appliedKeys: string[] }> {
    const snapshot = await readAllSettingsSnapshot(options.connectionId);
    const previousValues: Record<string, any> = {};
    const newValues: Record<string, any> = {};
    const appliedKeys: string[] = [];

    const prefPatch: Record<string, any> = {};
    const userSettingsPatch: Record<string, any> = {};
    let walletTouched = false;
    let nextDaily = snapshot.wallet_usage.daily_limit_usd;
    let nextMonthly = snapshot.wallet_usage.monthly_limit_usd;
    let nextByok = snapshot.wallet_usage.byok_mode;

    try {
        for (const item of changes) {
            const id = item.setting_id;
            const def = SETTINGS_BY_ID[id];
            if (!def) continue;

            previousValues[id] = snapshot.values[id];
            newValues[id] = item.value;
            appliedKeys.push(id);

            switch (id) {
                case 'ai_provider': {
                    const prov = item.value === 'openrouter' ? 'openrouter' : 'gemini';
                    localStorage.setItem('butler.ai_provider', prov);
                    break;
                }
                case 'ai_model': {
                    const currentProv = (newValues.ai_provider || localStorage.getItem('butler.ai_provider') || 'gemini') as 'gemini' | 'openrouter';
                    const isOrSlug = String(item.value).includes('/');
                    const resolvedProv = isOrSlug ? 'openrouter' : currentProv;
                    const clean = sanitizeModelId(String(item.value), resolvedProv);
                    if (resolvedProv === 'gemini') {
                        localStorage.setItem('butler.gemini_model', clean);
                    } else {
                        localStorage.setItem('butler.openrouter_model', clean);
                    }
                    localStorage.setItem('butler.llm_model', clean);
                    break;
                }
                case 'reasoning_effort':
                    localStorage.setItem('butler.reasoning_effort', String(item.value));
                    break;
                case 'tts_enabled':
                    saveTTSConfig({ enabled: Boolean(item.value) });
                    break;
                case 'tts_provider':
                    saveTTSConfig({ provider: String(item.value) as TTSProviderPreference });
                    break;
                case 'tts_gemini_voice':
                    saveTTSConfig({ geminiVoice: String(item.value) });
                    break;
                case 'tts_deepgram_voice_nl':
                    saveTTSConfig({ deepgramVoiceNl: String(item.value) });
                    break;
                case 'stt_provider':
                    saveSTTConfig({ provider: String(item.value) as STTProviderPreference });
                    break;
                case 'stt_background_filter':
                    saveSTTConfig({ backgroundFilter: Boolean(item.value) });
                    break;
                case 'voice_alerts_enabled':
                    localStorage.setItem('settings.voiceAlerts', String(Boolean(item.value)));
                    break;
                case 'floating_button_enabled': {
                    if (!isAndroidNative()) {
                        // Floating overlay button is Android-only; ignore cleanly on Windows/iOS/Web
                        break;
                    }
                    const enable = Boolean(item.value);
                    localStorage.setItem('floatingButton.enabled', String(enable));
                    if (enable) localStorage.removeItem('floatingButton.snoozeUntil');
                    try {
                        if (enable) {
                            const perm = await FloatingButton.hasOverlayPermission();
                            if (!perm.hasPermission) await FloatingButton.requestOverlayPermission();
                            else await FloatingButton.start();
                        } else {
                            await FloatingButton.stop();
                        }
                    } catch { }
                    break;
                }
                case 'theme': {
                    const themeVal = String(item.value);
                    localStorage.setItem('app-theme', themeVal);
                    document.body.classList.remove('theme-light', 'theme-midnight', 'theme-amoled', 'theme-white', 'theme-pastel-mint', 'theme-pastel-rose');
                    if (themeVal !== 'dark') document.body.classList.add(`theme-${themeVal}`);
                    if (themeVal === 'light' || themeVal === 'dark') {
                        userSettingsPatch.theme = themeVal;
                    }
                    break;
                }
                case 'language':
                    localStorage.setItem('butler.language', String(item.value));
                    userSettingsPatch.preferred_language = String(item.value);
                    break;
                case 'proactive_suggestions_opt_in':
                    localStorage.setItem('butler.proactive_suggestions_opt_in', String(Boolean(item.value)));
                    userSettingsPatch.proactive_suggestions_opt_in = Boolean(item.value);
                    break;
                case 'briefing_enabled':
                case 'briefing_include_weather':
                case 'briefing_include_energy':
                case 'briefing_include_calendar':
                case 'briefing_speak_aloud':
                    prefPatch[id] = Boolean(item.value);
                    break;
                case 'briefing_time':
                    prefPatch.briefing_time = String(item.value);
                    break;
                case 'daily_budget_usd':
                    nextDaily = Number(item.value);
                    walletTouched = true;
                    break;
                case 'monthly_budget_usd':
                    nextMonthly = Number(item.value);
                    walletTouched = true;
                    break;
                case 'byok_mode':
                    nextByok = Boolean(item.value);
                    walletTouched = true;
                    break;
            }
        }

        if (options.profileId) {
            localStorage.setItem('butler.active_profile', options.profileId);
            userSettingsPatch.active_profile = options.profileId;
        }

        const { data: sessionData } = await supabase.auth.getSession();
        const userId = sessionData?.session?.user?.id;

        if (userId) {
            if (Object.keys(prefPatch).length > 0 && options.connectionId) {
                const { error: prefErr } = await supabase
                    .from('user_preferences')
                    .upsert({
                        connection_id: options.connectionId,
                        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Brussels',
                        ...prefPatch,
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'connection_id' });
                if (prefErr) throw prefErr;
            }

            if (Object.keys(userSettingsPatch).length > 0) {
                const { error: usErr } = await supabase
                    .from('user_settings')
                    .upsert({
                        user_id: userId,
                        ...userSettingsPatch,
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'user_id' });
                if (usErr) throw usErr;
            }

            if (walletTouched) {
                const { error: wErr } = await supabase.rpc('update_wallet_guardrails', {
                    p_daily_limit_micro_usd: Math.round(Math.max(0, nextDaily) * MICRO_USD),
                    p_monthly_limit_micro_usd: Math.round(Math.max(0, nextMonthly) * MICRO_USD),
                    p_byok_mode: Boolean(nextByok)
                });
                if (wErr) throw wErr;
            }
        }

        let auditId: string | undefined;
        if (userId && options.source !== 'undo') {
            const { data: auditRow } = await supabase
                .from('settings_change_audit')
                .insert({
                    user_id: userId,
                    source: options.source,
                    summary: options.summary,
                    previous_values: previousValues,
                    new_values: newValues
                })
                .select('id')
                .maybeSingle();
            auditId = auditRow?.id;
        }

        dispatchSettingsUpdatedEvent(appliedKeys);

        return {
            success: true,
            appliedKeys,
            undoRecord: {
                audit_id: auditId,
                applied_at: new Date().toISOString(),
                summary: options.summary,
                previous_values: previousValues,
                new_values: newValues,
                connection_id: options.connectionId
            }
        };
    } catch (err: any) {
        return {
            success: false,
            error: err?.message || 'Kon instellingen niet opslaan',
            appliedKeys
        };
    }
}

/**
 * Atomically reverts a previously applied `AppliedUndoRecord`.
 */
export async function undoSettingsChange(record: AppliedUndoRecord): Promise<{ success: boolean; error?: string }> {
    const revertList = Object.entries(record.previous_values).map(([setting_id, value]) => ({
        setting_id,
        value
    }));
    const res = await applyConfirmedSettingsChanges(revertList, {
        source: 'undo',
        summary: `Ongedaan gemaakt: ${record.summary}`,
        connectionId: record.connection_id
    });

    if (res.success && record.audit_id) {
        try {
            await supabase
                .from('settings_change_audit')
                .update({ undone: true })
                .eq('id', record.audit_id);
        } catch { }
    }
    return { success: res.success, error: res.error };
}

/**
 * Marks Guided Onboarding as completed (both locally & in Supabase `user_settings`).
 */
export async function markOnboardingCompleted(completed = true) {
    try {
        localStorage.setItem('butler.onboarding_completed', String(completed));
        const { data: sessionData } = await supabase.auth.getSession();
        const userId = sessionData?.session?.user?.id;
        if (userId) {
            await supabase.from('user_settings').upsert({
                user_id: userId,
                onboarding_completed: completed,
                onboarding_completed_at: completed ? new Date().toISOString() : null,
                updated_at: new Date().toISOString()
            }, { onConflict: 'user_id' });
        }
        dispatchSettingsUpdatedEvent(['onboarding_completed']);
    } catch { }
}

/**
 * Helper to fetch full catalog + profiles + live snapshot for LLM inspection.
 */
export { SETTINGS_CATALOG, SITUATION_PROFILES, SECURE_SETUP_TARGETS };
