import React, { useEffect, useState } from 'react';
import {
    SetupSuggestionRecord,
    refreshAndFetchPendingSetupSuggestions,
    acceptSetupSuggestion,
    dismissSetupSuggestion
} from '../lib/services/setupSuggestionEngine';
import { triggerAskButlerAboutSetting } from '../lib/services/settingsBridge';

interface SetupSuggestionBannerProps {
    connectionId?: string;
}

export const SetupSuggestionBanner: React.FC<SetupSuggestionBannerProps> = ({ connectionId }) => {
    const [suggestions, setSuggestions] = useState<SetupSuggestionRecord[]>([]);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [acceptedNotice, setAcceptedNotice] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            const list = await refreshAndFetchPendingSetupSuggestions(connectionId);
            if (!cancelled) setSuggestions(list);
        };
        // Slight delay so initial dashboard/chat paint stays instant
        const timer = setTimeout(load, 1800);
        const onSettingsUpdate = () => load();
        window.addEventListener('butler-settings-updated', onSettingsUpdate);
        return () => {
            cancelled = true;
            clearTimeout(timer);
            window.removeEventListener('butler-settings-updated', onSettingsUpdate);
        };
    }, [connectionId]);

    if (acceptedNotice) {
        return (
            <div
                style={{
                    margin: '0 12px 8px 12px',
                    padding: '8px 12px',
                    borderRadius: '10px',
                    background: 'rgba(16, 185, 129, 0.14)',
                    border: '1px solid rgba(16, 185, 129, 0.35)',
                    color: '#6ee7b7',
                    fontSize: '0.76rem',
                    fontWeight: 600,
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '8px'
                }}
            >
                <span>✅ {acceptedNotice}</span>
                <button
                    type="button"
                    onClick={() => setAcceptedNotice(null)}
                    style={{ background: 'none', border: 'none', color: '#6ee7b7', cursor: 'pointer', fontSize: '0.85rem' }}
                >
                    ✕
                </button>
            </div>
        );
    }

    const active = suggestions[0];
    if (!active) return null;

    const handleAccept = async () => {
        setBusyId(active.id);
        const res = await acceptSetupSuggestion(active, connectionId);
        setBusyId(null);
        if (res.success) {
            setSuggestions(prev => prev.filter(s => s.id !== active.id));
            setAcceptedNotice(`Ingesteld: ${active.title}`);
            setTimeout(() => setAcceptedNotice(null), 5000);
        }
    };

    const handleDismiss = async () => {
        setBusyId(active.id);
        await dismissSetupSuggestion(active);
        setBusyId(null);
        setSuggestions(prev => prev.filter(s => s.id !== active.id));
    };

    const handleAskExplain = () => {
        triggerAskButlerAboutSetting(
            `Leg me meer uit over jouw suggestie "${active.title}" (${active.rationale}). Wat houdt dit precies in en wat kost het?`,
            true
        );
    };

    return (
        <div
            style={{
                margin: '0 12px 8px 12px',
                padding: '10px 12px',
                borderRadius: '12px',
                background: 'linear-gradient(135deg, rgba(99, 102, 241, 0.15), rgba(16, 185, 129, 0.08))',
                border: '1px solid rgba(129, 140, 248, 0.35)',
                display: 'flex',
                flexDirection: 'column',
                gap: '7px'
            }}
        >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#e0e7ff', lineHeight: 1.3 }}>
                    💡 Butler Tip: {active.title}
                </div>
                <button
                    type="button"
                    disabled={busyId === active.id}
                    onClick={handleDismiss}
                    title="Niet meer vragen"
                    style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: '0.9rem', padding: 0 }}
                >
                    ✕
                </button>
            </div>

            <div style={{ fontSize: '0.74rem', color: '#cbd5e1', lineHeight: 1.4 }}>
                {active.rationale}
            </div>

            {active.estimated_cost_note && (
                <div style={{ fontSize: '0.7rem', color: '#fde68a' }}>
                    💶 {active.estimated_cost_note}
                </div>
            )}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '2px' }}>
                <button
                    type="button"
                    disabled={busyId === active.id}
                    onClick={handleAccept}
                    style={{
                        padding: '6px 11px',
                        borderRadius: '8px',
                        border: 'none',
                        background: 'linear-gradient(135deg, #6366f1, #4f46e5)',
                        color: '#ffffff',
                        fontSize: '0.74rem',
                        fontWeight: 700,
                        cursor: 'pointer'
                    }}
                >
                    {busyId === active.id ? 'Bezig...' : active.secure_setup_target ? '🔗 Nu koppelen' : '✅ Ja, zet aan'}
                </button>
                <button
                    type="button"
                    disabled={busyId === active.id}
                    onClick={handleAskExplain}
                    style={{
                        padding: '6px 10px',
                        borderRadius: '8px',
                        border: '1px solid rgba(129, 140, 248, 0.35)',
                        background: 'rgba(99, 102, 241, 0.12)',
                        color: '#c7d2fe',
                        fontSize: '0.74rem',
                        fontWeight: 600,
                        cursor: 'pointer'
                    }}
                >
                    💬 Leg eerst uit
                </button>
                <button
                    type="button"
                    disabled={busyId === active.id}
                    onClick={handleDismiss}
                    style={{
                        padding: '6px 10px',
                        borderRadius: '8px',
                        border: '1px solid rgba(255,255,255,0.12)',
                        background: 'transparent',
                        color: '#94a3b8',
                        fontSize: '0.72rem',
                        cursor: 'pointer',
                        marginLeft: 'auto'
                    }}
                >
                    Nee, niet meer vragen
                </button>
            </div>
        </div>
    );
};
