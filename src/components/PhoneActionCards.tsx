import React, { useState } from 'react';
import {
    replyToNotificationDirect,
    openNotificationAccessSettings,
    openDndAccessSettings,
    openWriteSettingsAccess
} from '../lib/services/deviceControlService';

export interface NotificationReplyProposal {
    proposal_id: string;
    key: string;
    recipient_name: string;
    app_name: string;
    reply_message: string;
}

export const NotificationReplyProposalCard: React.FC<{ proposal: NotificationReplyProposal }> = ({ proposal }) => {
    const [message, setMessage] = useState(proposal.reply_message);
    const [status, setStatus] = useState<'pending' | 'sending' | 'sent' | 'cancelled'>('pending');
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    const handleSend = async () => {
        if (!message.trim() || status !== 'pending') return;
        setStatus('sending');
        setErrorMsg(null);
        const res = await replyToNotificationDirect(proposal.key, message.trim());
        if (res.success) {
            setStatus('sent');
        } else {
            setStatus('pending');
            setErrorMsg(res.error || 'Kon antwoord niet versturen.');
        }
    };

    return (
        <div
            className="chat-widget-card"
            style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '9px',
                padding: '13px 14px',
                borderRadius: '14px',
                background:
                    status === 'sent'
                        ? 'linear-gradient(145deg, rgba(16, 185, 129, 0.16), rgba(15, 23, 42, 0.92))'
                        : 'linear-gradient(145deg, rgba(37, 211, 102, 0.14), rgba(15, 23, 42, 0.92))',
                border: `1px solid ${status === 'sent' ? 'rgba(16, 185, 129, 0.45)' : 'rgba(52, 211, 153, 0.38)'}`
            }}
        >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                <div style={{ fontSize: '0.86rem', fontWeight: 700, color: '#f8fafc' }}>
                    💬 Direct antwoorden via {proposal.app_name}
                </div>
                <span
                    style={{
                        fontSize: '0.68rem',
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: '999px',
                        background: status === 'sent' ? 'rgba(16,185,129,0.22)' : 'rgba(52,211,153,0.18)',
                        color: '#6ee7b7'
                    }}
                >
                    {status === 'sent' ? '✅ Verzonden' : status === 'cancelled' ? 'Geannuleerd' : `Aan: ${proposal.recipient_name}`}
                </span>
            </div>

            {status === 'pending' ? (
                <textarea
                    value={message}
                    onChange={e => setMessage(e.target.value)}
                    rows={2}
                    style={{
                        width: '100%',
                        padding: '8px 10px',
                        borderRadius: '9px',
                        border: '1px solid rgba(255,255,255,0.16)',
                        background: 'rgba(255,255,255,0.05)',
                        color: '#f8fafc',
                        fontSize: '0.82rem',
                        resize: 'vertical',
                        boxSizing: 'border-box'
                    }}
                />
            ) : (
                <div style={{ fontSize: '0.82rem', color: '#e2e8f0', background: 'rgba(255,255,255,0.04)', padding: '8px 10px', borderRadius: '8px' }}>
                    “{message}”
                </div>
            )}

            {errorMsg && <div style={{ fontSize: '0.74rem', color: '#fca5a5' }}>❌ {errorMsg}</div>}

            {status === 'pending' && (
                <div style={{ display: 'flex', gap: '8px' }}>
                    <button
                        type="button"
                        onClick={handleSend}
                        style={{
                            flex: 1,
                            padding: '8px 12px',
                            borderRadius: '9px',
                            border: 'none',
                            background: 'linear-gradient(135deg, #10b981, #059669)',
                            color: '#ffffff',
                            fontSize: '0.8rem',
                            fontWeight: 700,
                            cursor: 'pointer'
                        }}
                    >
                        ✅ Verstuur direct
                    </button>
                    <button
                        type="button"
                        onClick={() => setStatus('cancelled')}
                        style={{
                            padding: '8px 12px',
                            borderRadius: '9px',
                            border: '1px solid rgba(255,255,255,0.15)',
                            background: 'transparent',
                            color: '#cbd5e1',
                            fontSize: '0.78rem',
                            cursor: 'pointer'
                        }}
                    >
                        Annuleren
                    </button>
                </div>
            )}

            {status === 'sending' && (
                <div style={{ fontSize: '0.78rem', color: '#6ee7b7' }}>⏳ Bericht verzenden...</div>
            )}
        </div>
    );
};

export const PhonePermissionCard: React.FC<{
    data: {
        permission: 'notifications' | 'dnd' | 'write_settings';
        title: string;
        description: string;
        button_label: string;
    };
}> = ({ data }) => {
    const [opened, setOpened] = useState(false);

    const handleOpen = async () => {
        setOpened(true);
        if (data.permission === 'notifications') await openNotificationAccessSettings();
        else if (data.permission === 'dnd') await openDndAccessSettings();
        else if (data.permission === 'write_settings') await openWriteSettingsAccess();
    };

    return (
        <div
            className="chat-widget-card"
            style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                padding: '12px 14px',
                borderRadius: '14px',
                background: 'linear-gradient(145deg, rgba(245, 158, 11, 0.14), rgba(15, 23, 42, 0.92))',
                border: '1px solid rgba(245, 158, 11, 0.38)'
            }}
        >
            <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#fde68a' }}>
                🔐 {data.title}
            </div>
            <div style={{ fontSize: '0.78rem', color: '#e2e8f0', lineHeight: 1.4 }}>
                {data.description}
            </div>
            <button
                type="button"
                onClick={handleOpen}
                style={{
                    padding: '8px 12px',
                    borderRadius: '9px',
                    border: 'none',
                    background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                    color: '#0f172a',
                    fontSize: '0.8rem',
                    fontWeight: 700,
                    cursor: 'pointer'
                }}
            >
                {opened ? '✅ Instellingen geopend — schakel Butler in en kom terug' : data.button_label}
            </button>
        </div>
    );
};
