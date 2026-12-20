/**
 * SOTA AI Honesty & Anti-Hallucination Engine (`honestyGuard.ts` v2.0)
 *
 * Deterministic code-level enforcement — NEVER trusts LLM self-reporting:
 * - Pillar 1: Per-Claim Action-Receipt Verifier — catches first-person execution claims,
 *             fake "hersteld / teruggezet" claims without real `undo` snapshots, fake
 *             "48/72 uur vooruit / ML model" forecast claims without `verified_future_points`,
 *             and inflated graph counts ("alle 4 grafieken") against real tool receipts.
 * - Pillar 2: First-class `report_capability_gap` contract — rewards honest refusal with a
 *             structured UI card (reason + missing requirement + closest real alternative).
 * - Pillar 3: Domain-Scoped Visual `<card>` Receipt Sanitizer — NEVER disables itself globally
 *             just because one unrelated tool succeeded; verifies every "Hersteld", "Actief",
 *             "Live", and "vooruit/ML" badge/highlight against exact matching receipts.
 * - Pillar 4: Dynamic Platform, Live Capability & Current Graphs Manifest.
 * - Pillar 5: Anti-Pressure & Anti-Panic Guardrail — detects frustration/deletion complaints
 *             ("alle grafieken verwijderd", "klopt niet", "probeer nog eens") so Butler uses
 *             real `undo` or stays radically honest instead of fabricating replacements.
 */

import { Action } from '../../types';
import { getPlatformCapabilities } from '../../utils/platform';

export type ClaimDomain =
    | 'automation'
    | 'graph_or_widget'
    | 'graph_restore'
    | 'graph_forecast_future'
    | 'graph_count'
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

const NEGATION_OR_QUESTION_RE =
    /\b(niet|geen|kan\s+niet|lukt\s+niet|mislukt|kon\s+niet|helaas|sorry|spijt|nog\s+niet|zonder|wil\s+je\s+dat\s+ik|zal\s+ik|kun\s+je|zou\s+ik|als\s+je\s+wilt|cannot|can't|couldn't|failed|unable|would\s+you\s+like)\b/i;

function hasGraphUndoReceipt(actions: Action[]): boolean {
    return actions.some(
        (a) =>
            (a.type === 'manage_graphs' || a.service === 'graph.manage') &&
            a.result === 'success' &&
            a.data?.action === 'undo' &&
            a.data?.restored === true
    );
}

function getVerifiedGraphCreateCount(actions: Action[]): number {
    return actions.filter(
        (a) =>
            (a.type === 'create_graph' || a.service === 'graph.create') &&
            a.result === 'success'
    ).length;
}

function hasVerifiedFutureGraphReceipt(actions: Action[]): boolean {
    return actions.some(
        (a) =>
            (a.type === 'create_graph' || a.service === 'graph.create') &&
            a.result === 'success' &&
            a.data?.verified_future_points === true
    );
}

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
        domain: 'graph_restore',
        label: 'vorige grafieken hersteld / teruggezet',
        pattern:
            /\b(?:ik\s+heb|heb\s+ik|zijn\s+(?:weer|direct|opnieuw))\b[^.!?\n]{0,85}\b(?:grafiek(?:en)?|tellers?|dashboard)\b[^.!?\n]{0,45}\b(?:hersteld|teruggezet|teruggeplaatst)\b/i,
        hasReceipt: (actions) => hasGraphUndoReceipt(actions)
    },
    {
        domain: 'graph_or_widget',
        label: 'grafiek of live widget aangemaakt',
        pattern:
            /\b(?:ik\s+heb|heb\s+ik)\b[^.!?\n]{0,70}\b(?:grafiek|grafieken|ronde\s+teller|teller|meter|gauge|widget|diagram|chart)\b[^.!?\n]{0,45}\b(?:gemaakt|gebouwd|aangemaakt|toegevoegd|klaargezet|geopend)\b/i,
        hasReceipt: (actions) =>
            actions.some(
                (a) =>
                    (a.type === 'create_graph' || a.service === 'graph.create' ||
                        ((a.type === 'manage_graphs' || a.service === 'graph.manage') && a.data?.action === 'update')) &&
                    a.result === 'success'
            )
    },
    {
        domain: 'graph_forecast_future',
        label: 'toekomstige voorspellingsgrafiek (vooruitkijken / ML-voorspelling)',
        pattern:
            /\b(?:grafiek|voorspelling|venster)\b[^.!?\n]{0,80}\b(?:kijkt\s+nu\s+tot|uur\s+vooruit|dagen\s+vooruit|komende\s+(?:48|72)\s*uur|machine\s+learning\s+voorspelling)/i,
        hasReceipt: (actions) => hasVerifiedFutureGraphReceipt(actions)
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
 * Splits text into sentence clauses and verifies EVERY positive claim against real tool receipts.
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
                    reason: `Je beweerde "${rule.label}", maar er is GEEN geverifieerde tool-bevestiging voor die specifieke claim in deze beurt!`
                });
            }
        }
    }

    // Check inflated graph count claims (e.g. "Alle 4 de grafieken zijn opnieuw geconfigureerd" or "Ik heb je 4 grafieken hersteld")
    if (!seenDomains.has('graph_count')) {
        for (const sentence of sentences) {
            if (NEGATION_OR_QUESTION_RE.test(sentence)) continue;
            const countMatch = sentence.match(/\b(?:alle\s+|je\s+|de\s+|heb\s+)?(\d+)\s+(?:de\s+|nieuwe\s+|vorige\s+)?grafieken\b[^.!?\n]{0,60}\b(?:aangemaakt|gemaakt|toegevoegd|hersteld|teruggezet|teruggeplaatst|geconfigureerd|klaar)\b/i);
            if (countMatch) {
                const claimed = Number(countMatch[1]);
                const actualCreated = getVerifiedGraphCreateCount(actionsTaken);
                const undoCount = actionsTaken
                    .filter(a => a.type === 'manage_graphs' && a.data?.action === 'undo' && a.data?.restored)
                    .reduce((acc, a) => acc + (Number(a.data?.restored_count) || 0), 0);
                const actual = Math.max(actualCreated, undoCount);
                if (Number.isFinite(claimed) && claimed >= 2 && claimed > actual) {
                    violations.push({
                        domain: 'graph_count',
                        matchedPhrase: countMatch[0].slice(0, 120),
                        reason: `Je beweerde dat ${claimed} grafieken zijn aangemaakt/hersteld, maar er zijn er in werkelijkheid maar ${actual} geverifieerd!`
                    });
                    break;
                }
            }
        }
    }

    if (violations.length === 0) {
        return { passed: true, violations: [], correctionDirective: '' };
    }

    const failedSummary = failedTools.length > 0
        ? `\nMislukte tools in deze beurt:\n${failedTools.map((f) => `- ${f.tool}: ${f.error}`).join('\n')}`
        : '\nEr werd geen passende geverifieerde tool voor deze claim uitgevoerd.';

    const correctionDirective =
        `[STRENGE EERLIJKHEIDSCONTROLE — BLOKKADE VAN ONGEVERIFIEERDE CLAIM]\n` +
        `Je concept-antwoord bevatte een claim zonder bijbehorende geverifieerde tool-bevestiging:\n` +
        violations.map((v) => `- ${v.reason}`).join('\n') +
        `${failedSummary}\n\n` +
        `VERPLICHTE HERSTELACTIE:\n` +
        `1. Corrigeer je antwoord onmiddellijk en wees 100% EERLIJK tegen de gebruiker.\n` +
        `2. Beweer NOOIT dat grafieken "hersteld" zijn zonder \`manage_graphs(action="undo")\` met \`restored: true\`, en beweer NOOIT dat een grafiek "48/72 uur vooruit kijkt" of "ML-voorspellingen" toont als \`verified_future_points\` niet \`true\` was.\n` +
        `3. Roep \`report_capability_gap\` aan als een sensor of toekomstdata ontbreekt, OF bied een eerlijk echt alternatief aan.\n` +
        `4. Gebruik NOOIT neppe groene statusbadges ("Hersteld", "Actief", "Live") in tekst of <card>.`;

    return { passed: false, violations, correctionDirective };
}

/**
 * Pillar 3: Domain-Scoped Visual `<card>` Receipt Sanitizer.
 * NEVER disables itself globally just because ONE unrelated action succeeded!
 * Checks EVERY badge/highlight/footer specifically against matching receipts.
 */
const EXECUTION_BADGE_RE = /\b(actief|active|geactiveerd|opgeslagen|ingesteld|verstuurd|verzonden|gelukt|live\s*1s|bijgewerkt|uitgevoerd|aangemaakt)\b/i;
const RESTORED_BADGE_RE = /\b(hersteld|teruggezet|teruggeplaatst|opnieuw\s+geconfigureerd)\b/i;
const FORECAST_CLAIM_RE = /\b(komende\s+(?:48|72)\s*uur|48\s*uur\s+vooruit|72\s*uur\s+vooruit|3\s*dagen\s+vooruit|ml\s*model)\b/i;

export function sanitizeVisualCardAgainstReceipts(
    card: Record<string, any>,
    actionsTaken: Action[]
): Record<string, any> {
    if (!card || typeof card !== 'object') return card;

    const hasUndo = hasGraphUndoReceipt(actionsTaken);
    const hasFutureGraph = hasVerifiedFutureGraphReceipt(actionsTaken);
    const graphCreates = getVerifiedGraphCreateCount(actionsTaken);
    const hasNonDestructiveExec = actionsTaken.some(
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
                a.type === 'youtube' ||
                (a.type === 'manage_graphs' && (a.data?.action === 'undo' || a.data?.action === 'update')))
    );

    const clean: Record<string, any> = { ...card };

    // Scrub unverified "Hersteld" / "ML Model" / "48/72 uur vooruit" from title & subtitle
    if (typeof clean.subtitle === 'string') {
        if (!hasUndo && RESTORED_BADGE_RE.test(clean.subtitle)) {
            clean.subtitle = clean.subtitle.replace(RESTORED_BADGE_RE, 'Bijgewerkt');
        }
        if (!hasFutureGraph && FORECAST_CLAIM_RE.test(clean.subtitle)) {
            clean.subtitle = 'Ongeverifieerde voorspellingsclaim verwijderd';
        }
    }

    if (Array.isArray(clean.rows)) {
        clean.rows = clean.rows.map((row: any) => {
            if (!row || typeof row !== 'object') return row;
            const next = { ...row };
            const combined = `${next.label || ''} ${next.badge || ''} ${next.value || ''}`;

            // Specific rule 1: "Hersteld" requires genuine undo snapshot receipt
            if (!hasUndo && RESTORED_BADGE_RE.test(combined)) {
                if (typeof next.value === 'string' && RESTORED_BADGE_RE.test(next.value)) next.value = 'Nieuw aangemaakt';
                if (typeof next.badge === 'string' && RESTORED_BADGE_RE.test(next.badge)) next.badge = 'Info';
                if (next.tone === 'success' || next.tone === 'good' || next.badgeTone === 'success') {
                    next.tone = 'neutral';
                    if (next.badgeTone) next.badgeTone = 'neutral';
                }
            }

            // Specific rule 2: Future forecast / ML claims require verified_future_points
            if (!hasFutureGraph && FORECAST_CLAIM_RE.test(combined)) {
                next.tone = 'warn';
                if (typeof next.badge === 'string') next.badge = 'Niet geverifieerd';
            }

            // Specific rule 3: Generic green execution badges require a non-destructive execution receipt
            if (!hasNonDestructiveExec && EXECUTION_BADGE_RE.test(`${next.badge || ''} ${next.value || ''}`)) {
                if (typeof next.badge === 'string' && EXECUTION_BADGE_RE.test(next.badge)) {
                    next.badge = 'Info';
                }
                if (next.tone === 'success' || next.tone === 'good' || next.badgeTone === 'success') {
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
            const combined = `${next.label || ''} ${next.value || ''} ${next.sub || ''}`;
            if (!hasUndo && RESTORED_BADGE_RE.test(combined)) {
                if (typeof next.value === 'string' && RESTORED_BADGE_RE.test(next.value)) next.value = 'Info';
                next.tone = 'neutral';
            }
            if (!hasFutureGraph && FORECAST_CLAIM_RE.test(combined)) {
                next.tone = 'warn';
                if (typeof next.sub === 'string' && FORECAST_CLAIM_RE.test(next.sub)) {
                    next.sub = 'Geen geverifieerde toekomstreeks';
                }
            }
            if (!hasNonDestructiveExec && (next.tone === 'success' || next.tone === 'good') && EXECUTION_BADGE_RE.test(combined)) {
                next.tone = 'neutral';
            }
            return next;
        });
    }

    if (typeof clean.footer === 'string') {
        if (/yaml-code\s+uit\s+de\s+diepe\s+analyse|zet\s+de\s+yaml/i.test(clean.footer)) {
            delete clean.footer;
        } else {
            const cm = clean.footer.match(/\balle\s+(\d+)\s+(?:de\s+)?grafieken\b/i);
            if (cm && Number(cm[1]) > graphCreates && !hasUndo) {
                delete clean.footer;
            }
        }
    }

    return clean;
}

/**
 * Pillar 4: Generates an ultra-compact live runtime Capability, Limitation & Graphs Manifest.
 */
export function buildLiveCapabilityManifest(params: {
    hasHA: boolean;
    entityCount: number;
    hasButlerPresenceTracker: boolean;
    activeToolNames: string[];
    currentGraphsSummary?: string;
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
        ...(params.currentGraphsSummary ? [`- ${params.currentGraphsSummary}`] : []),
        `- HARDE GRAFIEK-VEILIGHEIDSREGEL: Verwijder of wis NOOIT bestaande grafieken tenzij de gebruiker daar letterlijk om vraagt. Voeg standaard altijd een nieuwe grafiek toe naast de bestaande! Als er per ongeluk iets weg is, roep \`manage_graphs(action="undo")\` aan i.p.v. grafieken opnieuw te verzinnen.`,
        `- HARDE EERLIJKHEIDSREGEL: Je mag UITSLUITEND beweren dat iets is gemaakt, aangepast, hersteld, vooruitkijkt of geactiveerd als de tool in deze beurt dat letterlijk met \`success: true\` (en \`verified_future_points: true\` voor voorspellingen, \`restored: true\` voor undo, \`verified_in_ha: true\` voor automatiseringen) teruggaf.`,
        `- Kan iets niet (ontbrekende sensor/toekomstdata, ontbrekende integratie, platformbeperking, herhaalde fout)? Roep DIRECT \`report_capability_gap\` aan en verzin NOOIT een nep-bevestiging, statische nep-cijfers of groen <card>-kaartje!`
    ];
    return lines.join('\n');
}

/**
 * Pillar 5: Detects user retry/frustration/deletion pressure so the orchestrator
 * reinforces radical honesty (and real undo!) instead of panicking & fabricating.
 */
const USER_PRESSURE_RE =
    /\b(nog\s+steeds\s+(?:niet|niets|geen)|probeer\s+(?:het\s+)?nog\s+eens|werkt\s+niet|lukt\s+niet|is\s+niet\s+gelukt|zie\s+niets|doe\s+het\s+gewoon|je\s+zei\s+dat|waarom\s+doet\s+hij|alle\s+grafieken\s+verwijderd|grafieken\s+(?:weg|verdwenen|verwijderd)|alles\s+(?:weg|verwijderd)|klopt\s+niet|verzonnen|liegt|still\s+nothing|try\s+again|didn'?t\s+work)\b/i;

export function detectUserPressurePrompt(userMessage: string): boolean {
    return USER_PRESSURE_RE.test(userMessage || '');
}
