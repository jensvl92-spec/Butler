/**
 * Home Assistant Event Webhook - Real-Time Event-Driven Proactive Trigger
 *
 * Allows Home Assistant automations / rest_command to push critical real-time events
 * directly to Butler (<1s latency, zero polling) authenticated via per-connection
 * `x-butler-webhook-secret` header (256-bit random token stored on `ha_connections`).
 *
 * Supported event types:
 *  - `arrival` / `departure` (presence changes)
 *  - `appliance_done` (washer, dryer, dishwasher finished)
 *  - `energy_price_low` / `energy_price_high` (dynamic tariff spikes/dips)
 *  - `security_alert` / `door_left_open` / `water_leak` / `smoke`
 *  - `custom` (any custom Home Assistant trigger + optional message/title)
 */

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { CORS_HEADERS } from "../_shared/auth.ts";
import { sendFCM } from "../_shared/firebase.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Per-entity cooldown to prevent push storms from flapping HA sensors
const COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes (bypassed for security_alert/water_leak/smoke)
const URGENT_EVENTS = new Set(["security_alert", "water_leak", "smoke", "panic"]);

function json(data: unknown, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
    });
}

function timingSafeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

interface WebhookPayload {
    event_type: string;
    entity_id?: string;
    friendly_name?: string;
    old_state?: string;
    new_state?: string;
    title?: string;
    message?: string;
    priority?: "normal" | "high" | "critical";
    data?: Record<string, unknown>;
}

Deno.serve(async (req: Request) => {
    if (req.method === "OPTIONS") {
        return new Response(null, { headers: CORS_HEADERS });
    }
    if (req.method !== "POST") {
        return json({ error: "Method not allowed. Use POST." }, 405);
    }

    try {
        const secret = (req.headers.get("x-butler-webhook-secret") || "").trim();
        if (!secret || secret.length < 32) {
            return json({ error: "Missing or invalid x-butler-webhook-secret header." }, 401);
        }

        const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

        // Look up connection by webhook_secret (unique indexed) + constant-time verify
        const { data: conn, error: connErr } = await supabase
            .from("ha_connections")
            .select("id, user_id, name, fcm_token, webhook_secret")
            .eq("webhook_secret", secret)
            .maybeSingle();

        if (connErr || !conn || !conn.webhook_secret || !timingSafeEqual(secret, conn.webhook_secret)) {
            return json({ error: "Unauthorized webhook secret." }, 401);
        }

        const body: WebhookPayload = await req.json().catch(() => ({} as WebhookPayload));
        const eventType = String(body.event_type || "").trim().toLowerCase();
        if (!eventType || eventType.length > 64) {
            return json({ error: "Valid event_type is required (e.g. arrival, appliance_done, energy_price_low, door_left_open, security_alert)." }, 400);
        }

        const entityId = body.entity_id ? String(body.entity_id).slice(0, 128) : null;
        const friendlyName = body.friendly_name ? String(body.friendly_name).slice(0, 128) : (entityId || "Apparaat");
        const isUrgent = URGENT_EVENTS.has(eventType) || body.priority === "critical";

        // Cooldown deduplication for non-urgent events
        if (!isUrgent && entityId) {
            const cutoff = new Date(Date.now() - COOLDOWN_MS).toISOString();
            const { data: recent } = await supabase
                .from("ha_webhook_events")
                .select("id")
                .eq("connection_id", conn.id)
                .eq("event_type", eventType)
                .eq("entity_id", entityId)
                .gte("created_at", cutoff)
                .limit(1);

            if (recent && recent.length > 0) {
                return json({ success: true, deduplicated: true, message: "Event within 10m cooldown window." });
            }
        }

        // Build contextual Dutch notification + optional suggestion
        let notifTitle = body.title || "Butler Melding";
        let notifBody = body.message || "";
        let category = "HA_EVENT";
        let createSuggestion = false;

        switch (eventType) {
            case "appliance_done":
                notifTitle = body.title || `${friendlyName} is klaar`;
                notifBody = body.message || `${friendlyName} heeft het programma afgerond.`;
                break;
            case "energy_price_low":
                notifTitle = body.title || "Goedkoop energietarief nu";
                notifBody = body.message || `De stroomprijs is nu laag (${body.new_state || "dal"}). Goed moment om zware apparaten of de lader te starten.`;
                category = "PROACTIVE_HABIT";
                createSuggestion = true;
                break;
            case "energy_price_high":
                notifTitle = body.title || "Hoog energietarief";
                notifBody = body.message || `De stroomprijs piekt (${body.new_state || "piek"}). Zal ik niet-essentiële verbruikers pauzeren?`;
                category = "PROACTIVE_HABIT";
                createSuggestion = true;
                break;
            case "door_left_open":
                notifTitle = body.title || `${friendlyName} staat nog open`;
                notifBody = body.message || `${friendlyName} staat al een tijdje open.`;
                break;
            case "arrival":
                notifTitle = body.title || "Welkom thuis";
                notifBody = body.message || `${friendlyName} is thuisgekomen.`;
                break;
            case "departure":
                notifTitle = body.title || "Vertrek gedetecteerd";
                notifBody = body.message || `${friendlyName} is vertrokken. Ik houd het huis in de gaten.`;
                break;
            case "security_alert":
            case "water_leak":
            case "smoke":
            case "panic":
                notifTitle = body.title || `URGENT: ${friendlyName}`;
                notifBody = body.message || `Kritieke melding gedetecteerd op ${friendlyName} (${body.new_state || eventType}).`;
                category = "SECURITY_ALERT";
                break;
            default:
                notifBody = notifBody || `Event '${eventType}' ontvangen van ${friendlyName}${body.new_state ? ` (${body.new_state})` : ""}.`;
                break;
        }

        // 1. Check matching learned correlations for proactive suggestion
        let matchedCorrelation: any = null;
        if (entityId) {
            const { data: corrs } = await supabase
                .from("behavior_correlations")
                .select("*")
                .eq("connection_id", conn.id)
                .eq("trigger_entity_id", entityId)
                .gte("confidence", 0.7)
                .order("confidence", { ascending: false })
                .limit(1);
            if (corrs && corrs.length > 0) {
                matchedCorrelation = corrs[0];
                createSuggestion = true;
            }
        }

        // 2. Optionally store proactive suggestion card in `suggestions` (pushed live via Realtime!)
        if (createSuggestion) {
            await supabase.from("suggestions").insert({
                connection_id: conn.id,
                title: matchedCorrelation?.title || notifTitle,
                description: matchedCorrelation?.description || notifBody,
                status: "pending",
                actions: matchedCorrelation
                    ? [{
                        entity_id: matchedCorrelation.action_entity_id,
                        service: matchedCorrelation.action_service,
                        data: matchedCorrelation.action_data || {}
                    }]
                    : [],
                metadata: {
                    source: "ha_event_webhook",
                    event_type: eventType,
                    entity_id: entityId
                }
            });
        }

        // 3. Deliver high-priority FCM push notification to Android
        let fcmSent = false;
        if (conn.fcm_token) {
            const fcmRes = await sendFCM(conn.fcm_token, notifTitle, notifBody, category, {
                type: createSuggestion ? "suggestions" : "ha_event",
                event_type: eventType,
                entity_id: entityId || ""
            });
            fcmSent = Boolean(fcmRes);
        }

        // 4. Record audit event in ha_webhook_events
        await supabase.from("ha_webhook_events").insert({
            connection_id: conn.id,
            event_type: eventType,
            entity_id: entityId,
            old_state: body.old_state ? String(body.old_state).slice(0, 64) : null,
            new_state: body.new_state ? String(body.new_state).slice(0, 64) : null,
            payload: (body.data && typeof body.data === "object") ? body.data : {},
            handled_action: fcmSent ? "fcm_notified" : (createSuggestion ? "suggestion_created" : "logged")
        });

        return json({
            success: true,
            connection_id: conn.id,
            event_type: eventType,
            fcm_sent: fcmSent,
            suggestion_created: createSuggestion
        });
    } catch (err: any) {
        console.error("[HA-Webhook] Error:", err);
        return json({ error: err?.message || "Internal webhook error" }, 500);
    }
});
