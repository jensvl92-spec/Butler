import React, { useEffect, useState } from 'react';
import {
    InAppTimerItem,
    subscribeToTimers,
    dismissTimerOrAlarm,
    snoozeTimerOrAlarm,
    formatRemainingTime
} from '../lib/services/desktopTimerService';

/**
 * Compact live bar for active & ringing in-app timers/alarms (Windows Desktop, iOS & Web).
 * Renders nothing when no timers or alarms are scheduled.
 */
export const ActiveTimersBar: React.FC = () => {
    const [timers, setTimers] = useState<InAppTimerItem[]>([]);

    useEffect(() => {
        return subscribeToTimers(setTimers);
    }, []);

    if (timers.length === 0) return null;

    const ringing = timers.filter(t => t.ringing);
    const active = timers.filter(t => !t.ringing);

    return (
        <div
            style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                padding: '6px 14px',
                background: ringing.length > 0 ? 'rgba(239, 68, 68, 0.16)' : 'rgba(99, 102, 241, 0.08)',
                borderBottom: ringing.length > 0
                    ? '1px solid rgba(239, 68, 68, 0.45)'
                    : '1px solid rgba(255, 255, 255, 0.08)',
                flexShrink: 0,
                zIndex: 90
            }}
        >
            {ringing.map(item => (
                <div
                    key={item.id}
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        flexWrap: 'wrap'
                    }}
                >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '0.86rem', color: '#fecaca' }}>
                        <span>{item.kind === 'alarm' ? '⏰' : '🔔'}</span>
                        <span>{item.kind === 'alarm' ? 'Wekker' : 'Timer afgelopen'}: {item.label}</span>
                    </div>
                    <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                            type="button"
                            onClick={() => snoozeTimerOrAlarm(item.id, 5)}
                            style={{
                                padding: '4px 10px',
                                borderRadius: '8px',
                                border: '1px solid rgba(251, 191, 36, 0.45)',
                                background: 'rgba(245, 158, 11, 0.2)',
                                color: '#fde68a',
                                fontSize: '0.76rem',
                                fontWeight: 600
                            }}
                        >
                            💤 +5 min
                        </button>
                        <button
                            type="button"
                            onClick={() => dismissTimerOrAlarm(item.id)}
                            style={{
                                padding: '4px 12px',
                                borderRadius: '8px',
                                border: 'none',
                                background: '#ef4444',
                                color: '#ffffff',
                                fontSize: '0.76rem',
                                fontWeight: 700
                            }}
                        >
                            ✕ Stop
                        </button>
                    </div>
                </div>
            ))}

            {active.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                    {active.map(item => (
                        <div
                            key={item.id}
                            style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '7px',
                                padding: '3px 10px',
                                borderRadius: '999px',
                                background: 'rgba(99, 102, 241, 0.18)',
                                border: '1px solid rgba(129, 140, 248, 0.35)',
                                fontSize: '0.76rem',
                                color: '#e0e7ff',
                                fontWeight: 600
                            }}
                        >
                            <span>{item.kind === 'alarm' ? '⏰' : '⏱️'}</span>
                            <span>{item.label}</span>
                            <span style={{ fontVariantNumeric: 'tabular-nums', color: '#a5b4fc' }}>
                                {item.kind === 'alarm'
                                    ? `${String(item.hour ?? 0).padStart(2, '0')}:${String(item.minute ?? 0).padStart(2, '0')}`
                                    : formatRemainingTime(item.endsAt)}
                            </span>
                            <button
                                type="button"
                                onClick={() => dismissTimerOrAlarm(item.id)}
                                title="Annuleer"
                                style={{
                                    background: 'none',
                                    border: 'none',
                                    color: '#fca5a5',
                                    padding: '0 2px',
                                    fontSize: '0.78rem',
                                    cursor: 'pointer',
                                    lineHeight: 1
                                }}
                            >
                                ✕
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
};
