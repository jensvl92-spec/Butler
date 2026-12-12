/**
 * SOTA Home Assistant Automation Normalizer, Auto-Repair & Strict Validator
 *
 * Prevents HTTP 400 Voluptuous rejections from Home Assistant by:
 * 1. Cleaning corrupted entity_ids (e.g. stray trailing `}}]`, quotes, whitespace)
 *    while preserving valid Jinja2 templates like `{{ this.entity_id }}`.
 * 2. Normalizing HA 2024.10–2026 plural/singular keys (`triggers` -> `trigger`,
 *    `conditions` -> `condition`, `actions` -> `action`, `trigger: 'state'` -> `platform: 'state'`).
 * 3. Auto-repairing bare service names (e.g. `turn_on` -> `light.turn_on`) from target entity_id.
 * 4. Catching & rejecting malformed multi-automation payloads (e.g. a 2nd automation stuffed into `action[1]`).
 * 5. Supporting `one_time: true` (adds safe self-disable `automation.turn_off` on `{{ this.entity_id }}`
 *    and optional expiry timestamp condition so "enkel voor vanavond" works cleanly in ONE automation).
 * 6. Cross-checking entity_ids against live HA devices when available, returning actionable fix hints
 *    directly to the ReAct LLM for automatic self-healing.
 */

const VALID_TRIGGER_PLATFORMS = new Set([
    'state',
    'numeric_state',
    'time',
    'time_pattern',
    'sun',
    'zone',
    'template',
    'event',
    'homeassistant',
    'calendar',
    'webhook',
    'device',
    'tag',
    'persistent_notification',
    'geo_location',
    'conversation',
    'mqtt'
]);

const VALID_CONDITION_TYPES = new Set([
    'state',
    'numeric_state',
    'time',
    'sun',
    'zone',
    'template',
    'and',
    'or',
    'not',
    'trigger',
    'device'
]);

const VALID_MODES = new Set(['single', 'restart', 'queued', 'parallel']);

const VALID_ACTION_PRIMITIVES = new Set([
    'action',
    'service',
    'delay',
    'wait_template',
    'wait_for_trigger',
    'choose',
    'if',
    'repeat',
    'parallel',
    'sequence',
    'variables',
    'stop',
    'event',
    'scene',
    'device_id'
]);

// Keys that belong to a top-level automation object and are NEVER valid inside an action step
const FORBIDDEN_ACTION_KEYS = new Set([
    'trigger',
    'triggers',
    'condition',
    'conditions',
    'action_list',
    'mode',
    'description',
    'id'
]);

const ENTITY_ID_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const SERVICE_NAME_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/;

export interface NormalizedHAAutomation {
    id: string;
    alias: string;
    description: string;
    trigger: Record<string, any>[];
    condition: Record<string, any>[];
    action: Record<string, any>[];
    mode: 'single' | 'restart' | 'queued' | 'parallel';
}

export interface AutomationValidationResult {
    valid: boolean;
    config?: NormalizedHAAutomation;
    errors: string[];
    repairs: string[];
}

export function isJinjaTemplate(val: unknown): boolean {
    if (typeof val !== 'string') return false;
    const s = val.trim();
    return (s.includes('{{') && s.includes('}}')) || (s.includes('{%') && s.includes('%}'));
}

/**
 * Cleans a single entity_id string (strips stray trailing `}}]`, quotes, brackets, spaces)
 * while leaving valid Jinja templates untouched.
 */
export function sanitizeEntityIdString(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (isJinjaTemplate(trimmed)) return trimmed;

    // Strip any stray punctuation/JSON/bracket artifacts (like `light.lamp_gastentoilet}}]`)
    const cleaned = trimmed
        .replace(/^[\s"'`[{(\\]+/, '')
        .replace(/[\s"'`\]})\\,;]+$/g, '')
        .trim()
        .toLowerCase();

    // If a valid entity_id is embedded inside stray junk, extract it cleanly
    if (!ENTITY_ID_RE.test(cleaned)) {
        const match = cleaned.match(/[a-z0-9_]+\.[a-z0-9_]+/);
        if (match) return match[0];
    }
    return cleaned;
}

function sanitizeEntityIdField(
    raw: unknown,
    path: string,
    errors: string[],
    repairs: string[],
    referencedEntities: Set<string>
): string | string[] | undefined {
    if (raw === undefined || raw === null) return undefined;

    if (Array.isArray(raw)) {
        const cleanedList: string[] = [];
        for (let i = 0; i < raw.length; i++) {
            const orig = String(raw[i] ?? '').trim();
            const clean = sanitizeEntityIdString(orig);
            if (!clean) {
                errors.push(`${path}[${i}] is leeg.`);
                continue;
            }
            if (clean !== orig && !isJinjaTemplate(clean)) {
                repairs.push(`${path}[${i}]: "${orig}" -> "${clean}"`);
            }
            if (!isJinjaTemplate(clean) && !ENTITY_ID_RE.test(clean)) {
                errors.push(`${path}[${i}] ("${orig}") is geen geldige entity_id (verwacht formaat: domein.naam).`);
                continue;
            }
            if (!isJinjaTemplate(clean)) referencedEntities.add(clean);
            cleanedList.push(clean);
        }
        return cleanedList.length === 1 ? cleanedList[0] : cleanedList;
    }

    const orig = String(raw).trim();
    const clean = sanitizeEntityIdString(orig);
    if (!clean) {
        errors.push(`${path} is leeg.`);
        return undefined;
    }
    if (clean !== orig && !isJinjaTemplate(clean)) {
        repairs.push(`${path}: "${orig}" -> "${clean}"`);
    }
    if (!isJinjaTemplate(clean) && !ENTITY_ID_RE.test(clean)) {
        errors.push(`${path} ("${orig}") is geen geldige entity_id (verwacht formaat: domein.naam).`);
        return undefined;
    }
    if (!isJinjaTemplate(clean)) referencedEntities.add(clean);
    return clean;
}

function inferDomainFromEntityField(entityField: unknown): string | null {
    const first = Array.isArray(entityField) ? entityField[0] : entityField;
    if (typeof first !== 'string' || isJinjaTemplate(first)) return null;
    const clean = sanitizeEntityIdString(first);
    const dot = clean.indexOf('.');
    return dot > 0 ? clean.slice(0, dot) : null;
}

function normalizeTriggerItem(
    raw: any,
    idx: number,
    errors: string[],
    repairs: string[],
    referencedEntities: Set<string>
): Record<string, any> | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push(`trigger[${idx}] moet een geldig object zijn.`);
        return null;
    }

    const item: Record<string, any> = { ...raw };

    // Convert HA 2024.10+ `{ trigger: 'state', ... }` -> `{ platform: 'state', ... }`
    if (!item.platform && typeof item.trigger === 'string') {
        item.platform = item.trigger.trim().toLowerCase();
        delete item.trigger;
        repairs.push(`trigger[${idx}]: 'trigger' genormaliseerd naar 'platform: ${item.platform}'`);
    } else if (typeof item.platform === 'string') {
        item.platform = item.platform.trim().toLowerCase();
        // Remove duplicate `trigger` key if both were provided
        if (typeof item.trigger === 'string') delete item.trigger;
    }

    // Auto-infer platform if missing but unmistakable fields are present
    if (!item.platform) {
        if (item.entity_id && (item.above !== undefined || item.below !== undefined)) {
            item.platform = 'numeric_state';
            repairs.push(`trigger[${idx}]: ontbrekend platform afgeleid als 'numeric_state'`);
        } else if (item.entity_id && item.zone) {
            item.platform = 'zone';
            repairs.push(`trigger[${idx}]: ontbrekend platform afgeleid als 'zone'`);
        } else if (item.entity_id) {
            item.platform = 'state';
            repairs.push(`trigger[${idx}]: ontbrekend platform afgeleid als 'state'`);
        } else if (item.at) {
            item.platform = 'time';
            repairs.push(`trigger[${idx}]: ontbrekend platform afgeleid als 'time'`);
        } else if (item.value_template) {
            item.platform = 'template';
            repairs.push(`trigger[${idx}]: ontbrekend platform afgeleid als 'template'`);
        } else if (item.event === 'sunrise' || item.event === 'sunset') {
            item.platform = 'sun';
            repairs.push(`trigger[${idx}]: ontbrekend platform afgeleid als 'sun'`);
        }
    }

    if (!item.platform || !VALID_TRIGGER_PLATFORMS.has(item.platform)) {
        errors.push(
            `trigger[${idx}] heeft een ongeldig of ontbrekend platform ("${item.platform || ''}"). Gebruik een standaard HA platform zoals "state", "numeric_state", "time", "sun", "zone" of "template".`
        );
        return null;
    }

    // Strip stray `options` wrapper if mistakenly emitted on standard platforms
    if (item.options && typeof item.options === 'object' && item.platform !== 'device') {
        Object.assign(item, item.options);
        delete item.options;
        repairs.push(`trigger[${idx}]: geneste 'options' uitgepakt`);
    }

    if (item.entity_id !== undefined) {
        const cleanId = sanitizeEntityIdField(item.entity_id, `trigger[${idx}].entity_id`, errors, repairs, referencedEntities);
        if (cleanId !== undefined) item.entity_id = cleanId;
    }
    if (item.zone !== undefined) {
        const cleanZone = sanitizeEntityIdField(item.zone, `trigger[${idx}].zone`, errors, repairs, referencedEntities);
        if (cleanZone !== undefined) item.zone = cleanZone;
    }

    // Validate required fields for the most common trigger types
    if (item.platform === 'state') {
        if (!item.entity_id) {
            errors.push(`trigger[${idx}] (platform: state) mist een verplicht 'entity_id' veld.`);
            return null;
        }
    } else if (item.platform === 'numeric_state') {
        if (!item.entity_id || (item.above === undefined && item.below === undefined)) {
            errors.push(`trigger[${idx}] (platform: numeric_state) vereist 'entity_id' en 'above' of 'below'.`);
            return null;
        }
    } else if (item.platform === 'time') {
        if (!item.at) {
            errors.push(`trigger[${idx}] (platform: time) mist 'at' (bijv. "22:00:00").`);
            return null;
        }
        // Normalize HH:MM -> HH:MM:00
        if (typeof item.at === 'string' && /^\d{1,2}:\d{2}$/.test(item.at.trim())) {
            const [h, m] = item.at.trim().split(':');
            item.at = `${h.padStart(2, '0')}:${m}:00`;
        }
    } else if (item.platform === 'zone') {
        if (!item.entity_id || !item.zone) {
            errors.push(`trigger[${idx}] (platform: zone) vereist zowel 'entity_id' als 'zone'.`);
            return null;
        }
        if (!item.event) {
            item.event = 'enter';
            repairs.push(`trigger[${idx}]: ontbrekend zone-event ingesteld op 'enter'`);
        }
    } else if (item.platform === 'sun') {
        if (item.event !== 'sunrise' && item.event !== 'sunset') {
            errors.push(`trigger[${idx}] (platform: sun) vereist event: "sunrise" of "sunset".`);
            return null;
        }
    } else if (item.platform === 'template') {
        if (!item.value_template) {
            errors.push(`trigger[${idx}] (platform: template) mist 'value_template'.`);
            return null;
        }
    }

    return item;
}

function normalizeConditionItem(
    raw: any,
    path: string,
    errors: string[],
    repairs: string[],
    referencedEntities: Set<string>
): Record<string, any> | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push(`${path} moet een geldig object zijn.`);
        return null;
    }

    const item: Record<string, any> = { ...raw };
    if (!item.condition && typeof item.platform === 'string') {
        item.condition = item.platform.trim().toLowerCase();
        delete item.platform;
        repairs.push(`${path}: 'platform' genormaliseerd naar 'condition: ${item.condition}'`);
    } else if (typeof item.condition === 'string') {
        item.condition = item.condition.trim().toLowerCase();
    }

    if (!item.condition) {
        if (item.value_template) item.condition = 'template';
        else if (item.after || item.before || item.weekday) item.condition = 'time';
        else if (item.entity_id && (item.above !== undefined || item.below !== undefined)) item.condition = 'numeric_state';
        else if (item.entity_id && item.state !== undefined) item.condition = 'state';
    }

    if (!item.condition || !VALID_CONDITION_TYPES.has(item.condition)) {
        errors.push(`${path} heeft een ongeldig of ontbrekend 'condition' type ("${item.condition || ''}").`);
        return null;
    }

    if (item.entity_id !== undefined) {
        const cleanId = sanitizeEntityIdField(item.entity_id, `${path}.entity_id`, errors, repairs, referencedEntities);
        if (cleanId !== undefined) item.entity_id = cleanId;
    }
    if (item.zone !== undefined) {
        const cleanZone = sanitizeEntityIdField(item.zone, `${path}.zone`, errors, repairs, referencedEntities);
        if (cleanZone !== undefined) item.zone = cleanZone;
    }
    if (Array.isArray(item.conditions)) {
        item.conditions = item.conditions
            .map((sub: any, idx: number) => normalizeConditionItem(sub, `${path}.conditions[${idx}]`, errors, repairs, referencedEntities))
            .filter(Boolean);
    }

    return item;
}

function normalizeActionItem(
    raw: any,
    path: string,
    errors: string[],
    repairs: string[],
    referencedEntities: Set<string>
): Record<string, any> | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push(`${path} moet een geldig object zijn.`);
        return null;
    }

    // Detect if the LLM accidentally stuffed a 2nd full automation inside `action[]`!
    if ('trigger' in raw || 'triggers' in raw || ('mode' in raw && !('repeat' in raw))) {
        errors.push(
            `${path} bevat een tweede automatisering (sleutels zoals trigger/mode/description horen NIET in action[]). Gebruik één enkele automatisering en zet one_time: true als de automatisering zichzelf na uitvoering moet uitschakelen.`
        );
        return null;
    }

    const item: Record<string, any> = { ...raw };

    // Strip any forbidden top-level automation keys that HA rejects with extra_keys_not_allowed
    for (const badKey of FORBIDDEN_ACTION_KEYS) {
        if (badKey in item) {
            delete item[badKey];
            repairs.push(`${path}: ongeldige sleutel '${badKey}' verwijderd uit actie`);
        }
    }

    // Normalize nested control-flow actions recursively
    if (Array.isArray(item.then)) {
        item.then = item.then
            .map((sub: any, i: number) => normalizeActionItem(sub, `${path}.then[${i}]`, errors, repairs, referencedEntities))
            .filter(Boolean);
    }
    if (Array.isArray(item.else)) {
        item.else = item.else
            .map((sub: any, i: number) => normalizeActionItem(sub, `${path}.else[${i}]`, errors, repairs, referencedEntities))
            .filter(Boolean);
    }
    if (Array.isArray(item.sequence)) {
        item.sequence = item.sequence
            .map((sub: any, i: number) => normalizeActionItem(sub, `${path}.sequence[${i}]`, errors, repairs, referencedEntities))
            .filter(Boolean);
    }
    if (Array.isArray(item.parallel)) {
        item.parallel = item.parallel
            .map((sub: any, i: number) => normalizeActionItem(sub, `${path}.parallel[${i}]`, errors, repairs, referencedEntities))
            .filter(Boolean);
    }
    if (Array.isArray(item.choose)) {
        item.choose = item.choose.map((branch: any, bi: number) => {
            if (!branch || typeof branch !== 'object') return branch;
            const b = { ...branch };
            if (Array.isArray(b.conditions)) {
                b.conditions = b.conditions
                    .map((c: any, ci: number) => normalizeConditionItem(c, `${path}.choose[${bi}].conditions[${ci}]`, errors, repairs, referencedEntities))
                    .filter(Boolean);
            }
            if (Array.isArray(b.sequence)) {
                b.sequence = b.sequence
                    .map((s: any, si: number) => normalizeActionItem(s, `${path}.choose[${bi}].sequence[${si}]`, errors, repairs, referencedEntities))
                    .filter(Boolean);
            }
            return b;
        });
    }
    if (Array.isArray(item.default)) {
        item.default = item.default
            .map((sub: any, i: number) => normalizeActionItem(sub, `${path}.default[${i}]`, errors, repairs, referencedEntities))
            .filter(Boolean);
    }
    if (Array.isArray(item.if)) {
        item.if = item.if
            .map((c: any, ci: number) => normalizeConditionItem(c, `${path}.if[${ci}]`, errors, repairs, referencedEntities))
            .filter(Boolean);
    }

    // Handle service/action call normalization
    const rawSvc = typeof item.action === 'string'
        ? item.action.trim()
        : (typeof item.service === 'string' ? item.service.trim() : '');

    if (rawSvc) {
        // Canonicalize target / entity_id first so we can infer missing domain if needed
        if (item.target && typeof item.target === 'object') {
            item.target = { ...item.target };
            if (item.target.entity_id !== undefined) {
                const cleanId = sanitizeEntityIdField(item.target.entity_id, `${path}.target.entity_id`, errors, repairs, referencedEntities);
                if (cleanId !== undefined) item.target.entity_id = cleanId;
            }
        }
        if (item.entity_id !== undefined) {
            const cleanId = sanitizeEntityIdField(item.entity_id, `${path}.entity_id`, errors, repairs, referencedEntities);
            delete item.entity_id;
            if (cleanId !== undefined) {
                item.target = { ...(item.target || {}), entity_id: cleanId };
                repairs.push(`${path}: top-level 'entity_id' verplaatst naar target.entity_id`);
            }
        }
        if (item.data && typeof item.data === 'object' && item.data.entity_id !== undefined) {
            const cleanId = sanitizeEntityIdField(item.data.entity_id, `${path}.data.entity_id`, errors, repairs, referencedEntities);
            const nextData = { ...item.data };
            delete nextData.entity_id;
            if (Object.keys(nextData).length > 0) item.data = nextData;
            else delete item.data;
            if (cleanId !== undefined && !item.target?.entity_id) {
                item.target = { ...(item.target || {}), entity_id: cleanId };
                repairs.push(`${path}: data.entity_id verplaatst naar target.entity_id`);
            }
        }

        // Clean stray chars from service name and auto-prefix missing domain (e.g. `turn_on` -> `light.turn_on`)
        let cleanSvc = rawSvc
            .replace(/^[\s"'`[{]+/, '')
            .replace(/[\s"'`\]})]+$/, '')
            .toLowerCase();

        if (!cleanSvc.includes('.')) {
            const inferredDomain = inferDomainFromEntityField(item.target?.entity_id);
            if (inferredDomain) {
                const repairedSvc = `${inferredDomain}.${cleanSvc}`;
                repairs.push(`${path}.action: "${cleanSvc}" aangevuld naar "${repairedSvc}"`);
                cleanSvc = repairedSvc;
            }
        }

        if (!SERVICE_NAME_RE.test(cleanSvc)) {
            errors.push(
                `${path}.action ("${rawSvc}") moet het formaat <domein>.<service> hebben (bijv. "light.turn_on", "switch.turn_off", "automation.turn_off").`
            );
            return null;
        }

        item.action = cleanSvc;
        delete item.service;
        return item;
    }

    // Verify it's one of the valid non-service HA action primitives (delay, if, choose, etc.)
    const hasPrimitive = Object.keys(item).some((k) => VALID_ACTION_PRIMITIVES.has(k));
    if (!hasPrimitive) {
        errors.push(`${path} heeft geen geldige HA actie (mist 'action' zoals "light.turn_on", 'delay', 'if' of 'choose').`);
        return null;
    }

    return item;
}

/**
 * Normalizes, repairs, and strictly validates a Home Assistant automation config
 * before sending it to `/api/config/automation/config/<id>`.
 */
export function normalizeAndValidateHAAutomation(
    rawInput: Record<string, any>,
    knownDevices?: Array<{ entity_id: string; attributes?: { friendly_name?: string } }>
): AutomationValidationResult {
    const errors: string[] = [];
    const repairs: string[] = [];
    const referencedEntities = new Set<string>();

    if (!rawInput || typeof rawInput !== 'object') {
        return { valid: false, errors: ['Automatisering-configuratie ontbreekt of is geen object.'], repairs };
    }

    // If someone passed an array of automations, reject clearly so the LLM generates a single clean automation
    if (Array.isArray(rawInput)) {
        return {
            valid: false,
            errors: ['Geef precies één automatisering-object door (geen array van meerdere automatiseringen). Gebruik one_time: true voor eenmalige automatiseringen.'],
            repairs
        };
    }

    const rawTriggers = rawInput.trigger ?? rawInput.triggers;
    const rawConditions = rawInput.condition ?? rawInput.conditions ?? [];
    const rawActions = rawInput.action ?? rawInput.actions;

    const triggerArr = Array.isArray(rawTriggers) ? rawTriggers : (rawTriggers ? [rawTriggers] : []);
    const conditionArr = Array.isArray(rawConditions) ? rawConditions : (rawConditions ? [rawConditions] : []);
    const actionArr = Array.isArray(rawActions) ? rawActions : (rawActions ? [rawActions] : []);

    if (triggerArr.length === 0) {
        errors.push('Minstens één geldige trigger is verplicht.');
    }
    if (actionArr.length === 0) {
        errors.push('Minstens één geldige actie is verplicht.');
    }

    const normalizedTriggers = triggerArr
        .map((t, i) => normalizeTriggerItem(t, i, errors, repairs, referencedEntities))
        .filter((x): x is Record<string, any> => x !== null);

    const normalizedConditions = conditionArr
        .map((c, i) => normalizeConditionItem(c, `condition[${i}]`, errors, repairs, referencedEntities))
        .filter((x): x is Record<string, any> => x !== null);

    const normalizedActions = actionArr
        .map((a, i) => normalizeActionItem(a, `action[${i}]`, errors, repairs, referencedEntities))
        .filter((x): x is Record<string, any> => x !== null);

    // Optional SOTA one-time / expiry helper ("enkel voor vanavond" / "eenmalig")
    if (rawInput.expires_at && typeof rawInput.expires_at === 'string') {
        const expMs = Date.parse(rawInput.expires_at);
        if (Number.isFinite(expMs)) {
            const expEpoch = Math.floor(expMs / 1000);
            const alreadyHasExpiry = normalizedConditions.some(
                (c) => c.condition === 'template' && String(c.value_template || '').includes(String(expEpoch))
            );
            if (!alreadyHasExpiry) {
                normalizedConditions.push({
                    condition: 'template',
                    value_template: `{{ now().timestamp() <= ${expEpoch} }}`
                });
                repairs.push(`Vervaldatum-voorwaarde toegevoegd (tot ${rawInput.expires_at})`);
            }
        }
    }

    if (rawInput.one_time === true) {
        const alreadySelfDisables = normalizedActions.some(
            (a) =>
                a.action === 'automation.turn_off' &&
                String(a.target?.entity_id || '').includes('this.entity_id')
        );
        if (!alreadySelfDisables) {
            normalizedActions.push({
                action: 'automation.turn_off',
                target: {
                    entity_id: '{{ this.entity_id }}'
                },
                data: {
                    stop_actions: false
                }
            });
            repairs.push('Zelf-uitschakelende actie (automation.turn_off op {{ this.entity_id }}) toegevoegd voor eenmalige uitvoering');
        }
    }

    // Cross-check referenced entity_ids against live Home Assistant inventory (when available)
    if (Array.isArray(knownDevices) && knownDevices.length > 0 && referencedEntities.size > 0) {
        const knownSet = new Set(knownDevices.map((d) => String(d.entity_id || '').toLowerCase()));
        for (const eid of referencedEntities) {
            // Skip zones/sun/automation self-references that might not be in a filtered device list
            if (eid.startsWith('zone.') || eid === 'sun.sun' || eid.startsWith('automation.butler_auto_')) continue;
            if (!knownSet.has(eid)) {
                const domain = eid.split('.')[0];
                const stem = eid.split('.')[1] || '';
                const suggestions = knownDevices
                    .filter((d) => {
                        const id = String(d.entity_id || '').toLowerCase();
                        return id.startsWith(`${domain}.`) && (id.includes(stem.slice(0, 4)) || stem.includes(id.split('.')[1]?.slice(0, 4) || '___'));
                    })
                    .slice(0, 4)
                    .map((d) => d.entity_id);
                errors.push(
                    `Entiteit "${eid}" bestaat niet in Home Assistant.${suggestions.length > 0 ? ` Bedoelde je: ${suggestions.join(', ')}?` : ' Zoek eerst de exacte entity_id op met search_home_entities.'}`
                );
            }
        }
    }

    const rawId = typeof rawInput.id === 'string' && rawInput.id.trim()
        ? rawInput.id.trim().replace(/[^a-zA-Z0-9_-]/g, '_')
        : `butler_auto_${Date.now()}`;
    const alias = typeof rawInput.alias === 'string' && rawInput.alias.trim()
        ? rawInput.alias.trim()
        : 'Butler Automatisering';
    const description = typeof rawInput.description === 'string' ? rawInput.description.trim() : '';
    const modeRaw = typeof rawInput.mode === 'string' ? rawInput.mode.trim().toLowerCase() : 'single';
    const mode = (VALID_MODES.has(modeRaw) ? modeRaw : 'single') as NormalizedHAAutomation['mode'];

    if (errors.length > 0 || normalizedTriggers.length === 0 || normalizedActions.length === 0) {
        return { valid: false, errors, repairs };
    }

    return {
        valid: true,
        config: {
            id: rawId,
            alias,
            description,
            trigger: normalizedTriggers,
            condition: normalizedConditions,
            action: normalizedActions,
            mode
        },
        errors: [],
        repairs
    };
}
