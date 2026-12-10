import React, { useState } from 'react';
import {
    SettingsProposal,
    AppliedUndoRecord,
    applyConfirmedSettingsChanges,
    undoSettingsChange,
    triggerSecureSetupUI
} from '../lib/services/settingsBridge';
import { SecureSetupTarget } from '../lib/services/settingsCatalog';

interface SettingsProposalCardProps {
    proposal: SettingsProposal;
    connectionId?: string;
    onApplied?: (record: AppliedUndoRecord) => void;
    onAskMore?: (question: string) => void;
}

export const SettingsProposalCard: React.FC<SettingsProposalCardProps> = ({
    proposal,
    connectionId,
    onApplied,
    onAskMore
}) => {
    const [status, setStatus] = useState<'pending' | 'applying' | 'applied' | 'cancelled' | 'undone'>('pending');
    const [undoRecord, setUndoRecord] = useState<AppliedUndoRecord | null>(null);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [expandedDetails, setExpandedDetails] = useState(false);

    const handleApply = async () => {
        if (status !== 'pending') return;
        setStatus('applying');
        setErrorMsg(null);

        const res = await applyConfirmedSettingsChanges(
            proposal.changes.map(c => ({ setting_id: c.setting_id, value: c.new_value })),
            {
                source: proposal.source || 'chat',
                summary: proposal.title,
                profileId: proposal.profile_id,
                connectionId
            }
        );

        if (res.success && res.undoRecord) {
            setUndoRecord(res.undoRecord);
            setStatus('applied');
            onApplied?.(res.undoRecord);
        } else {
            setStatus('pending');
            setErrorMsg(res.error || 'Kon instellingen niet opslaan.');
        }
    };

    const handleUndo = async () => {
        if (!undoRecord) return;
        setStatus('applying');
        setErrorMsg(null);
        const res = await undoSettingsChange(undoRecord);
        if (res.success) {
            setStatus('undone');
        } else {
            setStatus('applied');
            setErrorMsg(res.error || 'Ongedaan maken mislukt.');
        }
    };

    const borderColor =
        status === 'applied'
            ? 'rgba(16, 185, 129, 0.45)'
            : status === 'cancelled' || status === 'undone'
                ? 'rgba(148, 163, 184, 0.25)'
                : 'rgba(99, 102, 241, 0.45)';

    return (
        <div
            className="chat-widget-card"
            style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                padding: '13px 14px',
                borderRadius: '14px',
                background:
                    status === 'applied'
                        ? 'linear-gradient(145deg, rgba(16, 185, 129, 0.14), rgba(15, 23, 42, 0.9))'
                        : 'linear-gradient(145deg, rgba(99, 102, 241, 0.16), rgba(15, 23, 42, 0.92))',
                border: `1px solid ${borderColor}`,
                boxShadow: '0 4px 18px rgba(0, 0, 0, 0.24)'
            }}
        >
            {/* Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                    <span style={{ fontSize: '1.15rem', lineHeight: 1 }}>
                        {proposal.profile_icon || (status === 'applied' ? '✅' : '⚙️')}
                    </span>
                    <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#f8fafc' }}>
                            {proposal.title}
                        </div>
                        {proposal.summary && (
                            <div style={{ fontSize: '0.74rem', color: '#cbd5e1', marginTop: '2px', lineHeight: 1.35 }}>
                                {proposal.summary}
                            </div>
                        )}
                    </div>
                </div>
                <span
                    style={{
                        fontSize: '0.67rem',
                        fontWeight: 700,
                        padding: '3px 8px',
                        borderRadius: '999px',
                        whiteSpace: 'nowrap',
                        background:
                            status === 'applied'
                                ? 'rgba(16, 185, 129, 0.22)'
                                : status === 'cancelled' || status === 'undone'
                                    ? 'rgba(148, 163, 184, 0.2)'
                                    : 'rgba(99, 102, 241, 0.25)',
                        color:
                            status === 'applied'
                                ? '#6ee7b7'
                                : status === 'cancelled' || status === 'undone'
                                    ? '#cbd5e1'
                                    : '#c7d2fe'
                    }}
                >
                    {status === 'applied'
                        ? 'Toegepast'
                        : status === 'cancelled'
                            ? 'Geannuleerd'
                            : status === 'undone'
                                ? 'Ongedaan gemaakt'
                                : `${proposal.changes.length} wijziging${proposal.changes.length === 1 ? '' : 'en'}`}
                </span>
            </div>

            {/* Diff list (Oud -> Nieuw) */}
            <div
                style={{
                    display: 'flex',
                    flexDirection: 'column',
                    borderRadius: '10px',
                    background: 'rgba(255, 255, 255, 0.035)',
                    border: '1px solid rgba(255, 255, 255, 0.08)',
                    overflow: 'hidden'
                }}
            >
                {proposal.changes.map((c, idx) => (
                    <div
                        key={c.setting_id}
                        style={{
                            padding: '8px 10px',
                            borderBottom: idx < proposal.changes.length - 1 ? '1px solid rgba(255,255,255,0.06)' : 'none',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '4px'
                        }}
                    >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#f1f5f9' }}>
                                {c.label}
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem' }}>
                                <span style={{ color: '#94a3b8', textDecoration: 'line-through' }}>
                                    {c.old_display}
                                </span>
                                <span style={{ color: '#818cf8', fontWeight: 700 }}>→</span>
                                <span
                                    style={{
                                        fontWeight: 700,
                                        color: status === 'applied' ? '#6ee7b7' : '#a5b4fc',
                                        background: 'rgba(99, 102, 241, 0.14)',
                                        padding: '2px 7px',
                                        borderRadius: '6px'
                                    }}
                                >
                                    {c.new_display}
                                </span>
                            </div>
                        </div>

                        {expandedDetails && (
                            <div style={{ fontSize: '0.72rem', color: '#94a3b8', lineHeight: 1.4 }}>
                                <div>{c.plain_explanation}</div>
                                <div style={{ color: '#fde68a', marginTop: '2px' }}>💶 {c.cost_impact}</div>
                            </div>
                        )}
                    </div>
                ))}
            </div>

            {/* Honest Cost Impact Note */}
            {proposal.estimated_cost_note && (
                <div
                    style={{
                        fontSize: '0.74rem',
                        color: '#fde68a',
                        background: 'rgba(245, 158, 11, 0.1)',
                        border: '1px solid rgba(245, 158, 11, 0.25)',
                        padding: '6px 9px',
                        borderRadius: '8px'
                    }}
                >
                    💶 Kostenimpact: {proposal.estimated_cost_note}
                </div>
            )}

            {/* Prerequisite Warnings */}
            {Array.isArray(proposal.warnings) && proposal.warnings.length > 0 && (
                <div
                    style={{
                        fontSize: '0.73rem',
                        color: '#fbbf24',
                        background: 'rgba(245, 158, 11, 0.08)',
                        padding: '6px 9px',
                        borderRadius: '8px'
                    }}
                >
                    {proposal.warnings.map((w, i) => (
                        <div key={i}>⚠️ {w}</div>
                    ))}
                </div>
            )}

            {errorMsg && (
                <div style={{ fontSize: '0.74rem', color: '#f87171' }}>
                    ❌ {errorMsg}
                </div>
            )}

            {/* Action Buttons */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                {status === 'pending' && (
                    <>
                        <button
                            type="button"
                            onClick={handleApply}
                            style={{
                                flex: 1,
                                minWidth: '120px',
                                padding: '8px 12px',
                                borderRadius: '9px',
                                border: 'none',
                                background: 'linear-gradient(135deg, #6366f1, #4f46e5)',
                                color: '#ffffff',
                                fontSize: '0.8rem',
                                fontWeight: 700,
                                cursor: 'pointer'
                            }}
                        >
                            ✅ Toepassen
                        </button>
                        <button
                            type="button"
                            onClick={() => setStatus('cancelled')}
                            style={{
                                padding: '8px 12px',
                                borderRadius: '9px',
                                border: '1px solid rgba(255, 255, 255, 0.15)',
                                background: 'rgba(255, 255, 255, 0.05)',
                                color: '#cbd5e1',
                                fontSize: '0.78rem',
                                fontWeight: 600,
                                cursor: 'pointer'
                            }}
                        >
                            Annuleren
                        </button>
                    </>
                )}

                {status === 'applying' && (
                    <div style={{ fontSize: '0.78rem', color: '#a5b4fc', fontWeight: 600 }}>
                        ⏳ Instellingen opslaan...
                    </div>
                )}

                {status === 'applied' && undoRecord && (
                    <button
                        type="button"
                        onClick={handleUndo}
                        style={{
                            padding: '7px 12px',
                            borderRadius: '9px',
                            border: '1px solid rgba(251, 191, 36, 0.4)',
                            background: 'rgba(245, 158, 11, 0.14)',
                            color: '#fde68a',
                            fontSize: '0.76rem',
                            fontWeight: 700,
                            cursor: 'pointer'
                        }}
                    >
                        ↩️ Ongedaan maken
                    </button>
                )}

                <button
                    type="button"
                    onClick={() => setExpandedDetails(v => !v)}
                    style={{
                        padding: '6px 9px',
                        borderRadius: '8px',
                        border: '1px solid rgba(255, 255, 255, 0.1)',
                        background: 'transparent',
                        color: '#94a3b8',
                        fontSize: '0.72rem',
                        cursor: 'pointer',
                        marginLeft: 'auto'
                    }}
                >
                    {expandedDetails ? '▲ Minder uitleg' : 'ℹ️ Uitleg & kosten'}
                </button>

                {onAskMore && status === 'pending' && (
                    <button
                        type="button"
                        onClick={() =>
                            onAskMore(
                                `Leg me eerst iets beter uit wat de gevolgen en kosten zijn van: ${proposal.changes.map(c => c.label).join(', ')}.`
                            )
                        }
                        style={{
                            padding: '6px 9px',
                            borderRadius: '8px',
                            border: '1px solid rgba(99, 102, 241, 0.3)',
                            background: 'rgba(99, 102, 241, 0.1)',
                            color: '#c7d2fe',
                            fontSize: '0.72rem',
                            cursor: 'pointer'
                        }}
                    >
                        💬 Stel eerst een vraag
                    </button>
                )}
            </div>
        </div>
    );
};

interface SecureSetupCardProps {
    data: {
        target: SecureSetupTarget;
        icon?: string;
        title: string;
        button_label: string;
        explanation: string;
        security_note: string;
    };
}

export const SecureSetupCard: React.FC<SecureSetupCardProps> = ({ data }) => {
    const [launched, setLaunched] = useState(false);

    return (
        <div
            className="chat-widget-card"
            style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '9px',
                padding: '13px 14px',
                borderRadius: '14px',
                background: 'linear-gradient(145deg, rgba(16, 185, 129, 0.14), rgba(15, 23, 42, 0.92))',
                border: '1px solid rgba(16, 185, 129, 0.38)',
                boxShadow: '0 4px 16px rgba(0, 0, 0, 0.22)'
            }}
        >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '0.9rem', color: '#f8fafc' }}>
                    <span>{data.icon || '🔐'}</span>
                    <span>{data.title}</span>
                </div>
                <span
                    style={{
                        fontSize: '0.66rem',
                        fontWeight: 700,
                        padding: '2px 7px',
                        borderRadius: '999px',
                        background: 'rgba(16, 185, 129, 0.2)',
                        color: '#6ee7b7',
                        whiteSpace: 'nowrap'
                    }}
                >
                    🔒 Beveiligd
                </span>
            </div>

            <div style={{ fontSize: '0.78rem', color: '#e2e8f0', lineHeight: 1.4 }}>
                {data.explanation}
            </div>

            <div style={{ fontSize: '0.7rem', color: '#94a3b8', lineHeight: 1.35 }}>
                🛡️ {data.security_note}
            </div>

            <button
                type="button"
                onClick={() => {
                    setLaunched(true);
                    triggerSecureSetupUI(data.target);
                }}
                style={{
                    padding: '9px 14px',
                    borderRadius: '9px',
                    border: 'none',
                    background: 'linear-gradient(135deg, #10b981, #059669)',
                    color: '#ffffff',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    cursor: 'pointer'
                }}
            >
                {launched ? `✅ Geopend — ${data.button_label}` : data.button_label}
            </button>
        </div>
    );
};
