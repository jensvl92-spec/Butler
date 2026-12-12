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
import {
    setPhoneFlashlight,
    setPhoneVolume,
    setPhoneRingerMode,
    setPhoneDoNotDisturb,
    setPhoneScreenBrightness,
    controlLocalMediaPlayback,
    getPhoneBatteryStatus,
    openPhoneApp
} from './deviceControlService';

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
        .replace(/(\d),(\d)/g, '$1.$2')
        .replace(/[^a-z0-9%\s._-]/g, ' ')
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

    // 1B. NATIVE SMARTPHONE FAST-PATH (<80ms, 0 LLM tokens, works even without Home Assistant!)
    const isSimpleSingleCommand = !/\b(en\s+(dan|zet|doe|maak|start|stuur|schakel)|daarna|maar|als|wanneer|indien)\b/i.test(raw);
    if (isSimpleSingleCommand) {
        const cleanLower = normalize(raw);

        // Universal Media Control (Spotify Free/Premium, YouTube Music, podcasts, radio)
        let mediaCmd: 'pause' | 'play' | 'next' | 'previous' | null = null;
        if (/^(pauzeer|pauze|stop)(\s+de)?(\s+(muziek|nummer|liedje|audio|podcast|spotify))?$/i.test(cleanLower)) mediaCmd = 'pause';
        else if (/^(hervat|speel\s+verder|ga\s+verder)(\s+met)?(\s+de)?(\s+(muziek|audio|podcast))?$/i.test(cleanLower)) mediaCmd = 'play';
        else if (/^(volgend|volgende|skip)(\s+(nummer|liedje|track))?$/i.test(cleanLower)) mediaCmd = 'next';
        else if (/^(vorig|vorige)(\s+(nummer|liedje|track))?$/i.test(cleanLower)) mediaCmd = 'previous';
        if (mediaCmd) {
            const mRes: any = await controlLocalMediaPlayback(mediaCmd);
            if (!mRes?.error) {
                const labels: Record<string, string> = { pause: 'Muziek gepauzeerd.', play: 'Muziek hervat.', next: 'Volgend nummer.', previous: 'Vorig nummer.' };
                return {
                    text: labels[mediaCmd],
                    spoken_text: labels[mediaCmd],
                    actions: [{ type: 'phone_control', entity_id: 'phone.media_control', service: 'phone.media_control', data: mRes, result: 'success', executedLocally: true }],
                    language: params.language,
                    confidence: 1.0,
                    logs: [`[FastPath] Phone media ${mediaCmd} in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                };
            }
        }

        // Flashlight
        const flashMatch = cleanLower.match(/^(?:zet\s+|doe\s+|schakel\s+)?(?:de\s+|mijn\s+)?(?:zaklamp|flitser|flashlight)\s+(aan|uit|on|off)$/);
        if (flashMatch) {
            const mode = (flashMatch[1] === 'aan' || flashMatch[1] === 'on') ? 'on' : 'off';
            const fRes: any = await setPhoneFlashlight(mode);
            if (!fRes?.error) {
                const txt = mode === 'on' ? 'Zaklamp staat aan.' : 'Zaklamp staat uit.';
                return {
                    text: txt,
                    spoken_text: txt,
                    actions: [{ type: 'phone_control', entity_id: 'phone.flashlight', service: 'phone.flashlight', data: fRes, result: 'success', executedLocally: true }],
                    language: params.language,
                    confidence: 1.0,
                    logs: [`[FastPath] Flashlight ${mode} in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                };
            }
        }

        // Screen Brightness (covers "zet scherm op 25%", "verhoog de helderheid van mijn smartphone naar 100%", "helderheid op maximaal/automatisch")
        if (/\b(helderheid|schermhelderheid|brightness)\b/.test(cleanLower) || /\bscherm\b.*\b(op|naar)\s+\d{1,3}\b/.test(cleanLower)) {
            const isAuto = /\b(automatisch|auto)\b/.test(cleanLower);
            const isMax = /\b(maximaal|maximum|max|voluit|100)\b/.test(cleanLower);
            const isMin = /\b(minimaal|minimum|min|laagst)\b/.test(cleanLower);
            const numMatch = cleanLower.match(/\b(\d{1,3})\b/);
            const pct = isAuto ? undefined : isMax ? 100 : isMin ? 10 : (numMatch ? Math.max(1, Math.min(100, Number(numMatch[1]))) : undefined);
            if (isAuto || pct !== undefined) {
                const bRes: any = await setPhoneScreenBrightness(isAuto ? { auto: true } : { percent: pct });
                if (bRes?.success) {
                    const txt = isAuto ? 'Schermhelderheid staat op automatisch.' : `Schermhelderheid staat op ${pct}%.`;
                    return {
                        text: txt,
                        spoken_text: txt,
                        actions: [{ type: 'phone_control', entity_id: 'phone.brightness', service: 'phone.brightness', data: bRes, result: 'success', executedLocally: true }],
                        language: params.language,
                        confidence: 1.0,
                        logs: [`[FastPath] Brightness in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                    };
                }
                if (bRes?.permissionRequired === 'write_settings') {
                    const txt = 'Geef Butler eenmalig toestemming om systeeminstellingen te wijzigen zodat ik je schermhelderheid kan aanpassen.';
                    return {
                        text: txt,
                        spoken_text: txt,
                        actions: [{
                            type: 'phone_permission_card',
                            entity_id: 'permission.write_settings',
                            service: 'permission.write_settings',
                            data: {
                                permission: 'write_settings',
                                title: 'Helderheid-toestemming vereist',
                                description: 'Geef Butler eenmalig toestemming "Systeeminstellingen wijzigen" om schermhelderheid aan te passen.',
                                button_label: '☀️ Open Helderheid-toestemming'
                            },
                            result: 'pending',
                            executedLocally: true
                        }],
                        language: params.language,
                        confidence: 1.0,
                        logs: [`[FastPath] Brightness permission card in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                    };
                }
            }
        }

        // Do Not Disturb
        const dndMatch = cleanLower.match(/^(?:zet\s+|schakel\s+)?(?:mijn\s+telefoon\s+(?:op\s+)?)?(?:niet\s+storen|dnd|do\s+not\s+disturb)\s+(aan|uit|on|off)$/);
        if (dndMatch) {
            const mode = (dndMatch[1] === 'aan' || dndMatch[1] === 'on') ? 'on' : 'off';
            const dRes: any = await setPhoneDoNotDisturb(mode);
            if (dRes?.success) {
                const txt = mode === 'on' ? 'Niet Storen staat aan.' : 'Niet Storen staat uit.';
                return {
                    text: txt,
                    spoken_text: txt,
                    actions: [{ type: 'phone_control', entity_id: 'phone.do_not_disturb', service: 'phone.do_not_disturb', data: dRes, result: 'success', executedLocally: true }],
                    language: params.language,
                    confidence: 1.0,
                    logs: [`[FastPath] DND ${mode} in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                };
            }
            if (dRes?.permissionRequired === 'dnd') {
                const txt = 'Geef Butler eenmalig toegang tot Niet Storen zodat ik je toestel stil kan zetten.';
                return {
                    text: txt,
                    spoken_text: txt,
                    actions: [{
                        type: 'phone_permission_card',
                        entity_id: 'permission.dnd',
                        service: 'permission.dnd',
                        data: {
                            permission: 'dnd',
                            title: 'Niet Storen-toegang vereist',
                            description: 'Geef Butler eenmalig toegang tot Niet Storen zodat hij je toestel stil kan zetten.',
                            button_label: '🌙 Open Niet Storen-toegang'
                        },
                        result: 'pending',
                        executedLocally: true
                    }],
                    language: params.language,
                    confidence: 1.0,
                    logs: [`[FastPath] DND permission card in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                };
            }
        }

        // Volume (supports ALL streams: media, ring/beltoon, alarm/wekker, notification/melding, call/gesprek + natural Dutch phrasing)
        if (/\b(volume|beltoonvolume|wekkervolume|mediavolume|meldingsvolume|geluidsvolume)\b/.test(cleanLower) && !/\b(tv|sonos|speaker|versterker|woonkamer|keuken|badkamer|slaapkamer)\b/.test(cleanLower)) {
            const stream: 'media' | 'ring' | 'alarm' | 'notification' | 'call' =
                /\b(beltoon|beltoonvolume|ring|ringer|ringtone)\b/.test(cleanLower) ? 'ring'
                : /\b(wekker|wekkervolume|alarm)\b/.test(cleanLower) ? 'alarm'
                : /\b(melding|meldingsvolume|notificatie)\b/.test(cleanLower) ? 'notification'
                : /\b(gesprek|bellen|call)\b/.test(cleanLower) ? 'call'
                : 'media';
            const isMax = /\b(maximaal|maximum|max|voluit|100)\b/.test(cleanLower);
            const numMatch = cleanLower.match(/\b(\d{1,3})\b/);
            const pct = isMax ? 100 : (numMatch ? Math.max(0, Math.min(100, Number(numMatch[1]))) : undefined);
            const dir = pct !== undefined
                ? undefined
                : /\b(harder|hoger|omhoog|meer)\b/.test(cleanLower) ? 'up'
                : /\b(zachter|lager|omlaag|minder)\b/.test(cleanLower) ? 'down'
                : /\b(uit|stil|mute|dempen)\b/.test(cleanLower) ? 'mute'
                : undefined;
            if (pct !== undefined || dir !== undefined) {
                const vRes: any = await setPhoneVolume({ stream, percent: pct, direction: dir });
                if (!vRes?.error) {
                    const streamLabel: Record<string, string> = {
                        media: 'Mediavolume',
                        ring: 'Beltoonvolume',
                        alarm: 'Wekkervolume',
                        notification: 'Meldingsvolume',
                        call: 'Gespreksvolume'
                    };
                    const txt = `${streamLabel[stream]} staat nu op ${vRes.percent}%.`;
                    return {
                        text: txt,
                        spoken_text: txt,
                        actions: [{ type: 'phone_control', entity_id: 'phone.volume', service: 'phone.volume', data: vRes, result: 'success', executedLocally: true }],
                        language: params.language,
                        confidence: 1.0,
                        logs: [`[FastPath] Volume (${stream}) in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                    };
                }
            }
        }

        // Ringer mode
        const ringerMatch = cleanLower.match(/^(?:zet\s+)?(?:mijn\s+|de\s+)?telefoon\s+op\s+(trillen|normaal|geluid)$/);
        if (ringerMatch) {
            const mode = ringerMatch[1] === 'trillen' ? 'vibrate' : 'normal';
            const rRes: any = await setPhoneRingerMode(mode);
            if (!rRes?.error) {
                const txt = mode === 'vibrate' ? 'Telefoon staat op trillen.' : 'Geluid staat weer op normaal.';
                return {
                    text: txt,
                    spoken_text: txt,
                    actions: [{ type: 'phone_control', entity_id: 'phone.ringer_mode', service: 'phone.ringer_mode', data: rRes, result: 'success', executedLocally: true }],
                    language: params.language,
                    confidence: 1.0,
                    logs: [`[FastPath] Ringer ${mode} in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                };
            }
        }

        // Battery
        if (/^(?:hoeveel\s+|wat\s+is\s+(?:de\s+|mijn\s+)?)?batterij(?:\s+(?:heb\s+ik\s+nog|status|percentage))?$/i.test(cleanLower)) {
            const bRes: any = await getPhoneBatteryStatus();
            if (!bRes?.error && typeof bRes?.percent === 'number' && bRes.percent >= 0) {
                const txt = `Je batterij is ${bRes.percent}%${bRes.isCharging ? ' en hangt aan de lader' : ''}.`;
                return {
                    text: txt,
                    spoken_text: txt,
                    actions: [{ type: 'phone_control', entity_id: 'phone.battery', service: 'phone.battery', data: bRes, result: 'success', executedLocally: true }],
                    language: params.language,
                    confidence: 1.0,
                    logs: [`[FastPath] Battery in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                };
            }
        }

        // Open installed app directly ("open spotify", "open buienradar", "open whatsapp")
        const openAppMatch = raw.match(/^open\s+(?:de\s+app\s+)?([a-zA-Z0-9À-ÿ][a-zA-Z0-9À-ÿ\s.-]{1,28})$/i);
        if (openAppMatch && !/\b(deur|raam|rolluik|gordijn|poort|garage|babyfoon|camera|slot|vergrendel|naar|route|navigeer|richting)\b/i.test(openAppMatch[1])) {
            const appName = openAppMatch[1].trim();
            const oRes = await openPhoneApp(appName);
            if (oRes?.success) {
                const txt = `${oRes.app || appName} geopend.`;
                return {
                    text: txt,
                    spoken_text: txt,
                    actions: [{ type: 'phone_control', entity_id: 'phone.open_app', service: 'phone.open_app', data: oRes, result: 'success', executedLocally: true }],
                    language: params.language,
                    confidence: 1.0,
                    logs: [`[FastPath] Open app ${appName} in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                };
            }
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

    // 4. COVERS (rolluiken, gordijnen, screens, zonwering, garagepoort) FAST-PATH
    const coverOpenClose =
        norm.match(/^(?:doe|zet|laat)\s+(.+?)\s+(open|dicht|omhoog|omlaag|naar\s+boven|naar\s+beneden)$/i) ||
        norm.match(/^(open|sluit)\s+(.+)$/i);
    if (coverOpenClose && /\b(rolluik|rolluiken|gordijn|gordijnen|screen|screens|zonwering|zonnescherm|poort|garagepoort|jaloezie|jaloezieen|blind|blinds|cover)\b/i.test(norm)) {
        const isPrefixVerb = /^(open|sluit)$/i.test(coverOpenClose[1]);
        const actionWord = (isPrefixVerb ? coverOpenClose[1] : coverOpenClose[2]).toLowerCase();
        const coverTargetPhrase = (isPrefixVerb ? coverOpenClose[2] : coverOpenClose[1]).trim();
        const coverService: 'open_cover' | 'close_cover' =
            /^(open|omhoog|naar\s+boven)$/.test(actionWord) ? 'open_cover' : 'close_cover';

        const coverStop = new Set(['rolluik', 'rolluiken', 'gordijn', 'gordijnen', 'screen', 'screens', 'zonwering', 'zonnescherm', 'jaloezie', 'jaloezieen', 'blind', 'blinds', 'cover']);
        const rawTokens = tokenizeTarget(coverTargetPhrase);
        const specificTokens = rawTokens.filter(t => !coverStop.has(t));
        const covers = params.devices.filter((d) => (d.entity_id || '').startsWith('cover.'));

        let matchedCovers: any[] = [];
        if (specificTokens.length === 0 && covers.length === 1) {
            matchedCovers = [covers[0]];
        } else if (rawTokens.length > 0) {
            const scored = covers
                .map((d) => ({ device: d, score: scoreDevice(d, specificTokens.length > 0 ? specificTokens : rawTokens, ['cover']) }))
                .filter((x) => x.score >= 0.88)
                .sort((a, b) => b.score - a.score);
            if (scored.length === 1 || (scored.length > 1 && scored[0].score - scored[1].score >= 0.06)) {
                matchedCovers = [scored[0].device];
            } else if (scored.length > 1 && scored.every(x => x.score >= 0.95)) {
                matchedCovers = scored.map(x => x.device);
            }
        }

        if (matchedCovers.length > 0) {
            const ids = matchedCovers.map(c => c.entity_id);
            const ok = await callHAService(params.haWebSocket, 'cover', coverService, {
                entity_id: ids.length === 1 ? ids[0] : ids
            });
            if (ok) {
                const label = matchedCovers.length === 1
                    ? (matchedCovers[0].attributes?.friendly_name || matchedCovers[0].entity_id)
                    : `${matchedCovers.length} rolluiken/gordijnen`;
                const txt = coverService === 'open_cover' ? `${label} geopend.` : `${label} gesloten.`;
                return {
                    text: txt,
                    spoken_text: txt,
                    actions: matchedCovers.map(c => ({
                        type: 'call_service',
                        entity_id: c.entity_id,
                        service: `cover.${coverService}`,
                        data: {},
                        executedLocally: true
                    })),
                    language: params.language,
                    confidence: 0.98,
                    logs: [`[FastPath] Local cover.${coverService} -> ${ids.join(', ')} in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                };
            }
        }
    }

    // 5. SCENES (scene.*) FAST-PATH
    const sceneMatch = norm.match(/^(?:activeer|start|zet)\s+(?:de\s+)?(?:scene|scène)\s+(.+?)(?:\s+aan)?$/i);
    if (sceneMatch) {
        const sceneTokens = tokenizeTarget(sceneMatch[1]);
        if (sceneTokens.length > 0) {
            const scored = params.devices
                .map((d) => ({ device: d, score: scoreDevice(d, sceneTokens, ['scene']) }))
                .filter((x) => x.score >= 0.88)
                .sort((a, b) => b.score - a.score);
            if (scored.length === 1 || (scored.length > 1 && scored[0].score - scored[1].score >= 0.06)) {
                const target = scored[0].device;
                const ok = await callHAService(params.haWebSocket, 'scene', 'turn_on', { entity_id: target.entity_id });
                if (ok) {
                    const name = target.attributes?.friendly_name || target.entity_id;
                    const txt = `Scène ${name} geactiveerd.`;
                    return {
                        text: txt,
                        spoken_text: txt,
                        actions: [{
                            type: 'call_service',
                            entity_id: target.entity_id,
                            service: 'scene.turn_on',
                            data: {},
                            executedLocally: true
                        }],
                        language: params.language,
                        confidence: 0.98,
                        logs: [`[FastPath] Local scene.turn_on -> ${target.entity_id} in ${Math.round(performance.now() - startedAt)}ms (0 tokens)`]
                    };
                }
            }
        }
    }

    // 6. SIMPLE ON / OFF FAST-PATH (lights, switches, fans)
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
