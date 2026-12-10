import { getValidOAuthToken } from "./oauth-token-helper.ts";

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GOOGLE_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') || '';
const GOOGLE_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') || '';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

/**
 * Set app-level user context for RLS enforcement.
 * This ensures RLS policies can verify the user even when using service role.
 */
async function setAppUserContext(userId: string): Promise<void> {
    await supabaseAdmin.rpc('set_app_user', { p_user_id: userId });
}

interface GoogleToken {
    access_token: string;
    refresh_token: string;
    expires_at: string;
}

/**
 * Get a valid access token for the user.
 */
async function getAccessToken(userId: string): Promise<string> {
    return getValidOAuthToken(userId, 'google');
}



export async function getUpcomingEvents(userId: string, limit: number = 10) {
    try {
        const token = await getAccessToken(userId);

        const now = new Date().toISOString();
        const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${now}&maxResults=${limit}&orderBy=startTime&singleEvents=true`;

        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        const data = await response.json();
        if (data.error) throw new Error(data.error.message);

        const items = Array.isArray(data?.items) ? data.items : [];
        return items.map((event: any) => ({
            id: event.id,
            summary: event.summary,
            start: event.start?.dateTime || event.start?.date,
            end: event.end?.dateTime || event.end?.date,
            location: event.location,
            description: event.description
        }));
    } catch (e: any) {
        console.error('[CalendarService] Error:', e);
        return [];
    }
}

function addMinutesToWallClock(localIso: string, durationMinutes: number): string {
    const m = localIso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
    if (!m) {
        return new Date(Date.now() + durationMinutes * 60000).toISOString().replace('Z', '');
    }
    const utcMs = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) + durationMinutes * 60000;
    const d = new Date(utcMs);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export async function createEvent(userId: string, summary: string, startTime: string, durationMinutes: number = 60, timezone?: string) {
    const token = await getAccessToken(userId);

    let startDateTime = startTime.includes('T') ? startTime : `${startTime}T09:00:00`;
    if (/T\d{2}:\d{2}$/.test(startDateTime)) {
        startDateTime += ':00';
    }

    let startObj: any;
    let endObj: any;

    if (timezone) {
        const cleanStart = startDateTime.replace(/Z$/i, '');
        const cleanEnd = addMinutesToWallClock(cleanStart, durationMinutes);
        startObj = { dateTime: cleanStart, timeZone: timezone };
        endObj = { dateTime: cleanEnd, timeZone: timezone };
    } else {
        const start = new Date(startDateTime);
        const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
        startObj = { dateTime: start.toISOString() };
        endObj = { dateTime: end.toISOString() };
    }

    const response = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            summary,
            start: startObj,
            end: endObj
        })
    });

    const data = await response.json();
    if (data.error) throw new Error(data.error.message);
    return data;
}

export async function updateEvent(userId: string, eventId: string, summary: string, startTime: string, durationMinutes: number = 60, timezone?: string) {
    const token = await getAccessToken(userId);

    let startObj: any;
    let endObj: any;
    if (timezone) {
        let cleanStart = (startTime.includes('T') ? startTime : `${startTime}T09:00:00`).replace(/Z$/i, '');
        if (/T\d{2}:\d{2}$/.test(cleanStart)) cleanStart += ':00';
        startObj = { dateTime: cleanStart, timeZone: timezone };
        endObj = { dateTime: addMinutesToWallClock(cleanStart, durationMinutes), timeZone: timezone };
    } else {
        const start = new Date(startTime);
        const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
        startObj = { dateTime: start.toISOString() };
        endObj = { dateTime: end.toISOString() };
    }

    const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, {
        method: 'PATCH',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            summary,
            start: startObj,
            end: endObj
        })
    });

    const data = await response.json();
    if (data.error) throw new Error(data.error.message);
    return data;
}

export async function deleteEvent(userId: string, eventId: string) {
    const token = await getAccessToken(userId);

    const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, {
        method: 'DELETE',
        headers: {
            'Authorization': `Bearer ${token}`
        }
    });

    if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error?.message || 'Failed to delete event');
    }

    return true;
}
