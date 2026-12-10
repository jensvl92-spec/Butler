/**
 * SOTA Habit-Based Proactive Setup Suggestion Engine
 *
 * Quietly observes recurring user habits (opt-in, zero extra LLM tokens!) and surfaces
 * one-time, deduplicated, dismissible setup suggestions — e.g.:
 *  - "Je vroeg de afgelopen 4 ochtenden rond 07:30 naar het weer en je agenda — zal ik
 *     voortaan om 07:25 automatisch een korte ochtendbriefing klaarzetten?"
 *  - "Je vraagt regelmatig naar dynamische stroomprijzen — zal ik die opnemen in je ochtendbriefing?"
 *  - "Je gebruikt nu een zwaar reasoning-model voor korte commando's — overstappen op Adaptief bespaart ~65%."
 *  - "Je vroeg meerdere keren naar je Google Agenda/Gmail of Spotify — wil je die veilig koppelen?"
 *
 * Backed by Supabase `setup_suggestions` (`UNIQUE(user_id, suggestion_key)`) so a dismissed
 * suggestion NEVER nags the user again across devices or app updates.
 */

import { supabase } from '../supabase';
import { readAllSettingsSnapshot, applyConfirmedSettingsChanges, triggerSecureSetupUI } from './settingsBridge';
import { SecureSetupTarget } from './settingsCatalog';

export interface SetupSuggestionRecord {
    id: string;
    suggestion_key: string;
    title: string;
    rationale: string;
    evidence_count: number;
    proposed_changes: Array<{ setting_id: string; value: any }>;
    secure_setup_target?: SecureSetupTarget | null;
    estimated_cost_note?: string | null;
    status: 'pending' | 'accepted' | 'dismissed' | 'snoozed';
    created_at: string;
}

const DISMISSED_LOCAL_KEY = 'butler.dismissed_setup_suggestions';

function getLocallyDismissedKeys(): Set<string> {
    try {
        const raw = localStorage.getItem(DISMISSED_LOCAL_KEY);
        if (!raw) return new Set();
        const arr = JSON.parse(raw);
        return new Set(Array.isArray(arr) ? arr : []);
    } catch {
        return new Set();
    }
}

function addLocallyDismissedKey(key: string) {
    try {
        const set = getLocallyDismissedKeys();
        set.add(key);
        localStorage.setItem(DISMISSED_LOCAL_KEY, JSON.stringify(Array.from(set)));
    } catch { }
}

function formatTimeMinusMinutes(medianMinutes: number, minusMins: number): string {
    const adjusted = Math.max(5 * 60, Math.min(11 * 60, medianMinutes - minusMins));
    const hh = Math.floor(adjusted / 60);
    const mm = Math.floor((adjusted % 60) / 5) * 5; // round cleanly to 5-min increments
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Runs a lightweight client-side habit scan against the last 30 days of `chat_history`,
 * upserts any newly discovered suggestion into `setup_suggestions` (respecting existing
 * accepted/dismissed rows), and returns pending suggestions ready to display.
 */
export async function refreshAndFetchPendingSetupSuggestions(
    connectionId?: string
): Promise<SetupSuggestionRecord[]> {
    try {
        const { data: sessionData } = await supabase.auth.getSession();
        const userId = sessionData?.session?.user?.id;
        if (!userId) return [];

        const snapshot = await readAllSettingsSnapshot(connectionId);
        if (snapshot.values.proactive_suggestions_opt_in === false) {
            return [];
        }

        // Load existing suggestions (including dismissed/accepted so we never recreate them)
        const { data: existingRows } = await supabase
            .from('setup_suggestions')
            .select('*')
            .eq('user_id', userId);

        const existingByKey = new Map<string, any>();
        for (const r of (existingRows || [])) {
            existingByKey.set(r.suggestion_key, r);
        }
        const localDismissed = getLocallyDismissedKeys();

        const candidates: Array<{
            suggestion_key: string;
            title: string;
            rationale: string;
            evidence_count: number;
            proposed_changes: Array<{ setting_id: string; value: any }>;
            secure_setup_target?: SecureSetupTarget;
            estimated_cost_note: string;
        }> = [];

        if (connectionId) {
            const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
            const { data: chats } = await supabase
                .from('chat_history')
                .select('user_message, created_at')
                .eq('connection_id', connectionId)
                .gte('created_at', thirtyDaysAgo)
                .order('created_at', { ascending: false })
                .limit(200);

            if (Array.isArray(chats) && chats.length >= 3) {
                const morningDays = new Set<string>();
                const morningMinutes: number[] = [];
                let morningWeatherHits = 0;
                let morningCalendarHits = 0;
                let morningEnergyHits = 0;
                let totalEnergyHits = 0;
                let googleAttempts = 0;
                let spotifyAttempts = 0;

                for (const c of chats) {
                    const msg = String(c.user_message || '').toLowerCase();
                    const dt = new Date(c.created_at);
                    const hour = dt.getHours();
                    const mins = hour * 60 + dt.getMinutes();
                    const dayStr = dt.toISOString().slice(0, 10);

                    const isWeather = /\b(weer|regen|temperatuur|voorspelling|paraplu|weather)\b/i.test(msg);
                    const isCalendar = /\b(agenda|afspraken|kalender|calendar|meeting|vandaag\s+op\s+de\s+planning)\b/i.test(msg);
                    const isEnergy = /\b(stroomprijs|stroomprijzen|energieprijs|epex|kwh|goedkoopst|dynamisch)\b/i.test(msg);
                    const isGmailOrDocs = /\b(mail|gmail|e-mail|inbox|google\s*docs|spreadsheet|taken|tasks)\b/i.test(msg);
                    const isSpotify = /\b(spotify|muziek|afspelen|playlist|nummer|liedje)\b/i.test(msg);

                    if (isEnergy) totalEnergyHits++;
                    if (isCalendar || isGmailOrDocs) googleAttempts++;
                    if (isSpotify) spotifyAttempts++;

                    if (hour >= 5 && hour <= 10 && (isWeather || isCalendar || isEnergy)) {
                        morningDays.add(dayStr);
                        morningMinutes.push(mins);
                        if (isWeather) morningWeatherHits++;
                        if (isCalendar) morningCalendarHits++;
                        if (isEnergy) morningEnergyHits++;
                    }
                }

                // Pattern 1: Recurring morning queries -> Offer Automatic Morning Briefing!
                if (!snapshot.values.briefing_enabled && morningDays.size >= 3) {
                    morningMinutes.sort((a, b) => a - b);
                    const medianMins = morningMinutes[Math.floor(morningMinutes.length / 2)];
                    const suggestedTime = formatTimeMinusMinutes(medianMins, 5);
                    const parts: string[] = [];
                    if (morningWeatherHits > 0) parts.push('het weer');
                    if (morningCalendarHits > 0) parts.push('je agenda');
                    if (morningEnergyHits > 0) parts.push('de stroomprijzen');
                    const topics = parts.length > 0 ? parts.join(', ') : 'je dagoverzicht';

                    candidates.push({
                        suggestion_key: 'morning_briefing_habit',
                        title: `Automatische ochtendbriefing om ${suggestedTime}?`,
                        rationale: `Ik merk dat je de afgelopen ${morningDays.size} ochtenden rond dit tijdstip naar ${topics} vroeg. Zal ik voortaan om ${suggestedTime} automatisch een korte ochtendbriefing voor je klaarzetten?`,
                        evidence_count: morningDays.size,
                        proposed_changes: [
                            { setting_id: 'briefing_enabled', value: true },
                            { setting_id: 'briefing_time', value: suggestedTime },
                            { setting_id: 'briefing_include_weather', value: true },
                            { setting_id: 'briefing_include_energy', value: morningEnergyHits > 0 || totalEnergyHits >= 2 },
                            { setting_id: 'briefing_include_calendar', value: snapshot.connections_status.google_connected }
                        ],
                        estimated_cost_note: '~€0,01–€0,03 per ochtend'
                    });
                }

                // Pattern 2: Briefing is on, but energy is off while user repeatedly asks energy prices
                if (snapshot.values.briefing_enabled && !snapshot.values.briefing_include_energy && totalEnergyHits >= 3) {
                    candidates.push({
                        suggestion_key: 'briefing_add_energy_habit',
                        title: 'Stroomprijzen toevoegen aan je ochtendbriefing?',
                        rationale: `Je vroeg de afgelopen maand ${totalEnergyHits} keer naar de stroomprijzen. Zal ik de goedkoopste en duurste uren voortaan automatisch meenemen in je ochtendbriefing?`,
                        evidence_count: totalEnergyHits,
                        proposed_changes: [{ setting_id: 'briefing_include_energy', value: true }],
                        estimated_cost_note: '€0 extra — zit al in je briefing'
                    });
                }

                // Pattern 3: User repeatedly asks for Google Calendar/Gmail while unlinked
                if (!snapshot.connections_status.google_connected && googleAttempts >= 2) {
                    candidates.push({
                        suggestion_key: 'link_google_habit',
                        title: 'Google Workspace koppelen?',
                        rationale: `Je stelde ${googleAttempts} keer een vraag over je agenda of e-mail, maar Google Workspace is nog niet gekoppeld. Na eenmalig koppelen kan Butler dit direct voor je regelen.`,
                        evidence_count: googleAttempts,
                        proposed_changes: [],
                        secure_setup_target: 'google_oauth',
                        estimated_cost_note: 'Gratis koppeling (veilige Google OAuth)'
                    });
                }

                // Pattern 4: User repeatedly asks for Spotify while unlinked
                if (!snapshot.connections_status.spotify_connected && spotifyAttempts >= 2) {
                    candidates.push({
                        suggestion_key: 'link_spotify_habit',
                        title: 'Spotify koppelen voor muziekbediening?',
                        rationale: `Je vroeg ${spotifyAttempts} keer naar muziek of Spotify. Koppel je Spotify-account eenmalig zodat Butler direct muziek kan starten en bedienen.`,
                        evidence_count: spotifyAttempts,
                        proposed_changes: [],
                        secure_setup_target: 'spotify_oauth',
                        estimated_cost_note: 'Gratis koppeling (veilige Spotify OAuth)'
                    });
                }

                // Pattern 5: Heavy always-high reasoning / Argon model -> suggest Adaptive for cost savings
                if (
                    chats.length >= 10 &&
                    (snapshot.values.reasoning_effort === 'high' || String(snapshot.values.ai_model).includes('argon'))
                ) {
                    candidates.push({
                        suggestion_key: 'adaptive_cost_optimization',
                        title: 'Tot ~65% besparen op tokens met Adaptieve Denkdiepte?',
                        rationale: 'Je gebruikt momenteel permanent een zware redeneerstand voor alle dagelijkse commando\'s. Met "Adaptief" blijft Butler razendsnel & voordelig voor simpele vragen, en schakelt hij alleen op bij complexe taken.',
                        evidence_count: chats.length,
                        proposed_changes: [
                            { setting_id: 'ai_model', value: 'gemini-3.8-flash' },
                            { setting_id: 'reasoning_effort', value: 'auto' }
                        ],
                        estimated_cost_note: 'Bespaart typisch 50%–70% aan tokenkosten'
                    });
                }
            }
        }

        // Persist newly detected candidates without overwriting already dismissed/accepted keys
        for (const cand of candidates) {
            if (existingByKey.has(cand.suggestion_key) || localDismissed.has(cand.suggestion_key)) {
                continue;
            }
            const { data: inserted } = await supabase
                .from('setup_suggestions')
                .upsert({
                    user_id: userId,
                    connection_id: connectionId || null,
                    suggestion_key: cand.suggestion_key,
                    title: cand.title,
                    rationale: cand.rationale,
                    evidence_count: cand.evidence_count,
                    proposed_changes: cand.proposed_changes,
                    secure_setup_target: cand.secure_setup_target || null,
                    estimated_cost_note: cand.estimated_cost_note,
                    status: 'pending',
                    updated_at: new Date().toISOString()
                }, { onConflict: 'user_id,suggestion_key', ignoreDuplicates: true })
                .select('*')
                .maybeSingle();

            if (inserted) {
                existingByKey.set(cand.suggestion_key, inserted);
            }
        }

        const nowMs = Date.now();
        return Array.from(existingByKey.values())
            .filter((r: any) => {
                if (localDismissed.has(r.suggestion_key)) return false;
                if (r.status === 'pending') return true;
                if (r.status === 'snoozed' && r.snoozed_until && new Date(r.snoozed_until).getTime() <= nowMs) {
                    return true;
                }
                return false;
            })
            .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()) as SetupSuggestionRecord[];
    } catch {
        return [];
    }
}

export async function acceptSetupSuggestion(
    suggestion: SetupSuggestionRecord,
    connectionId?: string
): Promise<{ success: boolean; error?: string }> {
    try {
        if (suggestion.secure_setup_target) {
            triggerSecureSetupUI(suggestion.secure_setup_target);
        }

        if (Array.isArray(suggestion.proposed_changes) && suggestion.proposed_changes.length > 0) {
            const res = await applyConfirmedSettingsChanges(suggestion.proposed_changes, {
                source: 'suggestion',
                summary: suggestion.title,
                connectionId
            });
            if (!res.success) return { success: false, error: res.error };
        }

        await supabase
            .from('setup_suggestions')
            .update({ status: 'accepted', updated_at: new Date().toISOString() })
            .eq('id', suggestion.id);

        return { success: true };
    } catch (err: any) {
        return { success: false, error: err?.message || 'Kon suggestie niet toepassen' };
    }
}

export async function dismissSetupSuggestion(suggestion: SetupSuggestionRecord): Promise<void> {
    addLocallyDismissedKey(suggestion.suggestion_key);
    try {
        await supabase
            .from('setup_suggestions')
            .update({ status: 'dismissed', updated_at: new Date().toISOString() })
            .eq('id', suggestion.id);
    } catch { }
}
