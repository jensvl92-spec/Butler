import { Contacts } from '@capacitor-community/contacts';
import { Capacitor } from '@capacitor/core';

export interface ContactInfo {
    id: string;
    name: string;
    phone: string;
    email?: string;
    birthday?: string;
}

function normalizeName(str: string): string {
    return str
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, '');
}

function formatBirthday(b: any): string | undefined {
    if (!b) return undefined;
    if (typeof b === 'string') return b;
    const day = b.day ? String(b.day).padStart(2, '0') : '';
    const month = b.month ? String(b.month).padStart(2, '0') : '';
    const year = b.year ? String(b.year) : '';
    if (day && month) return year ? `${day}-${month}-${year}` : `${day}-${month}`;
    return undefined;
}

/**
 * Check or request contacts permission from the user.
 */
export async function requestContactsPermission(): Promise<boolean> {
    if (!Capacitor.isNativePlatform()) return false;
    try {
        const current = await Contacts.checkPermissions();
        if (current.contacts === 'granted') return true;
        const permission = await Contacts.requestPermissions();
        return permission.contacts === 'granted';
    } catch (e) {
        console.error('[Contacts] Permission request failed', e);
        return false;
    }
}

/**
 * Search for a contact by name (returns phone, email & birthday when present).
 */
export async function findContactDetails(searchTerm: string, requirePhone = false): Promise<ContactInfo | null> {
    const trimmed = (searchTerm || '').trim();
    if (!trimmed) return null;

    try {
        const hasPermission = await requestContactsPermission();
        if (!hasPermission) return null;

        const result = await Contacts.getContacts({
            projection: {
                name: true,
                phones: true,
                emails: true,
                birthday: true
            }
        });

        const contacts = (result.contacts || []).filter(c => {
            if (!requirePhone) return Boolean((c.name?.display || '').trim());
            return Array.isArray(c.phones) && c.phones.some(p => (p.number || '').trim().length > 0);
        });
        if (contacts.length === 0) return null;

        const lowerSearch = trimmed.toLowerCase();
        const normalizedSearch = normalizeName(trimmed);

        let match = contacts.find(c => (c.name?.display || '').trim().toLowerCase() === lowerSearch);
        if (!match) {
            match = contacts.find(c => (c.name?.display || '').trim().toLowerCase().startsWith(lowerSearch));
        }
        if (!match) {
            match = contacts.find(c => (c.name?.display || '').trim().toLowerCase().includes(lowerSearch));
        }
        if (!match && normalizedSearch.length >= 2) {
            match = contacts.find(c => {
                const normName = normalizeName(c.name?.display || '');
                if (normName.length < 2) return false;
                if (normName === normalizedSearch || normName.includes(normalizedSearch)) return true;
                return normName.length >= 3 && normalizedSearch.includes(normName);
            });
        }

        if (match) {
            const firstPhone = (match.phones || []).find(p => (p.number || '').trim().length > 0)?.number?.trim() || '';
            const firstEmail = (match.emails || []).find(e => (e.address || '').trim().length > 0)?.address?.trim();
            return {
                id: match.contactId,
                name: match.name?.display || 'Onbekend',
                phone: firstPhone,
                email: firstEmail,
                birthday: formatBirthday((match as any).birthday)
            };
        }

        return null;
    } catch (e) {
        console.error('[Contacts] Search failed', e);
        return null;
    }
}

/**
 * Search for a contact with a valid phone number by name (accent-aware fuzzy match).
 */
export async function findContactByName(searchTerm: string): Promise<ContactInfo | null> {
    return findContactDetails(searchTerm, true);
}

/**
 * Find contacts with upcoming birthdays within the next N days (default 30).
 */
export async function findUpcomingBirthdays(withinDays = 30): Promise<Array<{ name: string; birthday: string; daysUntil: number }>> {
    try {
        const hasPermission = await requestContactsPermission();
        if (!hasPermission) return [];

        const result = await Contacts.getContacts({
            projection: { name: true, birthday: true }
        });

        const now = new Date();
        const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const upcoming: Array<{ name: string; birthday: string; daysUntil: number }> = [];

        for (const c of result.contacts || []) {
            const b: any = (c as any).birthday;
            if (!b || !b.month || !b.day) continue;
            let next = new Date(now.getFullYear(), b.month - 1, b.day);
            if (next.getTime() < todayMidnight) {
                next = new Date(now.getFullYear() + 1, b.month - 1, b.day);
            }
            const diffDays = Math.round((next.getTime() - todayMidnight) / (1000 * 60 * 60 * 24));
            if (diffDays <= withinDays) {
                upcoming.push({
                    name: c.name?.display || 'Onbekend',
                    birthday: formatBirthday(b) || `${b.day}-${b.month}`,
                    daysUntil: diffDays
                });
            }
        }
        return upcoming.sort((a, b) => a.daysUntil - b.daysUntil).slice(0, 15);
    } catch {
        return [];
    }
}

/**
 * Get all contacts with phone numbers.
 */
export async function getAllContacts(): Promise<ContactInfo[]> {
    try {
        const hasPermission = await requestContactsPermission();
        if (!hasPermission) return [];

        const result = await Contacts.getContacts({
            projection: {
                name: true,
                phones: true,
                emails: true,
                birthday: true
            }
        });

        return (result.contacts || [])
            .filter(c => Array.isArray(c.phones) && c.phones.some(p => (p.number || '').trim().length > 0))
            .map(c => ({
                id: c.contactId,
                name: c.name?.display || 'Onbekend',
                phone: (c.phones!.find(p => (p.number || '').trim().length > 0)?.number || '').trim(),
                email: (c.emails || []).find(e => (e.address || '').trim().length > 0)?.address?.trim(),
                birthday: formatBirthday((c as any).birthday)
            }));
    } catch (e) {
        console.error('[Contacts] Get all failed', e);
        return [];
    }
}
