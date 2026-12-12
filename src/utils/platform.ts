import { Capacitor } from '@capacitor/core';

export type PlatformKind = 'android' | 'ios' | 'windows' | 'web';

export function isTauriDesktop(): boolean {
    if (typeof window === 'undefined') return false;
    return '__TAURI_INTERNALS__' in (window as any) || '__TAURI__' in (window as any);
}

export function isAndroidNative(): boolean {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function isIOSNative(): boolean {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios';
}

export function isCapacitorNative(): boolean {
    return Capacitor.isNativePlatform();
}

export function getPlatformKind(): PlatformKind {
    if (isTauriDesktop()) return 'windows';
    if (isAndroidNative()) return 'android';
    if (isIOSNative()) return 'ios';
    return 'web';
}

export interface PlatformCapabilities {
    kind: PlatformKind;
    floatingOverlay: boolean;
    notificationListener: boolean;
    systemDnd: boolean;
    systemBrightness: boolean;
    nfc: boolean;
    nativeClock: boolean;
    windowsGlobalShortcut: boolean;
    nativeHttpBypass: boolean;
    iosSiriShortcuts: boolean;
    deepLinkOAuth: boolean;
}

export function getPlatformCapabilities(): PlatformCapabilities {
    const kind = getPlatformKind();
    return {
        kind,
        floatingOverlay: kind === 'android',
        notificationListener: kind === 'android',
        systemDnd: kind === 'android',
        systemBrightness: kind === 'android' || kind === 'ios',
        nfc: kind === 'android',
        nativeClock: kind === 'android',
        windowsGlobalShortcut: kind === 'windows',
        nativeHttpBypass: kind === 'android' || kind === 'ios' || kind === 'windows',
        iosSiriShortcuts: kind === 'ios',
        deepLinkOAuth: kind === 'android' || kind === 'ios' || kind === 'windows'
    };
}
