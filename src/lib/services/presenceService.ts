import { registerPlugin } from '@capacitor/core';
import { isAndroidNative } from '../../utils/platform';
import { logger } from '../../utils/logger';

export interface NativePresenceStatus {
    enabled: boolean;
    state: 'home' | 'not_home' | 'unknown' | string;
    entityId: string;
    devId: string;
    homeLat?: number | null;
    homeLon?: number | null;
    radiusMeters: number;
    homeWifiSsid: string;
    currentWifiSsid: string;
    isOnHomeWifi: boolean;
    fineLocationGranted: boolean;
    backgroundLocationGranted: boolean;
    batteryUnrestricted: boolean;
    lastSyncMs: number;
    lastReason: string;
    lastError: string;
    geofenceRegistered?: boolean;
    geofenceWarning?: string;
    syncSuccess?: boolean;
    syncError?: string;
    learnedSsid?: string;
}

interface PresencePluginInterface {
    getStatus(): Promise<NativePresenceStatus>;
    configureAndStart(opts: {
        enabled?: boolean;
        homeLat?: number;
        homeLon?: number;
        radiusMeters?: number;
        homeWifiSsid?: string;
        devId?: string;
        hostName?: string;
        haUrl?: string;
        haFallbackUrl?: string;
        haToken?: string;
    }): Promise<NativePresenceStatus>;
    updateCredentialsOnly(opts: {
        homeLat?: number;
        homeLon?: number;
        haUrl?: string;
        haFallbackUrl?: string;
        haToken?: string;
    }): Promise<NativePresenceStatus>;
    stop(): Promise<NativePresenceStatus>;
    learnCurrentWifiAsHome(): Promise<NativePresenceStatus>;
    syncNow(): Promise<NativePresenceStatus>;
    requestLocationPermissions(): Promise<NativePresenceStatus>;
    requestBatteryExemption(): Promise<NativePresenceStatus>;
}

const PresencePlugin = registerPlugin<PresencePluginInterface>('PresencePlugin');

export async function getNativePresenceStatus(): Promise<NativePresenceStatus | null> {
    if (!isAndroidNative()) return null;
    try {
        return await PresencePlugin.getStatus();
    } catch (e) {
        logger.warn('[Presence] getStatus unavailable:', e);
        return null;
    }
}

export async function configureAndStartPresence(opts: {
    enabled?: boolean;
    homeLat?: number;
    homeLon?: number;
    radiusMeters?: number;
    homeWifiSsid?: string;
    devId?: string;
    hostName?: string;
    haUrl?: string;
    haFallbackUrl?: string;
    haToken?: string;
}): Promise<NativePresenceStatus | null> {
    if (!isAndroidNative()) return null;
    return await PresencePlugin.configureAndStart(opts);
}

export async function syncPresenceCredentialsToNative(opts: {
    homeLat?: number;
    homeLon?: number;
    haUrl?: string;
    haFallbackUrl?: string;
    haToken?: string;
}): Promise<void> {
    if (!isAndroidNative()) return;
    try {
        await PresencePlugin.updateCredentialsOnly(opts);
    } catch { }
}

export async function stopNativePresence(): Promise<NativePresenceStatus | null> {
    if (!isAndroidNative()) return null;
    return await PresencePlugin.stop();
}

export async function learnHomeWifiSsid(): Promise<NativePresenceStatus | null> {
    if (!isAndroidNative()) return null;
    return await PresencePlugin.learnCurrentWifiAsHome();
}

export async function syncNativePresenceNow(): Promise<NativePresenceStatus | null> {
    if (!isAndroidNative()) return null;
    return await PresencePlugin.syncNow();
}

export async function requestPresenceLocationPermissions(): Promise<NativePresenceStatus | null> {
    if (!isAndroidNative()) return null;
    return await PresencePlugin.requestLocationPermissions();
}

export async function requestPresenceBatteryExemption(): Promise<NativePresenceStatus | null> {
    if (!isAndroidNative()) return null;
    return await PresencePlugin.requestBatteryExemption();
}
