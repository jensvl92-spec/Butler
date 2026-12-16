import { Capacitor, registerPlugin } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { findContactByName } from '../../utils/contactsService';
import { fetchWithTimeout } from '../../utils/home-assistant';
import { logger } from '../../utils/logger';
import { isTauriDesktop, isIOSNative, isAndroidNative } from '../../utils/platform';
import {
    addInAppTimer,
    addInAppAlarm,
    dismissInAppTimersByKind,
    getActiveTimersAndAlarms,
    formatRemainingTime
} from './desktopTimerService';

async function invokeTauri<T = any>(cmd: string, args?: Record<string, any>): Promise<T> {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<T>(cmd, args);
}

interface DeviceControlPluginInterface {
    setFlashlight(opts: { mode: 'on' | 'off' | 'toggle' }): Promise<{ enabled: boolean; message: string }>;
    setVolume(opts: { stream?: string; percent?: number; direction?: string }): Promise<{ stream: string; percent: number }>;
    setRingerMode(opts: { mode: 'normal' | 'vibrate' | 'silent' }): Promise<{ mode: string; note?: string }>;
    dialNumber(opts: { phone: string }): Promise<{ opened: boolean; phone: string }>;
    openUri(opts: { uri: string; packageName?: string }): Promise<{ opened: boolean; uri: string }>;
    sendSms(opts: { phone: string; message?: string }): Promise<{ opened: boolean; phone: string }>;
    openApp(opts: { app: string; query?: string; videoId?: string }): Promise<{ opened: boolean; app: string; packageName?: string; playing?: boolean; videoId?: string }>;
    listInstalledApps(opts?: { query?: string }): Promise<{ count: number; apps: Array<{ name: string; packageName: string }> }>;
    controlMediaPlayback(opts: { command: string }): Promise<{ success: boolean; command: string }>;
    hasDndAccess(): Promise<{ granted: boolean }>;
    openDndAccessSettings(): Promise<{ opened: boolean }>;
    setDoNotDisturb(opts: { mode: string }): Promise<{ success: boolean; mode?: string; permissionRequired?: string; message?: string }>;
    hasWriteSettingsAccess(): Promise<{ granted: boolean }>;
    openWriteSettingsAccess(): Promise<{ opened: boolean }>;
    setScreenBrightness(opts: { percent?: number; auto?: boolean }): Promise<{ success: boolean; percent?: number; auto?: boolean; permissionRequired?: string; message?: string }>;
    readClipboard(): Promise<{ hasText: boolean; text: string }>;
    writeClipboard(opts: { text: string; label?: string }): Promise<{ success: boolean; length: number }>;
    openSystemPanel(opts: { panel: string }): Promise<{ opened: boolean; panel: string }>;
    openDefaultAssistantSettings(): Promise<{ opened: boolean }>;
    getDeviceContext(): Promise<PhoneDeviceContext>;
    getBatteryStatus(): Promise<{ percent: number; isCharging: boolean }>;
    setKeepScreenOn(opts: { enabled: boolean }): Promise<{ enabled: boolean }>;
}

interface TimerPluginInterface {
    setTimer(opts: { seconds: number; message: string }): Promise<void>;
    setAlarm(opts: { hour: number; minute: number; message: string; days?: number[] }): Promise<void>;
    showAlarms(): Promise<void>;
    showTimers(): Promise<void>;
    dismissAlarm(opts?: { message?: string }): Promise<void>;
    dismissTimer(): Promise<void>;
}

interface NotificationAssistantPluginInterface {
    isNotificationAccessEnabled(): Promise<{ enabled: boolean; connected: boolean }>;
    openNotificationAccessSettings(): Promise<{ opened: boolean }>;
    getActiveNotifications(opts?: { limit?: number; appFilter?: string }): Promise<{
        accessRequired: boolean;
        connected?: boolean;
        count?: number;
        message?: string;
        notifications: ActivePhoneNotification[];
    }>;
    replyToNotification(opts: { key: string; message: string }): Promise<{ success: boolean; message: string }>;
    dismissNotifications(opts: { keys?: string[]; promoOnly?: boolean }): Promise<{ success: boolean; dismissed: number }>;
    getNowPlaying(): Promise<LocalNowPlaying>;
}

interface ShareAndNfcPluginInterface {
    consumePendingShare(): Promise<{ hasShare: boolean; share?: SharedPayload }>;
    consumePendingNfc(): Promise<{ hasNfc: boolean; nfc?: ScannedNfcTag }>;
    isNfcSupported(): Promise<{ supported: boolean; enabled: boolean }>;
    renderPdfToImages(options: { base64: string; maxPages?: number }): Promise<{ pages: string[]; totalPages: number }>;
    uploadPdfToGeminiFileApi(options: {
        nativeFilePath: string;
        apiKey: string;
        displayName?: string;
        mimeType?: string;
    }): Promise<{ fileUri: string; mimeType: string; fileName: string; state: string }>;
    addListener(eventName: 'shareReceived', listenerFunc: (data: SharedPayload) => void): Promise<{ remove: () => Promise<void> }>;
    addListener(eventName: 'nfcTagScanned', listenerFunc: (data: ScannedNfcTag) => void): Promise<{ remove: () => Promise<void> }>;
}

export interface ActivePhoneNotification {
    key: string;
    packageName: string;
    appLabel: string;
    title: string;
    text: string;
    subText?: string;
    timestamp: number;
    category: string;
    isOngoing: boolean;
    isClearable: boolean;
    canReply: boolean;
    replyLabel?: string;
}

export interface LocalNowPlaying {
    available: boolean;
    playing?: boolean;
    state?: 'playing' | 'paused';
    app?: string;
    packageName?: string;
    title?: string;
    artist?: string;
    album?: string;
    message?: string;
    reason?: string;
}

export interface PhoneDeviceContext {
    batteryPercent: number;
    isCharging: boolean;
    audioRoute: 'speaker' | 'bluetooth_audio' | 'bluetooth_car' | 'wired_headset';
    audioDeviceName?: string;
    ringerMode: 'normal' | 'vibrate' | 'silent';
    dndActive: boolean;
    brightnessPercent?: number;
    brightnessAuto?: boolean;
    networkType: 'wifi' | 'cellular' | 'ethernet' | 'other' | 'offline';
    nfcSupported: boolean;
    nfcEnabled: boolean;
    notificationAccessGranted: boolean;
    dndAccessGranted: boolean;
    writeSettingsGranted: boolean;
}

export interface ChatAttachment {
    kind: 'image' | 'pdf';
    mimeType: string;
    fileName?: string;
    dataUrl?: string;
    nativeFilePath?: string;
    rawFile?: File;
    sizeBytes?: number;
    fileUri?: string;
    pageDataUrls?: string[];
    totalPages?: number;
}

export interface SharedPayload {
    kind: 'text' | 'image' | 'pdf';
    mimeType: string;
    text?: string;
    subject?: string;
    fileName?: string;
    dataUrl?: string;
    nativeFilePath?: string;
    sizeBytes?: number;
    pageDataUrls?: string[];
    totalPages?: number;
    timestamp: number;
}

export interface ScannedNfcTag {
    uid: string;
    text?: string;
    uri?: string;
    timestamp: number;
}

export interface NfcTagMapping {
    uid: string;
    label: string;
    command: string;
}

const DeviceControlPlugin = registerPlugin<DeviceControlPluginInterface>('DeviceControlPlugin');
const TimerPlugin = registerPlugin<TimerPluginInterface>('TimerPlugin');
const NotificationAssistantPlugin = registerPlugin<NotificationAssistantPluginInterface>('NotificationAssistantPlugin');
const ShareAndNfcPlugin = registerPlugin<ShareAndNfcPluginInterface>('ShareAndNfcPlugin');

export async function setPhoneFlashlight(mode: 'on' | 'off' | 'toggle' = 'toggle') {
    if (!Capacitor.isNativePlatform()) {
        return { error: 'Zaklamp-bediening is alleen beschikbaar op Android of iOS.' };
    }
    try {
        const res = await DeviceControlPlugin.setFlashlight({ mode });
        return { success: true, ...res };
    } catch (e: any) {
        logger.error('[DeviceControl] setFlashlight error:', e);
        return { error: e?.message || 'Kon de zaklamp niet schakelen.' };
    }
}

export async function setPhoneVolume(opts: { stream?: string; percent?: number; direction?: string }) {
    if (isTauriDesktop()) {
        try {
            const res = await invokeTauri<any>('butler_volume_control', {
                direction: opts.direction || '',
                percent: typeof opts.percent === 'number' ? opts.percent : null
            });
            return { success: true, ...res };
        } catch (e: any) {
            return { error: e?.message || 'Kon Windows-volume niet aanpassen.' };
        }
    }
    if (!isAndroidNative()) {
        return { error: 'Volumebediening van het toestel is beschikbaar op Android en de Windows desktop-app (iOS staat systeemvolume via apps niet toe).' };
    }
    try {
        const res = await DeviceControlPlugin.setVolume(opts);
        return { success: true, ...res };
    } catch (e: any) {
        return { error: e?.message || 'Kon het volume niet aanpassen.' };
    }
}

export async function setPhoneRingerMode(mode: 'normal' | 'vibrate' | 'silent') {
    if (!isAndroidNative()) {
        return { error: 'Geluidsmodus wijzigen is alleen beschikbaar op Android.' };
    }
    try {
        const res = await DeviceControlPlugin.setRingerMode({ mode });
        return { success: true, ...res };
    } catch (e: any) {
        return { error: e?.message || 'Kon de geluidsmodus niet aanpassen.' };
    }
}

export async function getPhoneBatteryStatus() {
    if (isTauriDesktop()) {
        try {
            const res = await invokeTauri<{ percent: number; isCharging: boolean }>('butler_battery_status');
            return { success: true, ...res };
        } catch (e: any) {
            return { error: e?.message || 'Kon laptop-batterijstatus niet uitlezen.' };
        }
    }
    if (!Capacitor.isNativePlatform()) {
        try {
            const nav: any = navigator;
            if (typeof nav.getBattery === 'function') {
                const bat = await nav.getBattery();
                return { success: true, percent: Math.round(bat.level * 100), isCharging: !!bat.charging };
            }
        } catch { }
        return { error: 'Batterijstatus is niet beschikbaar in deze browser.' };
    }
    try {
        const res = await DeviceControlPlugin.getBatteryStatus();
        return { success: true, ...res };
    } catch (e: any) {
        return { error: e?.message || 'Kon batterijstatus niet ophalen.' };
    }
}

export async function setKeepScreenOn(enabled: boolean): Promise<void> {
    if (!Capacitor.isNativePlatform()) return;
    try {
        await DeviceControlPlugin.setKeepScreenOn({ enabled });
    } catch { }
}

export async function openPhoneApp(
    app: string,
    query?: string,
    videoId?: string
): Promise<{ success: boolean; opened?: boolean; playing?: boolean; app?: string; videoId?: string; error?: string }> {
    if (isTauriDesktop()) {
        try {
            const res = await invokeTauri<any>('butler_open_app', {
                app,
                query: query || '',
                videoId: videoId || ''
            });
            return { success: true, opened: true, ...res };
        } catch (e: any) {
            return { success: false, error: e?.message || `Kon "${app}" niet openen op Windows.` };
        }
    }
    if (!Capacitor.isNativePlatform()) {
        if (app.toLowerCase() === 'youtube') {
            const targetUrl = videoId
                ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&autoplay=1`
                : query
                    ? `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`
                    : 'https://www.youtube.com';
            window.open(targetUrl, '_blank', 'noopener,noreferrer');
            return { success: true, opened: true, playing: Boolean(videoId), app: 'youtube', videoId };
        }
        return { success: false, error: `App "${app}" openen is alleen beschikbaar in de Android-, iOS- of Windows-app.` };
    }
    try {
        const res = await DeviceControlPlugin.openApp({ app, query, videoId });
        return { success: true, ...res };
    } catch (e: any) {
        return { success: false, error: e?.message || `Kon app "${app}" niet openen.` };
    }
}

export async function startNativeTimer(seconds: number, message: string) {
    const safeSec = Math.max(1, Math.round(seconds));
    const label = message || 'Butler Timer';
    if (!isAndroidNative()) {
        const item = addInAppTimer(safeSec, label);
        const minsText = safeSec >= 60 ? `${Math.round(safeSec / 60)} min` : `${safeSec} sec`;
        return {
            success: true,
            id: item.id,
            seconds: safeSec,
            message: label,
            engine: 'in_app',
            note: `Timer van ${minsText} (${label}) loopt nu in Butler met melding & geluidssignaal.`
        };
    }
    try {
        await TimerPlugin.setTimer({ seconds: safeSec, message: label });
        return { success: true, seconds: safeSec, message: label };
    } catch (e: any) {
        return { error: e?.message || 'Kon timer niet instellen.' };
    }
}

export async function startNativeAlarm(hour: number, minute: number, message: string, days?: number[]) {
    const label = message || 'Butler Wekker';
    if (!isAndroidNative()) {
        const item = addInAppAlarm(hour, minute, label, days);
        const hhmm = `${String(item.hour ?? hour).padStart(2, '0')}:${String(item.minute ?? minute).padStart(2, '0')}`;
        return {
            success: true,
            id: item.id,
            hour,
            minute,
            message: label,
            engine: 'in_app',
            note: `Wekker om ${hhmm} (${label}) is actief in Butler (houd Butler op de achtergrond/systeemvak actief voor het weksignaal).`
        };
    }
    try {
        await TimerPlugin.setAlarm({ hour, minute, message: label, days });
        return { success: true, hour, minute, message: label };
    } catch (e: any) {
        return { error: e?.message || 'Kon wekker niet instellen.' };
    }
}

export async function openTurnByTurnNavigation(
    destination: string,
    mode: 'driving' | 'walking' | 'bicycling' = 'driving',
    app: 'google_maps' | 'waze' = 'google_maps',
    coords?: { lat: number; lon: number } | null
) {
    const cleanDest = (destination || '').trim();
    if (!cleanDest) return { error: 'Geen bestemming opgegeven.' };

    const hasValidCoords =
        coords &&
        typeof coords.lat === 'number' &&
        typeof coords.lon === 'number' &&
        Number.isFinite(coords.lat) &&
        Number.isFinite(coords.lon);

    if (app === 'waze') {
        // Official Waze Deep Link API: use ll=<lat>,<lon>&navigate=yes for instant route start without search picker,
        // or q=<query>&navigate=yes when coordinates aren't available. Never combine q and ll together.
        const llParam = hasValidCoords ? `${coords!.lat.toFixed(6)},${coords!.lon.toFixed(6)}` : '';
        const wazeSchemeUrl = hasValidCoords
            ? `waze://?ll=${llParam}&navigate=yes`
            : `waze://?q=${encodeURIComponent(cleanDest)}&navigate=yes`;
        const wazeUniversalUrl = hasValidCoords
            ? `https://waze.com/ul?ll=${llParam}&navigate=yes`
            : `https://waze.com/ul?q=${encodeURIComponent(cleanDest)}&navigate=yes`;

        try {
            if (isIOSNative()) {
                try {
                    await DeviceControlPlugin.openUri({ uri: wazeSchemeUrl });
                } catch {
                    await Browser.open({ url: wazeUniversalUrl });
                }
            } else if (Capacitor.isNativePlatform()) {
                try {
                    await DeviceControlPlugin.openUri({ uri: wazeSchemeUrl, packageName: 'com.waze' });
                } catch {
                    try {
                        await DeviceControlPlugin.openUri({ uri: wazeUniversalUrl, packageName: 'com.waze' });
                    } catch {
                        await Browser.open({ url: wazeUniversalUrl });
                    }
                }
            } else if (isTauriDesktop()) {
                const { openUrl } = await import('@tauri-apps/plugin-opener');
                await openUrl(wazeUniversalUrl);
            } else {
                window.open(wazeUniversalUrl, '_blank', 'noopener,noreferrer');
            }
            return {
                success: true,
                app: 'waze',
                destination: cleanDest,
                used_coordinates: Boolean(hasValidCoords),
                mode,
                waze_url: wazeUniversalUrl,
                maps_url: wazeUniversalUrl
            };
        } catch (e: any) {
            return { error: e?.message || 'Kon Waze-navigatie niet starten.', waze_url: wazeUniversalUrl };
        }
    }

    const modeCode = mode === 'walking' ? 'w' : mode === 'bicycling' ? 'b' : 'd';
    const navUrl = `google.navigation:q=${encodeURIComponent(cleanDest)}&mode=${modeCode}`;
    const iosGoogleMapsUrl = `comgooglemaps://?daddr=${encodeURIComponent(cleanDest)}&directionsmode=${mode}`;
    const appleMapsUrl = `maps://?daddr=${encodeURIComponent(cleanDest)}&dirflg=${modeCode}`;
    const webMaps = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(cleanDest)}&travelmode=${mode}`;

    try {
        if (isIOSNative()) {
            try {
                await DeviceControlPlugin.openUri({ uri: iosGoogleMapsUrl });
            } catch {
                try {
                    await DeviceControlPlugin.openUri({ uri: appleMapsUrl });
                } catch {
                    await Browser.open({ url: webMaps });
                }
            }
        } else if (Capacitor.isNativePlatform()) {
            try {
                await DeviceControlPlugin.openUri({ uri: navUrl, packageName: 'com.google.android.apps.maps' });
            } catch {
                await Browser.open({ url: webMaps });
            }
        } else if (isTauriDesktop()) {
            const { openUrl } = await import('@tauri-apps/plugin-opener');
            await openUrl(webMaps);
        } else {
            window.open(webMaps, '_blank', 'noopener,noreferrer');
        }
        return { success: true, app: 'google_maps', destination: cleanDest, mode, maps_url: webMaps };
    } catch (e: any) {
        return { error: e?.message || 'Kon navigatie niet openen.', maps_url: webMaps };
    }
}

export async function openExternalUrl(url: string) {
    const clean = (url || '').trim();
    if (!clean) return { error: 'Geen URL opgegeven.' };
    try {
        if (isTauriDesktop()) {
            const { openUrl } = await import('@tauri-apps/plugin-opener');
            await openUrl(clean);
        } else if (Capacitor.isNativePlatform()) {
            await Browser.open({ url: clean });
        } else {
            window.open(clean, '_blank', 'noopener,noreferrer');
        }
        return { success: true, url: clean };
    } catch (e: any) {
        return { error: e?.message || 'Kon link niet openen.' };
    }
}

/**
 * Normalizes international & local Belgian/Dutch phone numbers to WhatsApp E.164 digits (no leading '+' or '0').
 * Examples:
 * - "+32 475 12 34 56" -> "32475123456"
 * - "0032 475 12 34 56" -> "32475123456"
 * - "0475 12 34 56" -> "32475123456" (BE mobile)
 * - "06 12345678" -> "31612345678" (NL mobile)
 */
export function normalizePhoneForWhatsApp(rawPhone: string): string {
    let cleaned = (rawPhone || '').trim().replace(/[\s().-]/g, '');
    if (!cleaned) return '';

    if (cleaned.startsWith('+')) {
        return cleaned.slice(1).replace(/\D/g, '');
    }
    if (cleaned.startsWith('00')) {
        return cleaned.slice(2).replace(/\D/g, '');
    }

    const digits = cleaned.replace(/\D/g, '');
    if (digits.startsWith('0')) {
        // 06xxxxxxxx (10 digits) is unambiguously Dutch mobile (+31)
        if (/^06\d{8}$/.test(digits)) {
            return `31${digits.slice(1)}`;
        }
        // 04xxxxxxxx (10 digits) is unambiguously Belgian mobile (+32)
        if (/^04\d{8}$/.test(digits)) {
            return `32${digits.slice(1)}`;
        }
        // Regional fallback based on browser/device locale (default BE +32, NL +31)
        const lang = (typeof navigator !== 'undefined' ? navigator.language || '' : '').toLowerCase();
        const defaultCc = lang.includes('nl-nl') ? '31' : '32';
        return `${defaultCc}${digits.slice(1)}`;
    }
    return digits;
}

export async function communicateWithContact(opts: {
    channel: 'whatsapp' | 'sms' | 'call' | 'line';
    contact_name?: string;
    phone?: string;
    message?: string;
}) {
    const channel = opts.channel;
    const text = (opts.message || '').trim();
    let resolvedName = (opts.contact_name || '').trim();
    let finalPhone = (opts.phone || '').replace(/[^0-9+]/g, '');

    if (channel === 'line') {
        const lineUrl = `https://line.me/R/share?text=${encodeURIComponent(text)}`;
        try {
            if (isTauriDesktop()) {
                const { openUrl } = await import('@tauri-apps/plugin-opener');
                await openUrl(lineUrl);
            } else if (Capacitor.isNativePlatform()) {
                await Browser.open({ url: lineUrl, presentationStyle: 'popover' });
            } else {
                window.open(lineUrl, '_blank', 'noopener,noreferrer');
            }
            return { success: true, channel: 'line', message: text };
        } catch (e: any) {
            return { error: e?.message || 'Kon Line niet openen.' };
        }
    }

    if (!finalPhone && resolvedName) {
        try {
            const contact = await findContactByName(resolvedName);
            if (contact?.phone) {
                finalPhone = contact.phone.replace(/[^0-9+]/g, '');
                resolvedName = contact.name || resolvedName;
            }
        } catch (e: any) {
            logger.warn('[DeviceControl] Contact lookup failed:', e?.message);
        }
    }

    if (!finalPhone) {
        return {
            error: resolvedName
                ? `Geen telefoonnummer gevonden in je contacten voor "${resolvedName}". Geef eventueel het nummer rechtstreeks mee.`
                : 'Geen contactnaam of telefoonnummer opgegeven.'
        };
    }

    if (channel === 'call') {
        if (isTauriDesktop()) {
            try {
                const { openUrl } = await import('@tauri-apps/plugin-opener');
                await openUrl(`tel:${finalPhone}`);
                return { success: true, channel: 'call', recipient: resolvedName || finalPhone, phone: finalPhone };
            } catch (e: any) {
                return { error: e?.message || 'Kon bel-app niet openen op Windows.' };
            }
        }
        if (Capacitor.isNativePlatform()) {
            try {
                await DeviceControlPlugin.dialNumber({ phone: finalPhone });
                return { success: true, channel: 'call', recipient: resolvedName || finalPhone, phone: finalPhone };
            } catch (e: any) {
                return { error: e?.message || 'Kon telefoon-app niet openen.' };
            }
        }
        window.open(`tel:${finalPhone}`, '_self');
        return { success: true, channel: 'call', recipient: resolvedName || finalPhone, phone: finalPhone };
    }

    if (channel === 'whatsapp') {
        const cleanDigits = normalizePhoneForWhatsApp(finalPhone);
        const encodedText = encodeURIComponent(text);
        const waSchemeUrl = `whatsapp://send?phone=${cleanDigits}${text ? `&text=${encodedText}` : ''}`;
        const waWebUrl = `https://wa.me/${cleanDigits}${text ? `?text=${encodedText}` : ''}`;
        try {
            if (isIOSNative()) {
                try {
                    await DeviceControlPlugin.openUri({ uri: waSchemeUrl });
                } catch {
                    await Browser.open({ url: waWebUrl, presentationStyle: 'popover' });
                }
            } else if (Capacitor.isNativePlatform()) {
                try {
                    await DeviceControlPlugin.openUri({ uri: waSchemeUrl, packageName: 'com.whatsapp' });
                } catch {
                    try {
                        await DeviceControlPlugin.openUri({ uri: waSchemeUrl, packageName: 'com.whatsapp.w4b' });
                    } catch {
                        try {
                            await DeviceControlPlugin.openUri({ uri: waWebUrl, packageName: 'com.whatsapp' });
                        } catch {
                            await Browser.open({ url: waWebUrl, presentationStyle: 'popover' });
                        }
                    }
                }
            } else if (isTauriDesktop()) {
                const { openUrl } = await import('@tauri-apps/plugin-opener');
                await openUrl(waWebUrl);
            } else {
                window.open(waWebUrl, '_blank', 'noopener,noreferrer');
            }
            return {
                success: true,
                channel: 'whatsapp',
                recipient: resolvedName || finalPhone,
                phone: `+${cleanDigits}`,
                message: text,
                url: waWebUrl
            };
        } catch (e: any) {
            return { error: e?.message || 'Kon WhatsApp niet openen.' };
        }
    }

    // SMS
    const smsUrl = `sms:${finalPhone}?body=${encodeURIComponent(text)}`;
    try {
        if (isTauriDesktop()) {
            const { openUrl } = await import('@tauri-apps/plugin-opener');
            await openUrl(smsUrl);
        } else if (Capacitor.isNativePlatform()) {
            await DeviceControlPlugin.sendSms({ phone: finalPhone, message: text });
        } else {
            window.open(smsUrl, '_self');
        }
        return { success: true, channel: 'sms', recipient: resolvedName || finalPhone, phone: finalPhone, message: text };
    } catch (e: any) {
        return { error: e?.message || 'Kon SMS-app niet openen.' };
    }
}

// ============================================================================
// SOTA v3.12.0 Native Smartphone Superpowers
// ============================================================================

export async function controlLocalMediaPlayback(command: 'play_pause' | 'play' | 'pause' | 'next' | 'previous' | 'stop') {
    if (isTauriDesktop()) {
        try {
            const res = await invokeTauri<any>('butler_media_control', { command });
            return { success: true, ...res };
        } catch (e: any) {
            return { error: e?.message || 'Kon Windows media niet bedienen.' };
        }
    }
    if (!isAndroidNative()) {
        return { error: 'Lokale mediabediening is beschikbaar op Android en de Windows desktop-app.' };
    }
    try {
        return await DeviceControlPlugin.controlMediaPlayback({ command });
    } catch (e: any) {
        return { error: e?.message || 'Kon media niet bedienen.' };
    }
}

export async function getLocalNowPlaying(): Promise<LocalNowPlaying> {
    if (!isAndroidNative()) {
        return { available: false, reason: 'Alleen beschikbaar op Android.' };
    }
    try {
        return await NotificationAssistantPlugin.getNowPlaying();
    } catch (e: any) {
        return { available: false, reason: e?.message || 'Kon media-status niet lezen.' };
    }
}

export async function getNotificationAccessStatus() {
    if (!isAndroidNative()) return { enabled: false, connected: false };
    try {
        return await NotificationAssistantPlugin.isNotificationAccessEnabled();
    } catch {
        return { enabled: false, connected: false };
    }
}

export async function openNotificationAccessSettings() {
    if (!isAndroidNative()) return { error: 'Alleen beschikbaar op Android.' };
    try {
        return await NotificationAssistantPlugin.openNotificationAccessSettings();
    } catch (e: any) {
        return { error: e?.message || 'Kon notificatie-instellingen niet openen.' };
    }
}

export async function getActivePhoneNotifications(opts?: { limit?: number; appFilter?: string }) {
    if (!isAndroidNative()) {
        return { accessRequired: false, notifications: [] as ActivePhoneNotification[], message: 'Meldingen lezen is alleen beschikbaar op Android.' };
    }
    try {
        return await NotificationAssistantPlugin.getActiveNotifications(opts || {});
    } catch (e: any) {
        return { accessRequired: false, notifications: [] as ActivePhoneNotification[], message: e?.message || 'Kon meldingen niet lezen.' };
    }
}

export async function replyToNotificationDirect(key: string, message: string) {
    if (!isAndroidNative()) {
        return { success: false, error: 'Direct antwoorden is alleen beschikbaar op Android.' };
    }
    try {
        const res = await NotificationAssistantPlugin.replyToNotification({ key, message });
        return { success: true, message: res.message };
    } catch (e: any) {
        return { success: false, error: e?.message || 'Direct antwoorden mislukt.' };
    }
}

export async function dismissPhoneNotifications(opts: { keys?: string[]; promoOnly?: boolean }) {
    if (!isAndroidNative()) {
        return { success: false, dismissed: 0, error: 'Alleen beschikbaar op Android.' };
    }
    try {
        return await NotificationAssistantPlugin.dismissNotifications(opts);
    } catch (e: any) {
        return { success: false, dismissed: 0, error: e?.message || 'Kon meldingen niet opruimen.' };
    }
}

export async function setPhoneDoNotDisturb(mode: 'on' | 'off' | 'priority' | 'alarms' | 'total') {
    if (!isAndroidNative()) {
        return { success: false, error: 'Niet Storen is alleen beschikbaar op Android.' };
    }
    try {
        return await DeviceControlPlugin.setDoNotDisturb({ mode });
    } catch (e: any) {
        return { success: false, error: e?.message || 'Kon Niet Storen niet instellen.' };
    }
}

export async function openDndAccessSettings() {
    if (!isAndroidNative()) return { error: 'Alleen beschikbaar op Android.' };
    try {
        return await DeviceControlPlugin.openDndAccessSettings();
    } catch (e: any) {
        return { error: e?.message || 'Kon Niet Storen-instellingen niet openen.' };
    }
}

export async function setPhoneScreenBrightness(opts: { percent?: number; auto?: boolean }) {
    if (!Capacitor.isNativePlatform()) {
        return { success: false, error: 'Schermhelderheid is alleen beschikbaar op Android of iOS.' };
    }
    try {
        return await DeviceControlPlugin.setScreenBrightness(opts);
    } catch (e: any) {
        return { success: false, error: e?.message || 'Kon schermhelderheid niet wijzigen.' };
    }
}

export async function openWriteSettingsAccess() {
    if (!isAndroidNative()) return { error: 'Alleen beschikbaar op Android.' };
    try {
        return await DeviceControlPlugin.openWriteSettingsAccess();
    } catch (e: any) {
        return { error: e?.message || 'Kon helderheidsinstellingen niet openen.' };
    }
}

export async function readPhoneClipboard() {
    try {
        if (isTauriDesktop()) {
            const { readText } = await import('@tauri-apps/plugin-clipboard-manager');
            const text = (await readText()) || '';
            return { hasText: text.length > 0, text };
        }
        if (Capacitor.isNativePlatform()) {
            return await DeviceControlPlugin.readClipboard();
        }
        if (navigator?.clipboard?.readText) {
            const text = await navigator.clipboard.readText();
            return { hasText: text.length > 0, text };
        }
        return { hasText: false, text: '', error: 'Klembord niet toegankelijk.' };
    } catch (e: any) {
        return { hasText: false, text: '', error: e?.message || 'Kon klembord niet lezen.' };
    }
}

export async function writePhoneClipboard(text: string, label = 'Butler') {
    try {
        if (isTauriDesktop()) {
            const { writeText } = await import('@tauri-apps/plugin-clipboard-manager');
            await writeText(text);
            return { success: true, length: text.length };
        }
        if (Capacitor.isNativePlatform()) {
            return await DeviceControlPlugin.writeClipboard({ text, label });
        }
        if (navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return { success: true, length: text.length };
        }
        return { success: false, error: 'Klembord niet beschikbaar.' };
    } catch (e: any) {
        return { success: false, error: e?.message || 'Kon niet naar klembord kopiëren.' };
    }
}

export async function openPhoneSystemPanel(panel: 'internet' | 'wifi' | 'volume' | 'nfc' | 'bluetooth') {
    if (!isAndroidNative()) {
        return { error: 'Systeempaneel is alleen beschikbaar op Android.' };
    }
    try {
        const res = await DeviceControlPlugin.openSystemPanel({ panel });
        return { success: true, ...res };
    } catch (e: any) {
        return { error: e?.message || 'Kon systeempaneel niet openen.' };
    }
}

export async function openDefaultAssistantSettings() {
    if (!isAndroidNative()) return { error: 'Alleen beschikbaar op Android.' };
    try {
        return await DeviceControlPlugin.openDefaultAssistantSettings();
    } catch (e: any) {
        return { error: e?.message || 'Kon assistent-instellingen niet openen.' };
    }
}

export async function listPhoneInstalledApps(query?: string) {
    if (!isAndroidNative()) {
        return { count: 0, apps: [] as Array<{ name: string; packageName: string }> };
    }
    try {
        return await DeviceControlPlugin.listInstalledApps({ query: query || '' });
    } catch {
        return { count: 0, apps: [] as Array<{ name: string; packageName: string }> };
    }
}

export async function getPhoneDeviceContext(): Promise<PhoneDeviceContext | null> {
    if (isTauriDesktop()) {
        try {
            return await invokeTauri<PhoneDeviceContext>('butler_device_context');
        } catch {
            return null;
        }
    }
    if (!Capacitor.isNativePlatform()) return null;
    try {
        return await DeviceControlPlugin.getDeviceContext();
    } catch {
        return null;
    }
}

export async function manageNativeClock(action: 'show_alarms' | 'show_timers' | 'dismiss_alarm' | 'dismiss_timer', message?: string) {
    if (!isAndroidNative()) {
        if (action === 'show_timers') {
            const timers = getActiveTimersAndAlarms().filter(t => t.kind === 'timer');
            return {
                success: true,
                action,
                count: timers.length,
                timers: timers.map(t => ({
                    id: t.id,
                    label: t.label,
                    remaining: formatRemainingTime(t.endsAt),
                    ringing: t.ringing
                }))
            };
        }
        if (action === 'show_alarms') {
            const alarms = getActiveTimersAndAlarms().filter(t => t.kind === 'alarm');
            return {
                success: true,
                action,
                count: alarms.length,
                alarms: alarms.map(a => ({
                    id: a.id,
                    label: a.label,
                    time: `${String(a.hour ?? 0).padStart(2, '0')}:${String(a.minute ?? 0).padStart(2, '0')}`,
                    ringing: a.ringing
                }))
            };
        }
        if (action === 'dismiss_timer') {
            const dismissed = dismissInAppTimersByKind('timer', message);
            return { success: true, action, dismissed };
        }
        if (action === 'dismiss_alarm') {
            const dismissed = dismissInAppTimersByKind('alarm', message);
            return { success: true, action, dismissed };
        }
    }
    try {
        if (action === 'show_alarms') await TimerPlugin.showAlarms();
        else if (action === 'show_timers') await TimerPlugin.showTimers();
        else if (action === 'dismiss_alarm') await TimerPlugin.dismissAlarm({ message });
        else if (action === 'dismiss_timer') await TimerPlugin.dismissTimer();
        return { success: true, action };
    } catch (e: any) {
        return { error: e?.message || 'Klokactie mislukt.' };
    }
}

export async function consumePendingShare(): Promise<SharedPayload | null> {
    if (!isAndroidNative()) return null;
    try {
        const res = await ShareAndNfcPlugin.consumePendingShare();
        return res.hasShare && res.share ? res.share : null;
    } catch {
        return null;
    }
}

export async function consumePendingNfc(): Promise<ScannedNfcTag | null> {
    if (!isAndroidNative()) return null;
    try {
        const res = await ShareAndNfcPlugin.consumePendingNfc();
        return res.hasNfc && res.nfc ? res.nfc : null;
    } catch {
        return null;
    }
}

export async function addShareAndNfcListeners(
    onShare: (payload: SharedPayload) => void,
    onNfc: (tag: ScannedNfcTag) => void
): Promise<() => void> {
    if (!isAndroidNative()) return () => {};
    const handles: Array<{ remove: () => Promise<void> }> = [];
    try {
        handles.push(await ShareAndNfcPlugin.addListener('shareReceived', onShare));
        handles.push(await ShareAndNfcPlugin.addListener('nfcTagScanned', onNfc));
    } catch { }
    return () => {
        for (const h of handles) {
            h.remove().catch(() => {});
        }
    };
}

const NFC_MAPPINGS_KEY = 'butler.nfc_tag_mappings';

export function getNfcMappings(): NfcTagMapping[] {
    try {
        const raw = localStorage.getItem(NFC_MAPPINGS_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export function saveNfcMapping(mapping: NfcTagMapping): NfcTagMapping[] {
    const existing = getNfcMappings().filter(m => m.uid.toUpperCase() !== mapping.uid.toUpperCase());
    const next = [...existing, { ...mapping, uid: mapping.uid.toUpperCase() }];
    try { localStorage.setItem(NFC_MAPPINGS_KEY, JSON.stringify(next)); } catch { }
    return next;
}

export function deleteNfcMapping(uid: string): NfcTagMapping[] {
    const next = getNfcMappings().filter(m => m.uid.toUpperCase() !== uid.toUpperCase());
    try { localStorage.setItem(NFC_MAPPINGS_KEY, JSON.stringify(next)); } catch { }
    return next;
}

export const MAX_INLINE_PDF_BYTES = 15 * 1024 * 1024;
export const MAX_TOTAL_PDF_BYTES = 50 * 1024 * 1024;

/**
 * Uploads a large PDF (15-50 MB) to Google's Gemini Resumable File API:
 * - On Android shared files (`nativeFilePath`): streams directly from Kotlin disk (0 MB WebView RAM!).
 * - On in-app picked files (`rawFile`) or base64 `dataUrl`: uploads binary payload via `fetchWithTimeout`
 *   (uses Tauri native HTTP on Windows to bypass WebView2 CORS header restrictions on `x-goog-upload-url`).
 */
export async function uploadPdfAttachmentToGeminiFileApi(
    att: ChatAttachment,
    apiKey: string
): Promise<{ fileUri: string; mimeType: string }> {
    if (att.fileUri) {
        return { fileUri: att.fileUri, mimeType: att.mimeType || 'application/pdf' };
    }
    const displayName = att.fileName || 'document.pdf';
    const mimeType = att.mimeType || 'application/pdf';

    if (att.nativeFilePath && isAndroidNative()) {
        const res = await ShareAndNfcPlugin.uploadPdfToGeminiFileApi({
            nativeFilePath: att.nativeFilePath,
            apiKey,
            displayName,
            mimeType
        });
        return { fileUri: res.fileUri, mimeType: res.mimeType || mimeType };
    }

    let payloadBytes: Uint8Array;
    if (att.rawFile) {
        payloadBytes = new Uint8Array(await att.rawFile.arrayBuffer());
    } else if (att.dataUrl) {
        const b64 = att.dataUrl.includes('base64,') ? att.dataUrl.split('base64,')[1] : att.dataUrl;
        const binStr = atob(b64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        payloadBytes = bytes;
    } else {
        throw new Error('Geen PDF-inhoud beschikbaar om te uploaden.');
    }

    // Step 1: Start resumable upload session (uses Tauri HTTP on Windows -> zero CORS header stripping!)
    const initRes = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`,
        {
            method: 'POST',
            headers: {
                'X-Goog-Upload-Protocol': 'resumable',
                'X-Goog-Upload-Command': 'start',
                'X-Goog-Upload-Header-Content-Length': String(payloadBytes.byteLength),
                'X-Goog-Upload-Header-Content-Type': mimeType,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ file: { display_name: displayName } })
        },
        30000
    );
    if (!initRes.ok) {
        const errTxt = await initRes.text().catch(() => '');
        throw new Error(`Gemini File API init fout (${initRes.status}): ${errTxt.slice(0, 200)}`);
    }
    const uploadUrl = initRes.headers.get('x-goog-upload-url') || initRes.headers.get('X-Goog-Upload-URL');
    if (!uploadUrl) {
        throw new Error('Gemini File API gaf geen upload-URL terug.');
    }

    // Step 2: Upload & finalize binary PDF (with generous 120s timeout for 15-50 MB files)
    const upRes = await fetchWithTimeout(
        uploadUrl,
        {
            method: 'POST',
            headers: {
                'X-Goog-Upload-Offset': '0',
                'X-Goog-Upload-Command': 'upload, finalize',
                'Content-Type': mimeType
            },
            body: payloadBytes as unknown as BodyInit
        },
        120000
    );
    if (!upRes.ok) {
        const errTxt = await upRes.text().catch(() => '');
        throw new Error(`Gemini File API upload fout (${upRes.status}): ${errTxt.slice(0, 200)}`);
    }
    const data = await upRes.json();
    const fileObj = data?.file || data;
    if (!fileObj?.uri) {
        throw new Error('Gemini File API gaf geen geldige file URI terug.');
    }
    return { fileUri: fileObj.uri, mimeType: fileObj.mimeType || mimeType };
}

/**
 * Prepares any browser/camera File:
 * - Images -> <=1280px JPEG dataUrl
 * - PDFs <= 15 MB -> native inline PDF dataUrl (zero JPEG quality loss, full document!)
 * - PDFs 15-50 MB -> binary File reference uploaded via Gemini Resumable File API (0 MB base64 bloat!)
 */
export async function prepareAttachmentFromFile(file: File): Promise<ChatAttachment> {
    if (file.type === 'application/pdf') {
        if (file.size > MAX_TOTAL_PDF_BYTES) {
            throw new Error('PDF is groter dan 50 MB. Kies een compacter document.');
        }
        if (file.size > MAX_INLINE_PDF_BYTES) {
            // 15-50 MB: keep binary File object for Gemini Resumable File API streaming!
            return {
                kind: 'pdf',
                mimeType: 'application/pdf',
                fileName: file.name || 'document.pdf',
                rawFile: file,
                sizeBytes: file.size
            };
        }
        const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(new Error('Kon PDF niet lezen.'));
            reader.readAsDataURL(file);
        });
        return {
            kind: 'pdf',
            mimeType: 'application/pdf',
            fileName: file.name || 'document.pdf',
            dataUrl,
            sizeBytes: file.size
        };
    }

    if (!file.type.startsWith('image/')) {
        throw new Error('Alleen foto\'s (JPG/PNG/WebP) en PDF-documenten worden ondersteund.');
    }

    const rawUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Kon afbeelding niet lezen.'));
        reader.readAsDataURL(file);
    });

    const dataUrl = await new Promise<string>((resolve) => {
        const img = new Image();
        img.onload = () => {
            const maxDim = 1280;
            let w = img.width;
            let h = img.height;
            if (w > maxDim || h > maxDim) {
                const ratio = Math.min(maxDim / w, maxDim / h);
                w = Math.round(w * ratio);
                h = Math.round(h * ratio);
            }
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                resolve(rawUrl);
                return;
            }
            ctx.drawImage(img, 0, 0, w, h);
            resolve(canvas.toDataURL('image/jpeg', 0.82));
        };
        img.onerror = () => resolve(rawUrl);
        img.src = rawUrl;
    });

    return { kind: 'image', mimeType: 'image/jpeg', fileName: file.name || 'foto.jpg', dataUrl };
}
