/**
 * SOTA AI Honesty & Anti-Hallucination Engine (`honestyGuard.ts`)
 *
 * Shifts AI honesty from "hoping the prompt works" to deterministic code-level enforcement:
 * - Pillar 1: Action-Receipt Verifier — catches first-person execution claims when no verified
 *             tool receipt exists in `actionsTaken` (triggers automatic self-correction).
 * - Pillar 2: First-class `report_capability_gap` contract — rewards honest refusal with a
 *             structured UI card (reason + missing requirement + closest real alternative).
 * - Pillar 3: Visual `<card>` Receipt Sanitizer — prevents free-form AI `<card>` JSON from
 *             forging green "Actief" / "Opgeslagen" / "Live 1s" badges without verified receipts.
 * - Pillar 4: Dynamic Platform & Live Capability Manifest — gives the LLM exact runtime truth
 *             (Android/iOS/Windows capabilities, HA status, active tools) so it never guesses.
 * - Pillar 5: Anti-Pressure Guardrail — detects retry pressure ("probeer het nog eens",
 *             "ik zie nog steeds niets") & repeated tool failures so the LLM stays radically honest.
 */

import { Action } from '../../types';
import { getPlatformCapabilities } from '../../utils/platform';

export type ClaimDomain =
    | 'automation'
    | 'graph_or_widget'
    | 'device_control'
    | 'communication'
    | 'calendar_or_todo'
    | 'timer_or_alarm'
    | 'settings_change';

export interface ReceiptViolation {
    domain: ClaimDomain;
    matchedPhrase: string;
    reason: string;
}

export interface ReceiptVerificationResult {
    passed: boolean;
    violations: ReceiptViolation[];
    correctionDirective: string;
}

export interface FailedToolRecord {
    tool: string;
    error: string;
}

// Negative / hypothetical / refusal lead-ins that must NOT be misclassified as execution claims
const NEGATION_OR_QUESTION_RE =
    /\b(niet|geen|kan\s+niet|lukt\s+niet|mislukt|kon\s+niet|helaas|sorry|spijt|nog\s+niet|zonder|wil\s+je\s+dat\s+ik|zal\s+ik|kun\s+je|zou\s+ik|als\s+je\s+wilt|cannot|can't|couldn't|failed|unable|sorry|would\s+you\s+like)\b/i;

const CLAIM_RULES: Array<{
    domain: ClaimDomain;
    pattern: RegExp;
    label: string;
    hasReceipt: (actions: Action[]) => boolean;
}> = [
    {
        domain: 'automation',
        label: 'Home Assistant-automatisering opgeslagen/geactiveerd',
        pattern:
            /\b(?:ik\s+heb|heb\s+ik|is\s+nu|staat\s+nu|automatisering\s+is)\b[^.!?\n]{0,80}\b(?:automatisering|thuiskomst-?regel|regel|automation)\b[^.!?\n]{0,50}\b(?:ingesteld|opgeslagen|geactiveerd|aangemaakt|opgesteld|actief|klaargezet)\b|\b(?:ik\s+heb\s+(?:ingesteld|geregeld)\s+dat\b[^.!?\n]{0,90}\b(?:automatisch|zodra|wanneer|als\s+je|thuiskomt))\b/i,
        hasReceipt: (actions) =>
            actions.some(
                (a) =>
                    a.type === 'automation' &&
                    a.result === 'success' &&
                    (a.data?.verified_in_ha === true || a.data?.saved_in_ha === true)
            )
    },
    {
        domain: 'graph_or_widget',
        label: 'grafiek of live widget aangemaakt',
        pattern:
            /\b(?:ik\s+heb|heb\s+ik)\b[^.!?\n]{0,70}\b(?:grafiek|grafieken|ronde\s+teller|teller|meter|gauge|widget|diagram|chart)\b[^.!?\n]{0,45}\b(?:gemaakt|gebouwd|aangemaakt|toegevoegd|klaargezet|geopend)\b/i,
        hasReceipt: (actions) =>
            actions.some(
                (a) =>
                    (a.type === 'create_graph' || a.type === 'manage_graphs' || a.service === 'graph.create' || a.service === 'graph.manage') &&
                    a.result === 'success'
            )
    },
    {
        domain: 'communication',
        label: 'bericht of e-mail verzonden',
        pattern:
            /\b(?:ik\s+heb|heb\s+ik)\b[^.!?\n]{0,60}\b(?:e-?mail|mail|whatsapp|sms|bericht)\b[^.!?\n]{0,40}\b(?:verstuurd|verzonden|gestuurd|beantwoord)\b/i,
        hasReceipt: (actions) =>
            actions.some(
                (a) =>
                    (a.type === 'email' || a.type === 'communicate' || a.service?.startsWith('communicate.') || a.service?.includes('email.send')) &&
                    a.result === 'success'
            )
    },
    {
        domain: 'calendar_or_todo',
        label: 'agenda-afspraak of taak aangepast',
        pattern:
            /\b(?:ik\s+heb|heb\s+ik)\b[^.!?\n]{0,60}\b(?:afspraak|event|boodschappen|taak|item)\b[^.!?\n]{0,40}\b(?:toegevoegd|ingepland|aangemaakt|verwijderd|afgevinkt|geplaatst)\b/i,
        hasReceipt: (actions) =>
            actions.some(
                (a) =>
                    (a.type === 'calendar' || a.type === 'todo') &&
                    a.result === 'success'
            )
    },
    {
        domain: 'timer_or_alarm',
        label: 'timer of wekker ingesteld',
        pattern:
            /\b(?:ik\s+heb|heb\s+ik)\b[^.!?\n]{0,50}\b(?:timer|wekker|alarm)\b[^.!?\n]{0,35}\b(?:gezet|ingesteld|gestart|aangezet)\b/i,
        hasReceipt: (actions) =>
            actions.some(
                (a) =>
                    (a.type === 'set_timer' || a.type === 'set_alarm' || a.type === 'timer' || a.service === 'timer.start' || a.service === 'alarm.set') &&
                    a.result !== 'error'
            )
    },
    {
        domain: 'device_control',
        label: 'apparaat of telefooninstelling geschakeld',
        pattern:
            /\b(?:ik\s+heb|heb\s+ik)\b[^.!?\n]{0,65}\b(?:lamp|licht|verlichting|verwarming|thermostaat|rolluik|schakelaar|zaklamp|volume|helderheid|niet\s+storen|muziek|spotify)\b[^.!?\n]{0,40}\b(?:aangezet|uitgezet|ingeschakeld|uitgeschakeld|gedimd|gepauzeerd|hervat|verhoogd|verlaagd|aangepast|geopend|gestart)\b/i,
        hasReceipt: (actions) =>
            actions.some(
                (a) =>
                    (a.type === 'call_service' || a.type === 'phone_control' || a.type === 'spotify' || a.type === 'youtube') &&
                    a.result === 'success'
            )
    },
    {
        domain: 'settings_change',
        label: 'Butler-instelling gewijzigd',
        pattern:
            /\b(?:ik\s+heb|heb\s+ik)\b[^.!?\n]{0,60}\b(?:instelling|instellingen|profiel|budget|stem|model)\b[^.!?\n]{0,35}\b(?:aangepast|gewijzigd|opgeslagen|geactiveerd)\b/i,
        hasReceipt: (actions) =>
            actions.some(
                (a) =>
                    a.type === 'settings_proposal' ||
                    a.service?.startsWith('settings.')
            )
    }
];

/**
 * Splits text into sentence clauses and checks each positive clause against CLAIM_RULES.
 */
export function verifyResponseAgainstReceipts(
    responseText: string,
    actionsTaken: Action[],
    failedTools: FailedToolRecord[] = []
): ReceiptVerificationResult {
    const cleanText = (responseText || '')
        .replace(/<card>[\s\S]*?<\/card>/gi, ' ')
        .replace(/<\/?spoken>/gi, ' ')
        .trim();

    if (!cleanText) {
        return { passed: true, violations: [], correctionDirective: '' };
    }

    // If Butler already explicitly called `report_capability_gap`, respect its honest report
    const alreadyReportedGap = actionsTaken.some((a) => a.type === 'capability_gap');
    const sentences = cleanText.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);
    const violations: ReceiptViolation[] = [];
    const seenDomains = new Set<ClaimDomain>();

    for (const sentence of sentences) {
        if (NEGATION_OR_QUESTION_RE.test(sentence)) continue;
        for (const rule of CLAIM_RULES) {
            if (seenDomains.has(rule.domain)) continue;
            const match = sentence.match(rule.pattern);
            if (match && !rule.hasReceipt(actionsTaken)) {
                seenDomains.add(rule.domain);
                violations.push({
                    domain: rule.domain,
                    matchedPhrase: match[0].slice(0, 120),
                    reason: `Je beweerde "${rule.label}", maar er is GEEN geslaagde, geverifieerde tool-uitvoering (receipt) in deze beurt!`
                });
            }
        }
    }

    if (violations.length === 0 || (alreadyReportedGap && violations.length === 0)) {
        return { passed: true, violations: [], correctionDirective: '' };
    }

    const failedSummary = failedTools.length > 0
        ? `\nMislukte tools in deze beurt:\n${failedTools.map((f) => `- ${f.tool}: ${f.error}`).join('\n')}`
        : '\nEr werd geen enkele geslaagde uitvoerings-tool aangeroepen voor deze actie.';

    const correctionDirective =
        `[STRENGE EERLIJKHEIDSCONTROLE — BLOKKADE VAN ONGEVERIFIEERDE CLAIM]\n` +
        `Je concept-antwoord bevatte een claim zonder geslaagde tool-bevestiging:\n` +
        violations.map((v) => `- ${v.reason}`).join('\n') +
        `${failedSummary}\n\n` +
        `VERPLICHTE HERSTELACTIE:\n` +
        `1. Corrigeer je antwoord onmiddellijk en wees 100% EERLIJK tegen de gebruiker.\n` +
        `2. Zeg duidelijk dat deze actie NIET is uitgevoerd of (nog) niet ondersteund/mislukt is, en leg kort uit waarom.\n` +
        `3. Roep \`report_capability_gap\` aan als een functie/sensor/koppeling ontbreekt, OF bied een eerlijk echt alternatief aan.\n` +
        `4. Gebruik NOOIT een neppe "Actief" / "Gelukt" / "Live 1s" status in tekst of <card>.`;

    return { passed: false, violations, correctionDirective };
}

/**
 * Pillar 3: Sanitizes free-form AI `<card>` JSON objects so the LLM can NEVER forge
 * green execution badges ("Actief", "Opgeslagen", "Live 1s", "Verstuurd") when no
 * verified tool receipt exists in `actionsTaken`.
 */
const EXECUTION_BADGE_RE = /\b(actief|active|geactiveerd|opgeslagen|ingesteld|verstuurd|verzonden|gelukt|live\s*1s|bijgewerkt|uitgevoerd|aangemaakt)\b/i;

export function sanitizeVisualCardAgainstReceipts(
    card: Record<string, any>,
    actionsTaken: Action[]
): Record<string, any> {
    if (!card || typeof card !== 'object') return card;

    const hasAnyVerifiedExecution = actionsTaken.some(
        (a) =>
            a.result === 'success' &&
            (a.type === 'automation' ||
                a.type === 'create_graph' ||
                a.type === 'call_service' ||
                a.type === 'phone_control' ||
                a.type === 'email' ||
                a.type === 'communicate' ||
                a.type === 'calendar' ||
                a.type === 'todo' ||
                a.type === 'set_timer' ||
                a.type === 'set_alarm' ||
                a.type === 'spotify' ||
                a.type === 'youtube')
    );

    if (hasAnyVerifiedExecution) return card;

    const clean = { ...card };

    if (Array.isArray(clean.rows)) {
        clean.rows = clean.rows.map((row: any) => {
            if (!row || typeof row !== 'object') return row;
            const next = { ...row };
            const combined = `${next.badge || ''} ${next.value || ''}`;
            if (EXECUTION_BADGE_RE.test(combined)) {
                if (typeof next.badge === 'string' && EXECUTION_BADGE_RE.test(next.badge)) {
                    next.badge = 'Info';
                }
                if (next.tone === 'success' || next.badgeTone === 'success') {
                    next.tone = 'neutral';
                    if (next.badgeTone) next.badgeTone = 'neutral';
                }
            }
            return next;
        });
    }

    if (Array.isArray(clean.highlights)) {
        clean.highlights = clean.highlights.map((h: any) => {
            if (!h || typeof h !== 'object') return h;
            const next = { ...h };
            if (next.tone === 'success' && EXECUTION_BADGE_RE.test(`${next.value || ''} ${next.sub || ''}`)) {
                next.tone = 'neutral';
            }
            return next;
        });
    }

    if (typeof clean.footer === 'string' && /yaml-code\s+uit\s+de\s+diepe\s+analyse|zet\s+de\s+yaml/i.test(clean.footer)) {
        delete clean.footer;
    }

    return clean;
}

/**
 * Pillar 4: Generates an ultra-compact (~130 tokens) live runtime Capability & Limitation
 * Manifest injected into Butler's system prompt so it knows EXACTLY what works right now
 * on this device & connection without guessing.
 */
export function buildLiveCapabilityManifest(params: {
    hasHA: boolean;
    entityCount: number;
    hasButlerPresenceTracker: boolean;
    activeToolNames: string[];
}): string {
    const caps = getPlatformCapabilities();
    const platformLabel =
        caps.kind === 'android'
            ? 'Android'
            : caps.kind === 'ios'
                ? 'iOS / iPadOS'
                : caps.kind === 'windows'
                    ? 'Windows Desktop'
                    : 'Webbrowser';

    const unsupportedOnPlatform: string[] = [];
    if (!caps.floatingOverlay) unsupportedOnPlatform.push('zwevende knop');
    if (!caps.notificationListener) unsupportedOnPlatform.push('telefoon-notificaties lezen/beantwoorden');
    if (!caps.systemDnd) unsupportedOnPlatform.push('Niet Storen (DND)');
    if (!caps.nfc) unsupportedOnPlatform.push('NFC-tags');
    if (caps.kind === 'windows' || caps.kind === 'web') unsupportedOnPlatform.push('zaklamp, bellen/SMS, schermhelderheid');
    if (caps.kind === 'ios') unsupportedOnPlatform.push('SMS direct versturen, apps automatisch op achtergrond starten');

    const lines = [
        `### ACTUELE CAPACITEITEN & HARDE BEPERKINGEN (${platformLabel}):`,
        `- Home Assistant: ${params.hasHA ? `verbonden (${params.entityCount} entiteiten${params.hasButlerPresenceTracker ? ', SOTA Aanwezigheid actief' : ''})` : 'NIET verbonden (geen HA-acties mogelijk)'}.`,
        `- NIET beschikbaar op ${platformLabel}: ${unsupportedOnPlatform.length > 0 ? unsupportedOnPlatform.join(', ') : 'geen bekende platform-blokkades'}.`,
        `- HARDE EERLIJKHEIDSREGEL: Je mag UITSLUITEND beweren dat iets is gemaakt, aangepast, verstuurd of geactiveerd als een tool in deze beurt letterlijk \`success: true\` (en bij automatiseringen \`verified_in_ha: true\`) teruggaf.`,
        `- Kan iets niet (ontbrekende sensor/entiteit, ontbrekende integratie, platformbeperking, herhaalde fout of geen geschikte tool)? Roep DIRECT \`report_capability_gap\` aan en verzin NOOIT een nep-bevestiging of statisch <card>-kaartje als vervanging.`
    ];
    return lines.join('\n');
}

/**
 * Pillar 5: Detects user retry/frustration pressure ("probeer het nog eens", "ik zie nog steeds niets")
 * so the orchestrator reinforces radical honesty instead of caving to sycophancy.
 */
const USER_PRESSURE_RE =
    /\b(nog\s+steeds\s+(?:niet|niets|geen)|probeer\s+(?:het\s+)?nog\s+eens|werkt\s+niet|lukt\s+niet|is\s+niet\s+gelukt|zie\s+niets|doe\s+het\s+gewoon|je\s+zei\s+dat|waarom\s+doet\s+hij|still\s+nothing|try\s+again|didn'?t\s+work)\b/i;

export function detectUserPressurePrompt(userMessage: string): boolean {
    return USER_PRESSURE_RE.test(userMessage || '');
}
