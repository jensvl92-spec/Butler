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
 * Get a valid access token.
 */
async function getAccessToken(userId: string): Promise<string> {
    return getValidOAuthToken(userId, 'google');
}



/**
 * Search for music on YouTube.
 */
export async function searchYouTubeMusic(userId: string, query: string, log: (msg: string) => void = () => { }) {
    try {
        log(`[YouTubeService] Searching for "${query}"...`);
        const token = await getAccessToken(userId);

        // Loosen search by removing videoCategoryId=10 and adding "music" if needed
        const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&q=${encodeURIComponent(query)}&type=video&maxResults=3`;

        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        const data = await response.json();

        if (data.error) {
            log(`[YouTubeService] API Error: ${data.error.message}`);
            return [];
        }

        if (!data.items || data.items.length === 0) {
            log(`[YouTubeService] No results found for query: "${query}"`);
            log(`[YouTubeService] Full Response: ${JSON.stringify(data).substring(0, 200)}...`);
            return [];
        }

        log(`[YouTubeService] Found ${data.items.length} items.`);
        return data.items.map((video: any) => ({
            title: video.snippet.title,
            videoId: video.id.videoId,
            url: `https://music.youtube.com/watch?v=${video.id.videoId}`,
            appLink: `youtube-music://watch?v=${video.id.videoId}`
        }));
    } catch (e: any) {
        log(`[YouTubeService] Exception: ${e.message}`);
        console.error('[YouTubeService] Error:', e);
        return [];
    }
}
