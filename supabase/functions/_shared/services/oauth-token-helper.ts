/**
 * Unified Encrypted OAuth Token Helper for Server-Side Services
 *
 * Centralizes token retrieval, AES-256-GCM decryption (`_shared/crypto.ts`),
 * automatic OAuth2 refresh, and re-encryption on write for Google & Spotify.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { encryptSecret, decryptSecret } from "../crypto.ts";

const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CLIENT_ID") || "";
const GOOGLE_CLIENT_SECRET = Deno.env.get("GOOGLE_CLIENT_SECRET") || "";
const SPOTIFY_CLIENT_ID = Deno.env.get("SPOTIFY_CLIENT_ID") || "";
const SPOTIFY_CLIENT_SECRET = Deno.env.get("SPOTIFY_CLIENT_SECRET") || "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

export async function getValidOAuthToken(userId: string, provider: "google" | "spotify"): Promise<string> {
    await supabaseAdmin.rpc("set_app_user", { p_user_id: userId });

    const { data: tokenData, error } = await supabaseAdmin
        .from("user_tokens")
        .select("access_token, refresh_token, expires_at")
        .eq("user_id", userId)
        .eq("provider", provider)
        .single();

    if (error || !tokenData) {
        throw new Error(provider === "spotify" ? "Spotify not connected." : "Google account not connected.");
    }

    const currentAccess = await decryptSecret(tokenData.access_token);
    const currentRefresh = await decryptSecret(tokenData.refresh_token);
    const expiresAt = tokenData.expires_at ? new Date(tokenData.expires_at).getTime() : 0;

    if (currentAccess && expiresAt > Date.now() + 5 * 60 * 1000) {
        return currentAccess;
    }

    if (!currentRefresh) {
        throw new Error(`Missing refresh token for ${provider}. Please reconnect in Settings.`);
    }

    let newAccess = "";
    let newRefresh = currentRefresh;
    let expiresIn = 3600;

    if (provider === "google") {
        const res = await fetch("https://oauth2.googleapis.com/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: currentRefresh,
                client_id: GOOGLE_CLIENT_ID,
                client_secret: GOOGLE_CLIENT_SECRET
            })
        });
        const newData = await res.json();
        if (!res.ok || newData.error || !newData.access_token) {
            throw new Error(`Failed to refresh Google token: ${newData.error_description || newData.error || res.status}`);
        }
        newAccess = newData.access_token;
        if (newData.refresh_token) newRefresh = newData.refresh_token;
        expiresIn = Number(newData.expires_in) || 3600;
    } else {
        const res = await fetch("https://accounts.spotify.com/api/token", {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Authorization: `Basic ${btoa(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`)}`
            },
            body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: currentRefresh
            })
        });
        const newData = await res.json();
        if (!res.ok || newData.error || !newData.access_token) {
            throw new Error(`Failed to refresh Spotify token: ${newData.error_description || newData.error || res.status}`);
        }
        newAccess = newData.access_token;
        if (newData.refresh_token) newRefresh = newData.refresh_token;
        expiresIn = Number(newData.expires_in) || 3600;
    }

    const newExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    await supabaseAdmin
        .from("user_tokens")
        .update({
            access_token: await encryptSecret(newAccess),
            refresh_token: await encryptSecret(newRefresh),
            expires_at: newExpiresAt,
            updated_at: new Date().toISOString()
        })
        .eq("user_id", userId)
        .eq("provider", provider);

    return newAccess;
}
