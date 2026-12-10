/**
 * Server-Side Token & Voice Usage Metering + Spend-Cap Guardrail
 *
 * Uses integer micro-USD ($1.00 = 1,000,000 micro-USD) to prevent floating-point drift
 * and prepare Butler for both BYOK analytics and pay-as-you-go token billing.
 */

import { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

// Approximate provider pricing in USD per 1,000,000 tokens (input / output)
const MODEL_PRICING_PER_1M: Array<{ match: RegExp; inputUsd: number; outputUsd: number }> = [
    { match: /gemini-2\.5-flash-lite|gemini-2\.0-flash-lite/i, inputUsd: 0.075, outputUsd: 0.30 },
    { match: /gemini-3-flash|gemini-2\.5-flash|gemini-2\.0-flash/i, inputUsd: 0.15, outputUsd: 0.60 },
    { match: /gemini-3-pro|gemini-2\.5-pro/i, inputUsd: 1.25, outputUsd: 5.00 },
    { match: /llama-3\.3|llama-3\.1|groq/i, inputUsd: 0.10, outputUsd: 0.30 },
    { match: /claude-3\.5-sonnet|claude-sonnet/i, inputUsd: 3.00, outputUsd: 15.00 },
    { match: /gpt-4o-mini/i, inputUsd: 0.15, outputUsd: 0.60 },
    { match: /gpt-4o/i, inputUsd: 2.50, outputUsd: 10.00 },
];

// Deepgram pricing approximations: Nova-3 STT ~$0.0043/min, Aura TTS ~$0.015 / 1k chars
export function estimateTokenCostMicroUsd(model: string, inputTokens: number, outputTokens: number): number {
    const entry = MODEL_PRICING_PER_1M.find((p) => p.match.test(model)) || { inputUsd: 0.20, outputUsd: 0.80 };
    // Since 1 USD = 1,000,000 micro-USD, USD-per-1M-tokens === micro-USD-per-token!
    const cost = Math.round(Math.max(0, inputTokens) * entry.inputUsd + Math.max(0, outputTokens) * entry.outputUsd);
    return Math.max(0, cost);
}

export function estimateAudioSttCostMicroUsd(audioSeconds: number): number {
    // $0.0043 / minute = 71.67 micro-USD / second
    return Math.max(0, Math.round(Math.max(0, audioSeconds) * 72));
}

export function estimateTtsCostMicroUsd(charCount: number): number {
    // $0.015 / 1,000 chars = 15 micro-USD / char
    return Math.max(0, Math.round(Math.max(0, charCount) * 15));
}

export interface BudgetCheckResult {
    allowed: boolean;
    reason: string;
    byokMode: boolean;
    balanceMicroUsd: number;
    dailySpentMicroUsd: number;
    monthlySpentMicroUsd: number;
}

export async function checkUserBudget(
    supabaseAdmin: SupabaseClient,
    userId: string | undefined
): Promise<BudgetCheckResult> {
    if (!userId) {
        return { allowed: true, reason: "service", byokMode: true, balanceMicroUsd: 0, dailySpentMicroUsd: 0, monthlySpentMicroUsd: 0 };
    }
    try {
        const { data, error } = await supabaseAdmin.rpc("check_usage_budget", { p_user_id: userId });
        if (error || !data) {
            return { allowed: true, reason: "fallback_ok", byokMode: true, balanceMicroUsd: 0, dailySpentMicroUsd: 0, monthlySpentMicroUsd: 0 };
        }
        const row = Array.isArray(data) ? data[0] : data;
        if (!row) {
            return { allowed: true, reason: "fallback_ok", byokMode: true, balanceMicroUsd: 0, dailySpentMicroUsd: 0, monthlySpentMicroUsd: 0 };
        }
        return {
            allowed: row.allowed !== false,
            reason: row.reason || "ok",
            byokMode: row.byok_mode !== false,
            balanceMicroUsd: Number(row.balance_micro_usd || 0),
            dailySpentMicroUsd: Number(row.daily_spent_micro_usd || 0),
            monthlySpentMicroUsd: Number(row.monthly_spent_micro_usd || 0)
        };
    } catch {
        // Never block legitimate users on transient metering RPC errors
        return { allowed: true, reason: "fallback_ok", byokMode: true, balanceMicroUsd: 0, dailySpentMicroUsd: 0, monthlySpentMicroUsd: 0 };
    }
}

export async function recordUsage(
    supabaseAdmin: SupabaseClient,
    params: {
        userId?: string;
        connectionId?: string | null;
        provider: string;
        model: string;
        feature: string;
        inputTokens?: number;
        outputTokens?: number;
        audioSeconds?: number;
        costMicroUsd: number;
        isByok?: boolean;
    }
): Promise<void> {
    if (!params.userId) return;
    try {
        await supabaseAdmin.rpc("record_token_usage", {
            p_user_id: params.userId,
            p_connection_id: params.connectionId || null,
            p_provider: params.provider,
            p_model: params.model,
            p_feature: params.feature,
            p_input_tokens: Math.round(params.inputTokens || 0),
            p_output_tokens: Math.round(params.outputTokens || 0),
            p_audio_seconds: Number((params.audioSeconds || 0).toFixed(2)),
            p_cost_micro_usd: Math.max(0, Math.round(params.costMicroUsd)),
            p_is_byok: params.isByok ?? true
        });
    } catch (e) {
        console.warn("[Metering] Non-fatal record_token_usage failure:", e);
    }
}
