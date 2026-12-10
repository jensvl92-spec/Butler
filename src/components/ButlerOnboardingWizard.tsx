import React, { useEffect, useState } from 'react';
import {
    SITUATION_PROFILES,
    SituationProfileId,
    SETTINGS_CATALOG,
    SECURE_SETUP_TARGETS,
    SecureSetupTarget
} from '../lib/services/settingsCatalog';
import {
    FullSettingsSnapshot,
    SettingsProposal,
    readAllSettingsSnapshot,
    applyConfirmedSettingsChanges,
    markOnboardingCompleted,
    triggerSecureSetupUI
} from '../lib/services/settingsBridge';
import { runClientReActOrchestrator, resolveAIConfig } from '../lib/services/clientOrchestrator';
import { SettingsProposalCard, SecureSetupCard } from './SettingsProposalCard';

interface ButlerOnboardingWizardProps {
    connectionId?: string;
    onClose: () => void;
}

interface WizardChatBubble {
    id: string;
    role: 'user' | 'assistant';
    text: string;
    proposals?: SettingsProposal[];
    secureCards?: any[];
}

const STEPS = [
    { id: 1, icon: '🧠', title: 'Stijl & Budget' },
    { id: 2, icon: '🏠', title: 'Slim Huis' },
    { id: 3, icon: '🔗', title: 'Accounts' },
    { id: 4, icon: '☀️', title: 'Proactief' }
] as const;

export const ButlerOnboardingWizard: React.FC<ButlerOnboardingWizardProps> = ({
    connectionId,
    onClose
}) => {
    const [step, setStep] = useState<number>(1);
    const [snapshot, setSnapshot] = useState<FullSettingsSnapshot | null>(null);
    const [selectedProfile, setSelectedProfile] = useState<SituationProfileId>('balanced');
    const [ttsEnabled, setTtsEnabled] = useState<boolean>(true);
    const [monthlyBudget, setMonthlyBudget] = useState<number>(15);
    const [briefingEnabled, setBriefingEnabled] = useState<boolean>(false);
    const [briefingTime, setBriefingTime] = useState<string>('07:30');
    const [briefingWeather, setBriefingWeather] = useState<boolean>(true);
    const [briefingEnergy, setBriefingEnergy] = useState<boolean>(true);
    const [briefingCalendar, setBriefingCalendar] = useState<boolean>(true);
    const [habitSuggestions, setHabitSuggestions] = useState<boolean>(true);
    const [saving, setSaving] = useState<boolean>(false);
    const [saveError, setSaveError] = useState<string | null>(null);

    // Embedded conversational Q&A so users can interrupt at any step to ask Butler!
    const [questionInput, setQuestionInput] = useState<string>('');
    const [askingAI, setAskingAI] = useState<boolean>(false);
    const [qaThread, setQaThread] = useState<WizardChatBubble[]>([]);

    const reloadSnapshot = async () => {
        const snap = await readAllSettingsSnapshot(connectionId);
        setSnapshot(snap);
        setTtsEnabled(Boolean(snap.values.tts_enabled));
        setMonthlyBudget(Number(snap.values.monthly_budget_usd || 15));
        setBriefingEnabled(Boolean(snap.values.briefing_enabled));
        setBriefingTime(String(snap.values.briefing_time || '07:30'));
        setBriefingWeather(Boolean(snap.values.briefing_include_weather));
        setBriefingEnergy(Boolean(snap.values.briefing_include_energy));
        setBriefingCalendar(Boolean(snap.values.briefing_include_calendar));
        setHabitSuggestions(snap.values.proactive_suggestions_opt_in !== false);
        if (['eco', 'balanced', 'proactive', 'vacation', 'quiet'].includes(snap.active_profile)) {
            setSelectedProfile(snap.active_profile as SituationProfileId);
        }
    };

    useEffect(() => {
        reloadSnapshot();
        const onUpdate = () => reloadSnapshot();
        window.addEventListener('butler-settings-updated', onUpdate);
        return () => window.removeEventListener('butler-settings-updated', onUpdate);
    }, [connectionId]);

    const handleSelectProfile = (profileId: SituationProfileId) => {
        setSelectedProfile(profileId);
        const prof = SITUATION_PROFILES.find(p => p.id === profileId);
        if (!prof) return;
        for (const c of prof.changes) {
            if (c.setting_id === 'tts_enabled') setTtsEnabled(Boolean(c.value));
            if (c.setting_id === 'monthly_budget_usd') setMonthlyBudget(Number(c.value));
            if (c.setting_id === 'briefing_enabled') setBriefingEnabled(Boolean(c.value));
            if (c.setting_id === 'briefing_time') setBriefingTime(String(c.value));
            if (c.setting_id === 'briefing_include_weather') setBriefingWeather(Boolean(c.value));
            if (c.setting_id === 'briefing_include_energy') setBriefingEnergy(Boolean(c.value));
            if (c.setting_id === 'briefing_include_calendar') setBriefingCalendar(Boolean(c.value));
        }
    };

    const handleAskButler = async (customQ?: string) => {
        const q = (customQ ?? questionInput).trim();
        if (!q || askingAI) return;
        setQuestionInput('');
        setAskingAI(true);

        const userBubble: WizardChatBubble = {
            id: `u_${Date.now()}`,
            role: 'user',
            text: q
        };
        setQaThread(prev => [...prev, userBubble]);

        try {
            const aiConfig = resolveAIConfig();
            if (aiConfig.apiKey) {
                const res = await runClientReActOrchestrator({
                    apiKey: aiConfig.apiKey,
                    model: aiConfig.model,
                    provider: aiConfig.provider,
                    userMessage: `[Butler Setup-Gids — Stap ${step}/4 (${STEPS[step - 1].title})]: ${q}`,
                    recentHistory: qaThread.slice(-4).map(b => ({ role: b.role, content: b.text })),
                    language: snapshot?.values.language || 'nl-BE',
                    devices: [],
                    connectionId,
                    settingsAssistantMode: true
                });

                const proposals = (res.actions || [])
                    .filter(a => a.type === 'settings_proposal' && a.data)
                    .map(a => a.data as SettingsProposal);
                const secureCards = (res.actions || [])
                    .filter(a => a.type === 'secure_setup_trigger' && a.data)
                    .map(a => a.data);

                setQaThread(prev => [
                    ...prev,
                    {
                        id: `a_${Date.now()}`,
                        role: 'assistant',
                        text: res.text,
                        proposals,
                        secureCards
                    }
                ]);
            } else {
                // Zero-API-key deterministic plain-Dutch catalog answer (onboarding ALWAYS works even before BYOK!)
                const lower = q.toLowerCase();
                const matches = SETTINGS_CATALOG.filter(s =>
                    s.label.toLowerCase().includes(lower) ||
                    s.plainExplanation.toLowerCase().includes(lower) ||
                    s.keywords.some(k => lower.includes(k))
                ).slice(0, 3);

                const answer =
                    matches.length > 0
                        ? matches
                              .map(m => `**${m.label}**\n${m.plainExplanation}\n💶 ${m.costImpact}`)
                              .join('\n\n')
                        : 'Je hebt nog geen eigen AI-sleutel ingevuld — vul die veilig in via de knop "🔑 Vul API-sleutel veilig in" zodat ik vrij met je kan meedenken. Zonder sleutel kun je alvast alle schakelaars en profielen in deze 4 stappen aanklikken!';

                const needsKeyCard = matches.length === 0
                    ? [
                          {
                              target: 'byok_api_keys' as SecureSetupTarget,
                              icon: SECURE_SETUP_TARGETS.byok_api_keys.icon,
                              title: SECURE_SETUP_TARGETS.byok_api_keys.title,
                              button_label: SECURE_SETUP_TARGETS.byok_api_keys.buttonLabel,
                              explanation: SECURE_SETUP_TARGETS.byok_api_keys.plainExplanation,
                              security_note: SECURE_SETUP_TARGETS.byok_api_keys.securityNote
                          }
                      ]
                    : [];

                setQaThread(prev => [
                    ...prev,
                    {
                        id: `a_${Date.now()}`,
                        role: 'assistant',
                        text: answer,
                        secureCards: needsKeyCard
                    }
                ]);
            }
        } catch (err: any) {
            setQaThread(prev => [
                ...prev,
                {
                    id: `a_${Date.now()}`,
                    role: 'assistant',
                    text: `⚠️ Kon even geen antwoord ophalen: ${err?.message || 'netwerkfout'}. Je kunt gewoon verder met de keuzeknoppen hierboven.`
                }
            ]);
        } finally {
            setAskingAI(false);
        }
    };

    const handleFinish = async () => {
        setSaving(true);
        setSaveError(null);

        const prof = SITUATION_PROFILES.find(p => p.id === selectedProfile);
        const mergedMap = new Map<string, any>();
        for (const c of prof?.changes || []) {
            mergedMap.set(c.setting_id, c.value);
        }
        mergedMap.set('tts_enabled', ttsEnabled);
        mergedMap.set('monthly_budget_usd', monthlyBudget);
        mergedMap.set('daily_budget_usd', Math.max(0.5, Number((monthlyBudget / 6).toFixed(2))));
        mergedMap.set('briefing_enabled', briefingEnabled);
        mergedMap.set('briefing_time', briefingTime);
        mergedMap.set('briefing_include_weather', briefingWeather);
        mergedMap.set('briefing_include_energy', briefingEnergy);
        mergedMap.set('briefing_include_calendar', briefingCalendar);
        mergedMap.set('proactive_suggestions_opt_in', habitSuggestions);

        const finalChanges = Array.from(mergedMap.entries()).map(([setting_id, value]) => ({
            setting_id,
            value
        }));

        const res = await applyConfirmedSettingsChanges(finalChanges, {
            source: 'onboarding',
            summary: `Butler Setup-Gids (${prof?.name || selectedProfile})`,
            profileId: selectedProfile,
            connectionId
        });

        setSaving(false);
        if (!res.success) {
            setSaveError(res.error || 'Opslaan mislukt.');
            return;
        }

        await markOnboardingCompleted(true);
        onClose();
    };

    const handleSkip = async () => {
        await markOnboardingCompleted(true);
        onClose();
    };

    const quickStepQuestions: Record<number, string[]> = {
        1: ['Wat is het verschil tussen Zuinig en Gebalanceerd?', 'Hoe werkt de maandlimiet?'],
        2: ['Heb ik Home Assistant per se nodig?', 'Is mijn HA-token veilig?'],
        3: ['Waarom zou ik Google Workspace koppelen?', 'Blijven Google en Spotify permanent verbonden?'],
        4: ['Wat kost de ochtendbriefing ongeveer per maand?', 'Wat zijn slimme gewoonte-suggesties?']
    };

    return (
        <div
            className="modal-overlay"
            style={{ zIndex: 6000, padding: '12px' }}
            onClick={(e) => {
                if (e.target === e.currentTarget) handleSkip();
            }}
        >
            <div
                className="modal-content"
                onClick={e => e.stopPropagation()}
                style={{
                    maxWidth: '520px',
                    width: '100%',
                    maxHeight: '90vh',
                    overflowY: 'auto',
                    padding: '18px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '14px'
                }}
            >
                {/* Header */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px' }}>
                    <div>
                        <div style={{ fontSize: '1.1rem', fontWeight: 800, color: 'var(--text-primary, #f8fafc)' }}>
                            ✨ Stel Butler in op jouw maat
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary, #94a3b8)', marginTop: '2px' }}>
                            In 4 korte stapjes klaar — je kunt onderweg altijd vragen stellen aan Butler.
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={handleSkip}
                        style={{
                            background: 'transparent',
                            border: '1px solid rgba(255,255,255,0.14)',
                            color: '#94a3b8',
                            borderRadius: '8px',
                            padding: '5px 9px',
                            fontSize: '0.72rem',
                            cursor: 'pointer',
                            whiteSpace: 'nowrap'
                        }}
                    >
                        Overslaan
                    </button>
                </div>

                {/* Progress Stepper */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '6px' }}>
                    {STEPS.map(s => {
                        const active = step === s.id;
                        const done = step > s.id;
                        return (
                            <button
                                key={s.id}
                                type="button"
                                onClick={() => setStep(s.id)}
                                style={{
                                    padding: '7px 6px',
                                    borderRadius: '10px',
                                    border: active
                                        ? '1px solid rgba(99, 102, 241, 0.7)'
                                        : done
                                            ? '1px solid rgba(16, 185, 129, 0.4)'
                                            : '1px solid rgba(255,255,255,0.08)',
                                    background: active
                                        ? 'rgba(99, 102, 241, 0.22)'
                                        : done
                                            ? 'rgba(16, 185, 129, 0.12)'
                                            : 'rgba(255,255,255,0.03)',
                                    color: active ? '#e0e7ff' : done ? '#6ee7b7' : '#94a3b8',
                                    fontSize: '0.72rem',
                                    fontWeight: active ? 700 : 600,
                                    cursor: 'pointer',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    alignItems: 'center',
                                    gap: '2px'
                                }}
                            >
                                <span>{done ? '✅' : s.icon}</span>
                                <span>{s.title}</span>
                            </button>
                        );
                    })}
                </div>

                {/* STEP 1: Style & Budget */}
                {step === 1 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                        <div style={{ fontSize: '0.84rem', color: '#e2e8f0', lineHeight: 1.45 }}>
                            Kies hoe Butler zich standaard gedraagt. Je kunt dit later altijd met één zin aanpassen (*"Zet Butler in vakantiemodus"*).
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                            {SITUATION_PROFILES.filter(p => ['eco', 'balanced', 'proactive', 'quiet'].includes(p.id)).map(p => {
                                const isSel = selectedProfile === p.id;
                                return (
                                    <button
                                        key={p.id}
                                        type="button"
                                        onClick={() => handleSelectProfile(p.id)}
                                        style={{
                                            textAlign: 'left',
                                            padding: '11px 12px',
                                            borderRadius: '11px',
                                            border: isSel ? '1.5px solid #6366f1' : '1px solid rgba(255,255,255,0.1)',
                                            background: isSel ? 'rgba(99, 102, 241, 0.18)' : 'rgba(255,255,255,0.03)',
                                            cursor: 'pointer',
                                            display: 'flex',
                                            flexDirection: 'column',
                                            gap: '3px'
                                        }}
                                    >
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                            <span style={{ fontSize: '0.86rem', fontWeight: 700, color: '#f8fafc' }}>
                                                {p.icon} {p.name}
                                            </span>
                                            {isSel && <span style={{ fontSize: '0.72rem', color: '#a5b4fc', fontWeight: 700 }}>Gekozen</span>}
                                        </div>
                                        <span style={{ fontSize: '0.75rem', color: '#cbd5e1' }}>{p.shortDescription}</span>
                                        <span style={{ fontSize: '0.7rem', color: '#fde68a' }}>💶 {p.estimatedCostNote}</span>
                                    </button>
                                );
                            })}
                        </div>

                        <div
                            style={{
                                padding: '11px 12px',
                                borderRadius: '11px',
                                background: 'rgba(255,255,255,0.03)',
                                border: '1px solid rgba(255,255,255,0.09)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '10px'
                            }}
                        >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <div>
                                    <div style={{ fontSize: '0.82rem', fontWeight: 600, color: '#f1f5f9' }}>🗣️ Antwoorden hardop voorlezen</div>
                                    <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Zet uit als je liever stil leest.</div>
                                </div>
                                <label className="toggle-switch">
                                    <input type="checkbox" checked={ttsEnabled} onChange={e => setTtsEnabled(e.target.checked)} />
                                    <span className="toggle-slider" />
                                </label>
                            </div>

                            <div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', fontWeight: 600, color: '#f1f5f9', marginBottom: '4px' }}>
                                    <span>💰 Maandlimiet (Guardrail)</span>
                                    <span style={{ color: '#a5b4fc' }}>€{monthlyBudget} / maand</span>
                                </div>
                                <input
                                    type="range"
                                    min={2}
                                    max={100}
                                    step={1}
                                    value={monthlyBudget}
                                    onChange={e => setMonthlyBudget(Number(e.target.value))}
                                    style={{ width: '100%' }}
                                />
                                <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                                    Beschermt je tegen onverwacht hoog verbruik. Je kunt dit op elk moment aanpassen.
                                </div>
                            </div>

                            {!snapshot?.connections_status.gemini_api_key_configured &&
                                !snapshot?.connections_status.openrouter_api_key_configured && (
                                    <button
                                        type="button"
                                        onClick={() => triggerSecureSetupUI('byok_api_keys')}
                                        style={{
                                            padding: '8px 12px',
                                            borderRadius: '9px',
                                            border: '1px solid rgba(16, 185, 129, 0.4)',
                                            background: 'rgba(16, 185, 129, 0.14)',
                                            color: '#6ee7b7',
                                            fontSize: '0.78rem',
                                            fontWeight: 700,
                                            cursor: 'pointer'
                                        }}
                                    >
                                        🔑 Optioneel: eigen Gemini / OpenRouter sleutel veilig invullen
                                    </button>
                                )}
                        </div>
                    </div>
                )}

                {/* STEP 2: Smart Home */}
                {step === 2 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                        <div style={{ fontSize: '0.84rem', color: '#e2e8f0', lineHeight: 1.45 }}>
                            Koppel je Home Assistant zodat Butler lampen, verwarming, camera's, energieprijzen en automatiseringen direct voor je kan besturen.
                        </div>
                        <div
                            style={{
                                padding: '13px',
                                borderRadius: '12px',
                                background: snapshot?.connections_status.home_assistant_connected
                                    ? 'rgba(16, 185, 129, 0.12)'
                                    : 'rgba(255,255,255,0.04)',
                                border: snapshot?.connections_status.home_assistant_connected
                                    ? '1px solid rgba(16, 185, 129, 0.4)'
                                    : '1px solid rgba(255,255,255,0.1)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '8px'
                            }}
                        >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <span style={{ fontWeight: 700, fontSize: '0.88rem', color: '#f8fafc' }}>🏠 Home Assistant</span>
                                <span
                                    style={{
                                        fontSize: '0.72rem',
                                        fontWeight: 700,
                                        color: snapshot?.connections_status.home_assistant_connected ? '#6ee7b7' : '#fbbf24'
                                    }}
                                >
                                    {snapshot?.connections_status.home_assistant_connected
                                        ? `🟢 Verbonden (${snapshot.connections_status.home_assistant_name || 'Actief'})`
                                        : 'Niet gekoppeld (optioneel)'}
                                </span>
                            </div>
                            <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                                🛡️ Je URL en Long-Lived Access Token worden via het beveiligde verbindingsvenster opgeslagen — nooit in de AI-chat.
                            </div>
                            <button
                                type="button"
                                onClick={() => triggerSecureSetupUI('home_assistant_setup')}
                                style={{
                                    padding: '9px 12px',
                                    borderRadius: '9px',
                                    border: 'none',
                                    background: 'linear-gradient(135deg, #6366f1, #4f46e5)',
                                    color: '#ffffff',
                                    fontSize: '0.8rem',
                                    fontWeight: 700,
                                    cursor: 'pointer'
                                }}
                            >
                                {snapshot?.connections_status.home_assistant_connected
                                    ? '⚙️ Extra Home Assistant toevoegen'
                                    : '🏠 Home Assistant nu veilig koppelen'}
                            </button>
                        </div>
                    </div>
                )}

                {/* STEP 3: Accounts (Google & Spotify) */}
                {step === 3 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        <div style={{ fontSize: '0.84rem', color: '#e2e8f0', lineHeight: 1.45 }}>
                            Koppel je persoonlijke accounts eenmalig. Daarna blijven ze permanent verbonden (ook na app-updates) via automatische token-vernieuwing.
                        </div>

                        {/* Google */}
                        <div
                            style={{
                                padding: '12px',
                                borderRadius: '12px',
                                background: 'rgba(255,255,255,0.04)',
                                border: '1px solid rgba(255,255,255,0.1)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '7px'
                            }}
                        >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <span style={{ fontWeight: 700, fontSize: '0.86rem', color: '#f8fafc' }}>📅 Google Workspace</span>
                                <span style={{ fontSize: '0.72rem', fontWeight: 700, color: snapshot?.connections_status.google_connected ? '#6ee7b7' : '#94a3b8' }}>
                                    {snapshot?.connections_status.google_connected ? '🟢 Verbonden' : 'Niet gekoppeld'}
                                </span>
                            </div>
                            <div style={{ fontSize: '0.74rem', color: '#cbd5e1' }}>
                                Agenda, Gmail zoeken/opstellen, Taken, Google Docs & Sheets.
                            </div>
                            <button
                                type="button"
                                onClick={() => triggerSecureSetupUI('google_oauth')}
                                style={{
                                    padding: '8px 12px',
                                    borderRadius: '9px',
                                    border: '1px solid rgba(99, 102, 241, 0.45)',
                                    background: 'rgba(99, 102, 241, 0.16)',
                                    color: '#e0e7ff',
                                    fontSize: '0.78rem',
                                    fontWeight: 700,
                                    cursor: 'pointer'
                                }}
                            >
                                {snapshot?.connections_status.google_connected ? '↻ Beheer Google koppeling' : '🔗 Koppel Google veilig'}
                            </button>
                        </div>

                        {/* Spotify */}
                        <div
                            style={{
                                padding: '12px',
                                borderRadius: '12px',
                                background: 'rgba(255,255,255,0.04)',
                                border: '1px solid rgba(255,255,255,0.1)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '7px'
                            }}
                        >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <span style={{ fontWeight: 700, fontSize: '0.86rem', color: '#f8fafc' }}>🎵 Spotify</span>
                                <span style={{ fontSize: '0.72rem', fontWeight: 700, color: snapshot?.connections_status.spotify_connected ? '#6ee7b7' : '#94a3b8' }}>
                                    {snapshot?.connections_status.spotify_connected ? '🟢 Verbonden' : 'Niet gekoppeld'}
                                </span>
                            </div>
                            <div style={{ fontSize: '0.74rem', color: '#cbd5e1' }}>
                                Start muziek, playlists en bedien je Spotify-apparaten met je stem.
                            </div>
                            <button
                                type="button"
                                onClick={() => triggerSecureSetupUI('spotify_oauth')}
                                style={{
                                    padding: '8px 12px',
                                    borderRadius: '9px',
                                    border: '1px solid rgba(29, 185, 84, 0.45)',
                                    background: 'rgba(29, 185, 84, 0.14)',
                                    color: '#86efac',
                                    fontSize: '0.78rem',
                                    fontWeight: 700,
                                    cursor: 'pointer'
                                }}
                            >
                                {snapshot?.connections_status.spotify_connected ? '↻ Beheer Spotify koppeling' : '🎵 Koppel Spotify veilig'}
                            </button>
                        </div>
                    </div>
                )}

                {/* STEP 4: Proactive & Rhythm */}
                {step === 4 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        <div style={{ fontSize: '0.84rem', color: '#e2e8f0', lineHeight: 1.45 }}>
                            Bepaal hoe actief Butler met je meedenkt.
                        </div>

                        <div
                            style={{
                                padding: '12px',
                                borderRadius: '12px',
                                background: 'rgba(255,255,255,0.04)',
                                border: '1px solid rgba(255,255,255,0.1)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '10px'
                            }}
                        >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <div>
                                    <div style={{ fontSize: '0.84rem', fontWeight: 700, color: '#f8fafc' }}>☀️ Automatische Ochtendbriefing</div>
                                    <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Korte dagstart (~€0,01–€0,03/dag)</div>
                                </div>
                                <label className="toggle-switch">
                                    <input type="checkbox" checked={briefingEnabled} onChange={e => setBriefingEnabled(e.target.checked)} />
                                    <span className="toggle-slider" />
                                </label>
                            </div>

                            {briefingEnabled && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '4px', borderTop: '1px solid rgba(255,255,255,0.07)' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                        <span style={{ fontSize: '0.8rem', color: '#e2e8f0' }}>⏰ Tijdstip</span>
                                        <input
                                            type="time"
                                            value={briefingTime}
                                            onChange={e => setBriefingTime(e.target.value)}
                                            style={{
                                                padding: '5px 8px',
                                                borderRadius: '8px',
                                                border: '1px solid rgba(255,255,255,0.18)',
                                                background: 'rgba(15, 23, 42, 0.8)',
                                                color: '#ffffff',
                                                fontSize: '0.82rem'
                                            }}
                                        />
                                    </div>
                                    <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.78rem', color: '#cbd5e1' }}>
                                        <span>🌦️ Weersverwachting meenemen</span>
                                        <input type="checkbox" checked={briefingWeather} onChange={e => setBriefingWeather(e.target.checked)} />
                                    </label>
                                    <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.78rem', color: '#cbd5e1' }}>
                                        <span>⚡ Dynamische stroomprijzen meenemen</span>
                                        <input type="checkbox" checked={briefingEnergy} onChange={e => setBriefingEnergy(e.target.checked)} />
                                    </label>
                                    <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.78rem', color: '#cbd5e1' }}>
                                        <span>📅 Google Agenda meenemen</span>
                                        <input type="checkbox" checked={briefingCalendar} onChange={e => setBriefingCalendar(e.target.checked)} />
                                    </label>
                                </div>
                            )}
                        </div>

                        <div
                            style={{
                                padding: '12px',
                                borderRadius: '12px',
                                background: 'rgba(99, 102, 241, 0.1)',
                                border: '1px solid rgba(99, 102, 241, 0.3)',
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: '10px'
                            }}
                        >
                            <div>
                                <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#e0e7ff' }}>💡 Slimme gewoonte-suggesties</div>
                                <div style={{ fontSize: '0.72rem', color: '#cbd5e1', lineHeight: 1.35 }}>
                                    Als je meerdere ochtenden hetzelfde vraagt, stelt Butler eenmalig voor om dat voor je te automatiseren (€0 extra).
                                </div>
                            </div>
                            <label className="toggle-switch">
                                <input type="checkbox" checked={habitSuggestions} onChange={e => setHabitSuggestions(e.target.checked)} />
                                <span className="toggle-slider" />
                            </label>
                        </div>
                    </div>
                )}

                {/* Embedded Conversational Q&A Box ("Stel eerst een vraag aan Butler") */}
                <div
                    style={{
                        padding: '11px 12px',
                        borderRadius: '12px',
                        background: 'rgba(15, 23, 42, 0.65)',
                        border: '1px solid rgba(148, 163, 184, 0.2)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px'
                    }}
                >
                    <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#a5b4fc' }}>
                        💬 Twijfel je ergens over? Vraag het Butler direct:
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                        {(quickStepQuestions[step] || []).map(q => (
                            <button
                                key={q}
                                type="button"
                                disabled={askingAI}
                                onClick={() => handleAskButler(q)}
                                style={{
                                    padding: '4px 8px',
                                    borderRadius: '999px',
                                    border: '1px solid rgba(129, 140, 248, 0.32)',
                                    background: 'rgba(99, 102, 241, 0.12)',
                                    color: '#c7d2fe',
                                    fontSize: '0.7rem',
                                    cursor: 'pointer'
                                }}
                            >
                                {q}
                            </button>
                        ))}
                    </div>

                    {qaThread.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '210px', overflowY: 'auto', paddingRight: '2px' }}>
                            {qaThread.map(b => (
                                <div key={b.id} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                    <div
                                        style={{
                                            alignSelf: b.role === 'user' ? 'flex-end' : 'flex-start',
                                            background: b.role === 'user' ? 'rgba(99, 102, 241, 0.28)' : 'rgba(255, 255, 255, 0.06)',
                                            color: '#f1f5f9',
                                            padding: '7px 10px',
                                            borderRadius: '10px',
                                            fontSize: '0.77rem',
                                            lineHeight: 1.45,
                                            whiteSpace: 'pre-wrap',
                                            maxWidth: '94%'
                                        }}
                                    >
                                        {b.text}
                                    </div>
                                    {b.proposals?.map(prop => (
                                        <SettingsProposalCard
                                            key={prop.proposal_id}
                                            proposal={prop}
                                            connectionId={connectionId}
                                            onApplied={() => reloadSnapshot()}
                                        />
                                    ))}
                                    {b.secureCards?.map((sc, idx) => (
                                        <SecureSetupCard key={idx} data={sc} />
                                    ))}
                                </div>
                            ))}
                        </div>
                    )}

                    <form
                        onSubmit={e => {
                            e.preventDefault();
                            handleAskButler();
                        }}
                        style={{ display: 'flex', gap: '6px' }}
                    >
                        <input
                            type="text"
                            value={questionInput}
                            onChange={e => setQuestionInput(e.target.value)}
                            placeholder="Stel een vraag over deze instellingen..."
                            style={{
                                flex: 1,
                                padding: '7px 10px',
                                borderRadius: '8px',
                                border: '1px solid rgba(255,255,255,0.14)',
                                background: 'rgba(255,255,255,0.04)',
                                color: '#ffffff',
                                fontSize: '0.78rem'
                            }}
                        />
                        <button
                            type="submit"
                            disabled={askingAI || !questionInput.trim()}
                            style={{
                                padding: '7px 12px',
                                borderRadius: '8px',
                                border: 'none',
                                background: '#6366f1',
                                color: '#ffffff',
                                fontSize: '0.76rem',
                                fontWeight: 700,
                                cursor: 'pointer'
                            }}
                        >
                            {askingAI ? '...' : 'Vraag'}
                        </button>
                    </form>
                </div>

                {saveError && (
                    <div style={{ fontSize: '0.76rem', color: '#f87171' }}>❌ {saveError}</div>
                )}

                {/* Navigation Footer */}
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', marginTop: '2px' }}>
                    {step > 1 ? (
                        <button
                            type="button"
                            onClick={() => setStep(s => s - 1)}
                            style={{
                                padding: '10px 14px',
                                borderRadius: '10px',
                                border: '1px solid rgba(255,255,255,0.15)',
                                background: 'transparent',
                                color: '#e2e8f0',
                                fontSize: '0.82rem',
                                fontWeight: 600,
                                cursor: 'pointer'
                            }}
                        >
                            ⬅ Vorige
                        </button>
                    ) : (
                        <div />
                    )}

                    {step < 4 ? (
                        <button
                            type="button"
                            onClick={() => setStep(s => s + 1)}
                            style={{
                                flex: 1,
                                maxWidth: '220px',
                                padding: '10px 16px',
                                borderRadius: '10px',
                                border: 'none',
                                background: 'linear-gradient(135deg, #6366f1, #4f46e5)',
                                color: '#ffffff',
                                fontSize: '0.84rem',
                                fontWeight: 700,
                                cursor: 'pointer'
                            }}
                        >
                            Volgende stap ➡
                        </button>
                    ) : (
                        <button
                            type="button"
                            disabled={saving}
                            onClick={handleFinish}
                            style={{
                                flex: 1,
                                maxWidth: '260px',
                                padding: '10px 16px',
                                borderRadius: '10px',
                                border: 'none',
                                background: 'linear-gradient(135deg, #10b981, #059669)',
                                color: '#ffffff',
                                fontSize: '0.84rem',
                                fontWeight: 700,
                                cursor: 'pointer'
                            }}
                        >
                            {saving ? '⏳ Opslaan...' : '🚀 Opslaan & Starten'}
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
};
