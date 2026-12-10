import { getValidOAuthToken } from "./oauth-token-helper.ts";

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SPOTIFY_CLIENT_ID = Deno.env.get('SPOTIFY_CLIENT_ID') || '';
const SPOTIFY_CLIENT_SECRET = Deno.env.get('SPOTIFY_CLIENT_SECRET') || '';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

/**
 * Set app-level user context for RLS enforcement.
 */
async function setAppUserContext(userId: string): Promise<void> {
    await supabaseAdmin.rpc('set_app_user', { p_user_id: userId });
}

interface SpotifyToken {
    access_token: string;
    refresh_token: string;
    expires_at: string;
}

/**
 * Get a valid access token for the user.
 * Refreshes the token if it's expired.
 */
async function getAccessToken(userId: string): Promise<string> {
    return getValidOAuthToken(userId, 'spotify');
}

/**
 * Helper to get the first available User ID.
 * In a multi-user system, this would come from the context.
 */


export async function getPlaybackState(userId: string) {
    try {
        const token = await getAccessToken(userId);

        const response = await fetch('https://api.spotify.com/v1/me/player', {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        if (response.status === 204) return null; // No content = not playing

        const data = await response.json();
        return {
            is_playing: data.is_playing,
            track: data.item?.name,
            artist: Array.isArray(data.item?.artists) ? data.item.artists.map((a: any) => a.name).join(', ') : (data.item?.show?.name || ''),
            album: data.item?.album?.name,
            device: data.device?.name,
            volume: data.device?.volume_percent
        };
    } catch (e: any) {
        console.error('[SpotifyService] Error fetching state:', e);
        return null;
    }
}

export async function searchAndPlay(userId: string, query: string, log: (msg: string) => void = console.log) {
    const token = await getAccessToken(userId);

    if (!query || !query.trim()) {
        const resumeRes = await fetch('https://api.spotify.com/v1/me/player/play', {
            method: 'PUT',
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!resumeRes.ok && resumeRes.status !== 204) {
            throw new Error(`Spotify resume failed (${resumeRes.status})`);
        }
        return 'Resumed Spotify playback.';
    }

    log(`[Spotify] Searching for "${query}"...`);

    const searchRes = await fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track,album,artist&limit=1`, {
        headers: { 'Authorization': `Bearer ${token}` }
    });
    const searchData = await searchRes.json();

    let uri = '';
    let name = '';
    let type = '';

    if (searchData.tracks?.items?.length) {
        uri = searchData.tracks.items[0].uri;
        name = `${searchData.tracks.items[0].name} by ${searchData.tracks.items[0].artists?.[0]?.name || 'Unknown'}`;
        type = 'track';
    } else if (searchData.albums?.items?.length) {
        uri = searchData.albums.items[0].uri;
        name = searchData.albums.items[0].name;
        type = 'album';
    } else if (searchData.artists?.items?.length) {
        uri = searchData.artists.items[0].uri;
        name = searchData.artists.items[0].name;
        type = 'artist';
    } else {
        throw new Error('No music found matching your request.');
    }

    log(`[Spotify] Found ${type}: "${name}". Playing...`);

    const playBody: any = type === 'track' ? { uris: [uri] } : { context_uri: uri };

    const playRes = await fetch('https://api.spotify.com/v1/me/player/play', {
        method: 'PUT',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(playBody)
    });

    if (playRes.status === 404) {
        throw new Error('No active device found. Open Spotify on a device first.');
    } else if (!playRes.ok && playRes.status !== 204) {
        const err = await playRes.json().catch(() => ({}));
        throw new Error(`Spotify error: ${err.error?.message || playRes.statusText}`);
    }

    return `Playing "${name}" on Spotify.`;
}

export async function pause(userId: string) {
    const token = await getAccessToken(userId);
    const res = await fetch('https://api.spotify.com/v1/me/player/pause', {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok && res.status !== 204) throw new Error(`Spotify pause failed (${res.status})`);
    return 'Paused Spotify.';
}

export async function next(userId: string) {
    const token = await getAccessToken(userId);
    const res = await fetch('https://api.spotify.com/v1/me/player/next', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok && res.status !== 204) throw new Error(`Spotify next failed (${res.status})`);
    return 'Skipped to next track.';
}

export async function previous(userId: string) {
    const token = await getAccessToken(userId);
    const res = await fetch('https://api.spotify.com/v1/me/player/previous', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok && res.status !== 204) throw new Error(`Spotify previous failed (${res.status})`);
    return 'Skipped to previous track.';
}
