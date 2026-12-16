/**
 * SOTA In-App Timer & Alarm Engine for Windows Desktop, iOS & Web.
 *
 * Replaces fake "(webmodus)" timer stubs on Windows/Web and avoids calling
 * missing Android-only `TimerPlugin` on iOS:
 * - Persists active timers & alarms in `localStorage` across reloads
 * - Ticks accurately every second and triggers synthesized Web Audio chime + OS Notification
 * - Supports snooze (+5 min), dismiss by ID/label/kind, and live UI subscription
 */

export interface InAppTimerItem {
    id: string;
    kind: 'timer' | 'alarm';
    label: string;
    createdAt: number;
    endsAt: number;
    durationSeconds?: number;
    hour?: number;
    minute?: number;
    days?: number[]; // 1=Sun .. 7=Sat (matches Android Calendar.DAY_OF_WEEK)
    ringing: boolean;
}

const STORAGE_KEY = 'butler.in_app_timers_v1';
type Listener = (items: InAppTimerItem[]) => void;

const listeners = new Set<Listener>();
let items: InAppTimerItem[] = [];
let tickInterval: ReturnType<typeof setInterval> | null = null;
let chimeInterval: ReturnType<typeof setInterval> | null = null;
let chimeStopTimeout: ReturnType<typeof setTimeout> | null = null;
let initialized = false;

function persist() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    } catch { }
}

function notify() {
    const snapshot = [...items];
    for (const cb of listeners) {
        try {
            cb(snapshot);
        } catch { }
    }
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('butler-timers-updated', { detail: snapshot }));
    }
}

function playChimeBurst() {
    if (typeof window === 'undefined') return;
    try {
        const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const now = ctx.currentTime;
        const notes = [880, 1174.66, 1318.51]; // A5 -> D6 -> E6 pleasant harmonic chime
        notes.forEach((freq, idx) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + idx * 0.16);
            gain.gain.setValueAtTime(0.0001, now + idx * 0.16);
            gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.16 + 0.025);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.16 + 0.42);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + idx * 0.16);
            osc.stop(now + idx * 0.16 + 0.45);
        });
        setTimeout(() => {
            ctx.close().catch(() => {});
        }, 1200);
    } catch { }
}

function stopChimeLoop() {
    if (chimeInterval) {
        clearInterval(chimeInterval);
        chimeInterval = null;
    }
    if (chimeStopTimeout) {
        clearTimeout(chimeStopTimeout);
        chimeStopTimeout = null;
    }
}

function startChimeLoop() {
    if (chimeInterval) return;
    playChimeBurst();
    chimeInterval = setInterval(() => {
        if (!items.some(i => i.ringing)) {
            stopChimeLoop();
            return;
        }
        playChimeBurst();
    }, 3200);
    // Safety auto-silence after 60s so unattended desktops don't chime forever
    chimeStopTimeout = setTimeout(() => {
        stopChimeLoop();
    }, 60000);
}

function sendDesktopNotification(item: InAppTimerItem) {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    try {
        if (Notification.permission === 'granted') {
            new Notification(
                item.kind === 'alarm' ? `⏰ Wekker: ${item.label}` : `⏱️ Timer afgelopen: ${item.label}`,
                {
                    body: item.kind === 'alarm'
                        ? `Het is ${String(item.hour ?? 0).padStart(2, '0')}:${String(item.minute ?? 0).padStart(2, '0')}.`
                        : 'Je Butler-timer is afgelopen!',
                    tag: item.id
                }
            );
        }
    } catch { }
}

function ensureNotificationPermission() {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    try {
        if (Notification.permission === 'default') {
            Notification.requestPermission().catch(() => {});
        }
    } catch { }
}

function computeNextAlarmTimestamp(hour: number, minute: number, days?: number[]): number {
    const now = new Date();
    const candidate = new Date(now.getTime());
    candidate.setHours(hour, minute, 0, 0);

    if (Array.isArray(days) && days.length > 0) {
        // Android Calendar.DAY_OF_WEEK: 1=Sun..7=Sat -> JS getDay(): 0=Sun..6=Sat
        const jsDays = new Set(days.map(d => ((d - 1) % 7 + 7) % 7));
        for (let offset = 0; offset <= 7; offset++) {
            const d = new Date(candidate.getTime() + offset * 86400000);
            if (jsDays.has(d.getDay()) && d.getTime() > now.getTime() + 1000) {
                return d.getTime();
            }
        }
    }

    if (candidate.getTime() <= now.getTime() + 1000) {
        candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.getTime();
}

function ensureTickLoop() {
    if (items.length === 0) {
        if (tickInterval) {
            clearInterval(tickInterval);
            tickInterval = null;
        }
        stopChimeLoop();
        return;
    }
    if (tickInterval) return;

    tickInterval = setInterval(() => {
        const now = Date.now();
        let newlyRinging = false;
        let changed = false;

        for (const item of items) {
            if (!item.ringing && item.endsAt <= now) {
                item.ringing = true;
                newlyRinging = true;
                changed = true;
                sendDesktopNotification(item);
            }
        }

        if (newlyRinging) {
            startChimeLoop();
        }
        if (changed) {
            persist();
        }
        notify();
    }, 1000);
}

export function initDesktopTimerService() {
    if (initialized || typeof window === 'undefined') return;
    initialized = true;
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                const now = Date.now();
                // Keep future items and recently expired (within last 15 min) items
                items = parsed.filter(
                    (x: any) =>
                        x &&
                        typeof x.id === 'string' &&
                        typeof x.endsAt === 'number' &&
                        x.endsAt > now - 15 * 60 * 1000
                );
            }
        }
    } catch {
        items = [];
    }
    if (items.some(i => i.ringing)) {
        startChimeLoop();
    }
    ensureTickLoop();
}

export function getActiveTimersAndAlarms(): InAppTimerItem[] {
    initDesktopTimerService();
    return [...items];
}

export function subscribeToTimers(cb: Listener): () => void {
    initDesktopTimerService();
    listeners.add(cb);
    cb([...items]);
    return () => {
        listeners.delete(cb);
    };
}

export function addInAppTimer(seconds: number, label = 'Butler Timer'): InAppTimerItem {
    initDesktopTimerService();
    ensureNotificationPermission();
    const safeSec = Math.max(1, Math.round(seconds));
    const item: InAppTimerItem = {
        id: `timer_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: 'timer',
        label: (label || 'Butler Timer').trim(),
        createdAt: Date.now(),
        endsAt: Date.now() + safeSec * 1000,
        durationSeconds: safeSec,
        ringing: false
    };
    items = [...items, item];
    persist();
    ensureTickLoop();
    notify();
    return item;
}

export function addInAppAlarm(
    hour: number,
    minute: number,
    label = 'Butler Wekker',
    days?: number[]
): InAppTimerItem {
    initDesktopTimerService();
    ensureNotificationPermission();
    const safeHour = Math.max(0, Math.min(23, Math.floor(hour)));
    const safeMin = Math.max(0, Math.min(59, Math.floor(minute)));
    const item: InAppTimerItem = {
        id: `alarm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: 'alarm',
        label: (label || 'Butler Wekker').trim(),
        createdAt: Date.now(),
        endsAt: computeNextAlarmTimestamp(safeHour, safeMin, days),
        hour: safeHour,
        minute: safeMin,
        days: Array.isArray(days) && days.length > 0 ? days : undefined,
        ringing: false
    };
    items = [...items, item];
    persist();
    ensureTickLoop();
    notify();
    return item;
}

export function dismissTimerOrAlarm(id: string): boolean {
    initDesktopTimerService();
    const before = items.length;
    const target = items.find(i => i.id === id);
    items = items.filter(i => i.id !== id);

    // Reschedule repeating alarm for its next occurrence
    if (target && target.kind === 'alarm' && target.days && target.days.length > 0 && target.ringing) {
        const nextTs = computeNextAlarmTimestamp(target.hour ?? 0, target.minute ?? 0, target.days);
        items.push({
            ...target,
            id: `alarm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            endsAt: nextTs,
            ringing: false
        });
    }

    if (!items.some(i => i.ringing)) {
        stopChimeLoop();
    }
    persist();
    ensureTickLoop();
    notify();
    return items.length !== before;
}

export function dismissInAppTimersByKind(kind: 'timer' | 'alarm', labelMatch?: string): number {
    initDesktopTimerService();
    const needle = (labelMatch || '').trim().toLowerCase();
    const before = items.length;
    items = items.filter(item => {
        if (item.kind !== kind) return true;
        if (needle && !item.label.toLowerCase().includes(needle)) return true;
        return false;
    });
    if (!items.some(i => i.ringing)) {
        stopChimeLoop();
    }
    persist();
    ensureTickLoop();
    notify();
    return before - items.length;
}

export function snoozeTimerOrAlarm(id: string, minutes = 5): boolean {
    initDesktopTimerService();
    const target = items.find(i => i.id === id);
    if (!target) return false;
    target.ringing = false;
    target.endsAt = Date.now() + Math.max(1, minutes) * 60 * 1000;
    if (!items.some(i => i.ringing)) {
        stopChimeLoop();
    }
    persist();
    ensureTickLoop();
    notify();
    return true;
}

export function formatRemainingTime(endsAt: number): string {
    const diffSec = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    const hrs = Math.floor(diffSec / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    const secs = diffSec % 60;
    if (hrs > 0) {
        return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
