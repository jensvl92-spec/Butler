/**
 * SOTA Local Fast-Path Intent Engine (<150 ms, 0 LLM tokens)
 *
 * Intercepts ONLY crystal-clear, single-intent smart-home & timer commands when
 * Home Assistant WebSocket is live (or for native Android timers) and executes
 * them immediately without any cloud round-trip or LLM token spend.
 *
 * Any ambiguous, multi-step, conditional, or conversational prompt returns `null`
 * and seamlessly falls through to the full ReAct LLM orchestrator.
 */

import { LLMResponse } from '../../types';
import { logger } from '../../utils/logger';

export interface FastPathParams {
    text: string;
    language: string;
    devices: any[];
    haWebSocket: any;
}

// Guard words that indicate multi-step, delayed, conditional, or non-fast-path queries
const COMPLEXITY_GUARD_RE =
    /\?|\b(en dan|daarna|maar|als|wanneer|indien|over\s+\d|binnen\s+\d|om\s+\d{1,2}[:u]|waarom|hoeveel|welke|stuur|mail|e-mail|agenda|kalender|weer|regen|route|navigeer|recept|kook|boodschappen|herinner|automatisering|maak|plan|bereken|zoek)\b/i;

const STOP_WORDS = new Set([
    'de', 'het', 'een', 'in', 'op', 'van', 'voor', 'naar', 'bij', 'te', 'tot',
    'doe', 'zet', 'schakel', 'maak', 'geef', 'dim', 'licht', 'lichten', 'lamp',
    'lampen', 'verlichting', 'verwarming', 'thermostaat', 'temperatuur', 'graden',
    'aan', 'uit', 'open', 'dicht', 'sluit', 'pauze', 'pauzeer', 'stop', 'speel',
    'volgende', 'vorige', 'muziek', 'the', 'turn', 'switch', 'set', 'dim', 'light',
    'lights', 'lamp', 'on', 'off', 'to', 'in', 'please', 'alsjeblieft', 'even', 'graag', 'nu'
]);

function normalize(s: string): string {
    return s
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s._-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function tokenizeTarget(s: string): string[] {
    return normalize(s)
        .split(' ')
        .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function scoreDevice(device: any, targetTokens: string[], allowedDomains: string[]): number {
    const eid: string = device?.entity_id || '';
    const domain = eid.split('.')[0];
    if (!allowedDomains.includes(domain)) return 0;
    if (targetTokens.length === 0) return 0;

    const haystacks = [
        normalize(device?.attributes?.friendly_name || ''),
        normalize(device?.area_name || ''),
        normalize(device?.device_name || ''),
        normalize(eid.split('.')[1]?.replace(/_/g, ' ') || '')
    ].filter(Boolean);

    const combined = haystacks.join(' ');
    const targetPhrase = targetTokens.join(' ');

    // Exact friendly_name or area_name match gets top score
    if (haystacks[0] === targetPhrase || haystacks[1] === targetPhrase) return 1.0;

    let matched = 0;
    for (const tok of targetTokens) {
        if (combined.includes(tok)) matched++;
    }
    const coverage = matched / targetTokens.length;
    if (coverage < 1.0) return coverage * 0.7;

    // Bonus if the area name matches directly
    if (haystacks[1] && targetTokens.every((t) => haystacks[1].includes(t))) {
        return 0.96;
    }
    // Bonus if friendly name contains all tokens
    if (haystacks[0] && targetTokens.every((t) => haystacks[0].includes(t))) {
        return 0.93;
    }
    return 0.88;
}

async function callHAService(
    haWebSocket: any,
    domain: string,
    service: string,
    serviceData: Record<string, any>
): Promise<boolean> {
    if (!haWebSocket || typeof haWebSocket.sendMessage !== 'function') return false;
    try {
        await haWebSocket.sendMessage({
            type: 'call_service',
            domain,
            service,
            service_data: serviceData
        });
        return true;
    } catch (e) {
        logger.warn('[FastPath] HA WebSocket call_service failed, falling back to LLM:', e);
        return false;
    }
}

export async function tryLocalFastPath(params: FastPathParams): Promise<LLMResponse | null> {
    const raw = (params.text || '').trim();
    if (!raw || raw.length > 90) return null;

    const isNl = (params.language || 'nl').toLowerCase().startsWith('nl');
    const startedAt = performance.now();

    // 1. NATIVE TIMER FAST-PATH (works even offline / without HA!)
    // Matches: "zet timer 10 minuten", "timer 5 min pasta", "set timer for 3 minutes"
    const timerRe =
        /^(?:(?:zet|start|stel)\s+(?:een\s+)?)?timer\s+(?:op|voor|van|for)?\s*(\d+(?:[.,]\d+)?)\s*(minuut|minuten|min|seconde|seconden|sec|uur|uren|minute|minutes|second|seconds|hour|hours)(?:\s+(?:voor\s+|for\s+)?(.+))?$/i;
    const timerMatch = raw.match(timerRe);
    if (timerMatch) {
        const qty = parseFloat(timerMatch[1].replace(',', '.'));
        const unit = timerMatch[2].toLowerCase();
        const label = (timerMatch[3] || 'Timer').trim();
        if (Number.isFinite(qty) && qty > 0 && qty <= 720) {
            let seconds = Math.round(qty * 60);
            if (unit.startsWith('sec')) seconds = Math.round(qty);
            else if (unit.startsWith('uur') || unit.startsWith('uren') || unit.startsWith('hour')) seconds = Math.round(qty * 3600);

            const elapsed = Math.round(performance.now() - startedAt);
            return {
                text: isNl
                    ? `Timer gezet op ${timerMatch[1]} ${timerMatch[2]}${label !== 'Timer' ? ` (${label})` : ''}.`
                    : `Timer set for ${timerMatch[1]} ${timerMatch[2]}${label !== 'Timer' ? ` (${label})` : ''}.`,
                actions: [{
                    type: 'timer',
                    entity_id: 'timer.native',
                    service: 'timer.set',
                    data: { duration: seconds, minutes: seconds / 60, label }
                }],
                language: params.language,
                confidence: 1.0,
                logs: [`[FastPath] Local timer matched in ${elapsed}ms (0 tokens)`]
            };
        }
    }

    // All remaining fast-paths require an active local HA WebSocket & simple single-intent phrasing
    if (!params.haWebSocket || !Array.isArray(params.devices) || params.devices.length === 0) {
        return null;
    }
    if (COMPLEXITY_GUARD_RE.test(raw)) {
        return null;
    }

    const norm = normalize(raw);

    // 2. LIGHT / SWITCH BRIGHTNESS FAST-PATH
    // Matches: "dim woonkamer naar 40%", "zet licht keuken op 70 procent"
    const dimMatch = norm.match(
        /^(?:dim|zet|doe)\s+(.+?)\s+(?:naar|op|to)\s+(\d{1,3})\s*(?:%|procent|percent)$/i
    );
    if (dimMatch) {
        const pct = Math.max(1, Math.min(100, parseInt(dimMatch[2], 10)));
        const targetTokens = tokenizeTarget(dimMatch[1]);
        const scored = params.devices
            .map((d) => ({ device: d, score: scoreDevice(d, targetTokens, ['light']) }))
            .filter((x) => x.score >= 0.88)
            .sort((a, b) => b.score - a.score);

        if (scored.length === 1 || (scored.length > 1 && scored[0].score >= 0.95 && scored[0].score - scored[1].score >= 0.05)) {
            const target = scored[0].device;
            const ok = await callHAService(params.haWebSocket, 'light', 'turn_on', {
                entity_id: target.entity_id,
                brightness_pct: pct
            });
            if (ok) {
                const name = target.attributes?.friendly_name || target.entity_id;
                const elapsed = Math.round(performance.now() - startedAt);
                return {
                    text: isNl ? `${name} gedimd naar ${pct}%.` : `Dimmed ${name} to ${pct}%.`,
                    actions: [{
                        type: 'call_service',
                        entity_id: target.entity_id,
                        service: 'light.turn_on',
                        data: { brightness_pct: pct },
                        executedLocally: true
                    }],
                    language: params.language,
                    confidence: 0.98,
                    logs: [`[FastPath] Local dim -> ${target.entity_id} (${pct}%) in ${elapsed}ms (0 tokens)`]
                };
            }
        }
    }

    // 3. THERMOSTAT / CLIMATE SETPOINT FAST-PATH
    // Matches: "zet verwarming woonkamer op 21 graden", "thermostaat naar 20.5"
    const tempMatch = norm.match(
        /^(?:zet|stel|verwarm|thermostaat|verwarming|klimaat)\s*(.*?)\s*(?:naar|op|to)\s+(\d{2}(?:[.,]\d)?)\s*(?:graden|c|degrees)?$/i
    );
    if (tempMatch && /\b(verwarming|thermostaat|temperatuur|graden|klimaat|heating|thermostat)\b/i.test(norm)) {
        const temp = parseFloat(tempMatch[2].replace(',', '.'));
        if (temp >= 10 && temp <= 28) {
            const climates = params.devices.filter((d) => (d.entity_id || '').startsWith('climate.'));
            let target: any = null;
            if (climates.length === 1) {
                target = climates[0];
            } else if (climates.length > 1) {
                const tokens = tokenizeTarget(tempMatch[1]);
                const scored = climates
                    .map((d) => ({ device: d, score: scoreDevice(d, tokens, ['climate']) }))
                    .filter((x) => x.score >= 0.88)
                    .sort((a, b) => b.score - a.score);
                if (scored.length > 0 && (scored.length === 1 || scored[0].score - scored[1].score >= 0.05)) {
                    target = scored[0].device;
                }
            }
            if (target) {
                const ok = await callHAService(params.haWebSocket, 'climate', 'set_temperature', {
                    entity_id: target.entity_id,
                    temperature: temp
                });
                if (ok) {
                    const name = target.attributes?.friendly_name || target.entity_id;
                    const elapsed = Math.round(performance.now() - startedAt);
                    return {
                        text: isNl ? `${name} ingesteld op ${temp}°C.` : `Set ${name} to ${temp}°C.`,
                        actions: [{
                            type: 'call_service',
                            entity_id: target.entity_id,
                            service: 'climate.set_temperature',
                            data: { temperature: temp },
                            executedLocally: true
                        }],
                        language: params.language,
                        confidence: 0.98,
                        logs: [`[FastPath] Local climate -> ${target.entity_id} (${temp}°C) in ${elapsed}ms (0 tokens)`]
                    };
                }
            }
        }
    }

    // 4. SIMPLE ON / OFF FAST-PATH (lights, switches, fans)
    // Matches: "doe licht woonkamer aan", "zet lamp keuken uit", "turn on office light"
    const onOffNl = norm.match(/^(?:doe|zet|schakel)\s+(.+?)\s+(aan|uit)$/i);
    const onOffEn = norm.match(/^(?:turn|switch)\s+(on|off)\s+(.+)$/i);
    const onOffEn2 = norm.match(/^(?:turn|switch)\s+(.+?)\s+(on|off)$/i);

    let desiredState: 'turn_on' | 'turn_off' | null = null;
    let targetPhrase = '';
    if (onOffNl) {
        targetPhrase = onOffNl[1];
        desiredState = onOffNl[2] === 'aan' ? 'turn_on' : 'turn_off';
    } else if (onOffEn) {
        desiredState = onOffEn[1] === 'on' ? 'turn_on' : 'turn_off';
        targetPhrase = onOffEn[2];
    } else if (onOffEn2) {
        targetPhrase = onOffEn2[1];
        desiredState = onOffEn2[2] === 'on' ? 'turn_on' : 'turn_off';
    }

    if (desiredState && targetPhrase) {
        const mentionsLight = /\b(licht|lichten|lamp|lampen|verlichting|light|lights)\b/i.test(targetPhrase);
        const allowedDomains = mentionsLight ? ['light'] : ['light', 'switch', 'fan'];
        const targetTokens = tokenizeTarget(targetPhrase);

        if (targetTokens.length > 0) {
            const scored = params.devices
                .map((d) => ({ device: d, score: scoreDevice(d, targetTokens, allowedDomains) }))
                .filter((x) => x.score >= 0.88)
                .sort((a, b) => b.score - a.score);

            // Single high-confidence match OR all lights in a matched room (when user asked for "lichten in <kamer>")
            const isRoomLightGroup =
                mentionsLight &&
                scored.length > 1 &&
                scored.every((x) => x.score >= 0.95 && x.device.area_name && normalize(x.device.area_name) === normalize(scored[0].device.area_name));

            if (scored.length === 1 || isRoomLightGroup || (scored.length > 1 && scored[0].score - scored[1].score >= 0.06)) {
                const targets = isRoomLightGroup ? scored.map((s) => s.device) : [scored[0].device];
                const entityIds = targets.map((t) => t.entity_id);
                const domain = targets[0].entity_id.split('.')[0];

                const ok = await callHAService(params.haWebSocket, domain, desiredState, {
                    entity_id: entityIds.length === 1 ? entityIds[0] : entityIds
                });

                if (ok) {
                    const label = isRoomLightGroup
                        ? `${targets.length} lampen in ${targets[0].area_name}`
                        : (targets[0].attributes?.friendly_name || targets[0].entity_id);
                    const elapsed = Math.round(performance.now() - startedAt);
                    return {
                        text: isNl
                            ? `${label} ${desiredState === 'turn_on' ? 'aangezet' : 'uitgezet'}.`
                            : `Turned ${desiredState === 'turn_on' ? 'on' : 'off'} ${label}.`,
                        actions: targets.map((t) => ({
                            type: 'call_service',
                            entity_id: t.entity_id,
                            service: `${domain}.${desiredState}`,
                            data: {},
                            executedLocally: true
                        })),
                        language: params.language,
                        confidence: 0.98,
                        logs: [`[FastPath] Local ${domain}.${desiredState} -> ${entityIds.join(', ')} in ${elapsed}ms (0 tokens)`]
                    };
                }
            }
        }
    }

    return null;
}
