import { getValidOAuthToken } from "./oauth-token-helper.ts";

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GOOGLE_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') || '';
const GOOGLE_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') || '';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

/**
 * Set app-level user context for RLS enforcement.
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



/**
 * Fetch unread emails.
 */
export async function getUnreadEmails(userId: string, limit: number = 5) {
    try {
        const token = await getAccessToken(userId);

        const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=is:unread&maxResults=${limit}`;

        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        const data = await response.json();
        if (!data.messages) return [];

        const emails = (await Promise.all(data.messages.map(async (msg: any) => {
            const detailRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msg.id)}`, {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (!detailRes.ok) return null;
            const detail = await detailRes.json().catch(() => null);
            const headers = Array.isArray(detail?.payload?.headers) ? detail.payload.headers : [];
            const subject = headers.find((h: any) => h.name === 'Subject')?.value || '(No Subject)';
            const from = headers.find((h: any) => h.name === 'From')?.value || '(Unknown)';
            const snippet = detail?.snippet || '';

            return { id: msg.id, from, subject, snippet };
        }))).filter(Boolean);

        return emails;
    } catch (e: any) {
        console.error('[EmailService] Error:', e);
        return [];
    }
}

/**
 * Send an email.
 */
export async function sendEmail(userId: string, to: string, subject: string, body: string) {
    const token = await getAccessToken(userId);

    // Strip CR/LF from headers to prevent SMTP header injection
    const safeTo = to.replace(/[\r\n]+/g, ' ').trim();
    const safeSubject = subject.replace(/[\r\n]+/g, ' ').trim();
    const rawEmail = `To: ${safeTo}\r\nSubject: ${safeSubject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`;

    // Proper UTF-8 -> Base64URL encoding (supports Dutch accents, € symbol, emojis)
    const bytes = new TextEncoder().encode(rawEmail);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    const encodedEmail = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

    const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            raw: encodedEmail
        })
    });

    const data = await response.json();
    if (data.error) throw new Error(data.error.message);

    return data;
}
