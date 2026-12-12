/**
 * Centralized Model Registry & Resilience Layer (Frontend)
 *
 * Single source of truth for active LLM models across Google Gemini API and OpenRouter.
 * Prevents model-retirement breakages via automatic ordered failover chains and
 * handles Gemini 3.6+/3.8/4.x API rules (reasoning_effort instead of deprecated temperature).
 */

export type AIProvider = 'gemini' | 'openrouter';
export type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high';
export type ModelTier = 'fast_interactive' | 'high_accuracy' | 'lite_fast' | 'deep_reasoning';
export type QueryComplexityTier = 'fast' | 'smart' | 'deep';

export interface QueryComplexityClassification {
    tier: QueryComplexityTier;
    suggestedEffort: 'low' | 'medium' | 'high';
    reason: string;
}

export const GOOGLE_GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
export const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_OPENROUTER_MODEL = 'google/gemini-3.5-flash-lite';

export interface ModelPreset {
    id: string;
    label: string;
    tier: ModelTier;
    description: string;
}

export const GEMINI_MODEL_PRESETS: ModelPreset[] = [
    {
        id: 'gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash-Lite (Aanbevolen — Adaptief & Ultrasnel)',
        tier: 'lite_fast',
        description: 'Sub-seconde spraak & basisacties; schakelt in Auto-modus zelf op naar Flash / Gemini 4 Hydrogen bij complexe vragen.'
    },
    {
        id: 'gemini-3.5-flash',
        label: 'Gemini 3.5 Flash (Snel & Extra Slim)',
        tier: 'fast_interactive',
        description: 'Sterke balans tussen ~1,2s reactietijd, slimme tool-calling en goede schrijfkwaliteit.'
    },
    {
        id: 'gemini-3.6-flash',
        label: 'Gemini 3.6 Flash (Hoogwaardige Allrounder)',
        tier: 'fast_interactive',
        description: 'Slimme allround Flash-versie voor rijke samenvattingen, grafieken en meerdere tools.'
    },
    {
        id: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen (Hoogste Precisie & Logica)',
        tier: 'high_accuracy',
        description: 'Frontier nauwkeurigheid (~2s op medium), ideaal voor complexe automatiseringen en analyses.'
    },
    {
        id: 'gemini-3.8-flash',
        label: 'Gemini 3.8 Flash (Alternatief)',
        tier: 'fast_interactive',
        description: 'Nieuwere Flash-variant met automatische failover wanneer Google-servers druk zijn.'
    },
    {
        id: 'gemini-flash-latest',
        label: 'Gemini Flash Latest (Auto-Update Alias)',
        tier: 'fast_interactive',
        description: 'Verwijst automatisch naar Google\'s nieuwste stabiele Flash-model.'
    }
];

export const OPENROUTER_MODEL_PRESETS: ModelPreset[] = [
    {
        id: 'google/gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash-Lite (Aanbevolen — Adaptief & Ultrasnel)',
        tier: 'lite_fast',
        description: 'Minimale latency en kosten; escaleert in Auto-modus naar Flash / Gemini 4 Hydrogen bij complexe taken.'
    },
    {
        id: 'google/gemini-3.5-flash',
        label: 'Gemini 3.5 Flash (Snel & Extra Slim)',
        tier: 'fast_interactive',
        description: 'Snel, betrouwbaar agent-model via OpenRouter met sterke tool-calling.'
    },
    {
        id: 'google/gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen (Hoogste Precisie & Logica)',
        tier: 'high_accuracy',
        description: 'Hoogste tool-call betrouwbaarheid en sterkste dagelijkse logica.'
    },
    {
        id: 'google/gemini-3.8-flash',
        label: 'Gemini 3.8 Flash (Alternatief)',
        tier: 'fast_interactive',
        description: 'Snel agent-model via OpenRouter met Auto Exacto tool routing.'
    },
    {
        id: 'anthropic/claude-sonnet-4.6',
        label: 'Claude Sonnet 4.6 (Alternatief via OpenRouter)',
        tier: 'high_accuracy',
        description: 'Sterke taalbeheersing en betrouwbare tool-calling als niet-Google alternatief.'
    }
];

/**
 * Identifies heavy frontier/reasoning models that legitimately need generous thinking time.
 */
export function isHeavyReasoningModel(model: string): boolean {
    const lower = (model || '').toLowerCase();
    return (
        lower.includes('hydrogen') ||
        lower.includes('argon') ||
        lower.includes('carbon') ||
        lower.includes('neon') ||
        lower.includes('-pro') ||
        lower.includes('claude') ||
        lower.includes('opus') ||
        lower.includes('sonnet') ||
        /\b(o1|o3|o4|r1|reasoning|thinking)\b/.test(lower)
    );
}

/**
 * Identifies ultra-fast Flash-Lite models.
 */
export function isFlashLiteModel(model: string): boolean {
    return (model || '').toLowerCase().includes('flash-lite');
}

/**
 * SOTA Zero-Latency Local Complexity Classifier (<1ms, 0 extra tokens).
 * Classifies each request into:
 * - 'fast'  -> everyday single-step smart-home / phone / lookup commands (Flash-Lite, <1s)
 * - 'smart' -> vision/attachments, emails/docs/sheets, graphs, recipes, multi-domain workflows (Full Flash, ~1.3s)
 * - 'deep'  -> complex HA YAML automations, energy/math optimization, coding, deep multi-factor analysis (Gemini 4 Hydrogen, ~2-8s)
 */
export function classifyQueryComplexity(params: {
    userMessage: string;
    recentHistory?: Array<{ role: string; content: string }>;
    hasAttachments?: boolean;
    settingsAssistantMode?: boolean;
}): QueryComplexityClassification {
    const rawMsg = (params.userMessage || '').trim();
    const lower = rawMsg.toLowerCase();
    const hasAttachments = Boolean(params.hasAttachments);

    // 1. DEEP tier — explicit heavy reasoning, automation authoring, optimization, math/coding, deep analysis
    const deepPatterns: Array<{ re: RegExp; reason: string; high?: boolean }> = [
        {
            re: /\b(maak|bouw|schrijf|ontwerp|genereer|verbeter)\b.{0,45}\b(automatisering|automation|yaml|script|blueprint)\b/i,
            reason: 'Home Assistant automatisering/YAML',
            high: true
        },
        {
            re: /\b(optimaliseer|optimalisatie|laadschema|energiecontract|terugverdientijd|simulatie|algoritme|strategie|kosten-?baten)\b/i,
            reason: 'complexe optimalisatie of berekening',
            high: true
        },
        {
            re: /\b(diepgaand|grondig|uitgebreide\s+analyse|stap\s+voor\s+stap\s+analyseren|analyseer\s+alle|voor-?\s*en\s+nadelen)\b/i,
            reason: 'diepgaande analyse gevraagd',
            high: true
        },
        {
            re: /\b(programme?er|codeer|debug|refactor|typescript|python|javascript|sql|regex|jinja2?|template\s+sensor)\b/i,
            reason: 'code of technische logica',
            high: false
        },
        {
            re: /\b(bereken|vergelijk)\b.{0,60}\b(en|met|tegenover|verschil|bespaar|besparing|kwh|euro|procent|%)\b/i,
            reason: 'berekening of vergelijking',
            high: false
        }
    ];

    for (const p of deepPatterns) {
        if (p.re.test(lower)) {
            return {
                tier: 'deep',
                suggestedEffort: p.high ? 'high' : 'medium',
                reason: p.reason
            };
        }
    }

    // Long multi-clause analytical request
    if (rawMsg.length >= 210 && /\b(waarom|hoezo|advies|analyseer|vergelijk|plan|schema|verband|correlatie|conclusie)\b/i.test(lower)) {
        return {
            tier: 'deep',
            suggestedEffort: 'medium',
            reason: 'lange analytische meerstaps-vraag'
        };
    }

    // 2. SMART tier — multimodal vision/PDF, drafting emails/docs/sheets, graphs, recipes, settings coaching, or 2+ combined domains
    if (hasAttachments) {
        return {
            tier: 'smart',
            suggestedEffort: 'medium',
            reason: 'foto/document-analyse (multimodaal)'
        };
    }

    if (params.settingsAssistantMode) {
        return {
            tier: 'smart',
            suggestedEffort: 'low',
            reason: 'Butler instellingen-coach'
        };
    }

    const smartPatterns: Array<{ re: RegExp; reason: string; effort?: 'low' | 'medium' }> = [
        {
            re: /\b(schrijf|stel\s+op|opstellen|beantwoord|verstuur|formuleer)\b.{0,40}\b(mail|e-?mail|bericht|whatsapp|brief|document|doc|tekst|samenvatting)\b/i,
            reason: 'tekst of e-mail opstellen',
            effort: 'medium'
        },
        {
            re: /\b(grafiek|chart|plot|curve|spreadsheet|google\s+sheets?|google\s+docs?|formule|statistiek|anomalie|gewoonte)\b/i,
            reason: 'grafiek, document of data-analyse',
            effort: 'low'
        },
        {
            re: /\b(recept|kook|koken|weekmenu|maaltijdplan|boodschappenlijst\s+voor)\b/i,
            reason: 'recept of maaltijdplanning',
            effort: 'low'
        },
        {
            re: /\b(vat\s+samen|samenvatten|samenvatting|overzicht\s+van\s+(mijn|alle)|briefing|ochtendbriefing|avondbriefing)\b/i,
            reason: 'samenvatting of briefing',
            effort: 'low'
        }
    ];

    for (const p of smartPatterns) {
        if (p.re.test(lower)) {
            return {
                tier: 'smart',
                suggestedEffort: p.effort || 'low',
                reason: p.reason
            };
        }
    }

    // Multi-domain detection (combining 2+ distinct areas in one prompt -> upgrade to full Flash!)
    const domainHits = [
        /\b(licht|lamp|thermostaat|verwarm|rolluik|wasmachine|droogkast|camera|sensor|home\s+assistant)\b/i,
        /\b(stroom|stroomprijs|energie|epex|zonnepanelen|batterij|laadpaal|gas)\b/i,
        /\b(agenda|afspraak|kalender|meeting|planning|morgen|deze\s+week)\b/i,
        /\b(mail|gmail|e-?mail|inbox|melding|notificatie|whatsapp)\b/i,
        /\b(weer|regen|temperatuur|wind|zon|voorspelling)\b/i,
        /\b(route|navigatie|rijtijd|file|verkeer|vertrekken)\b/i,
        /\b(boodschappen|todo|lijstje|doc|sheet|factuur)\b/i
    ].reduce((acc, re) => acc + (re.test(lower) ? 1 : 0), 0);

    if (domainHits >= 2) {
        return {
            tier: 'smart',
            suggestedEffort: 'low',
            reason: `combinatie van ${domainHits} domeinen`
        };
    }

    if (rawMsg.length >= 110 && /\b(en\s+daarna|rekening\s+houdend|op\s+basis\s+van|vergelijk|uitleg|waarom|advies)\b/i.test(lower)) {
        return {
            tier: 'smart',
            suggestedEffort: 'low',
            reason: 'genuanceerde meervoudige instructie'
        };
    }

    // 3. FAST tier — default snappy everyday assistant experience (<1s)
    return {
        tier: 'fast',
        suggestedEffort: 'low',
        reason: 'snelle dagelijkse interactie'
    };
}

/**
 * Automatic failover chains so Butler never breaks when a model retires or is rate-limited.
 * Ordered using live latency & availability benchmarks.
 */
export function getFailoverModels(primaryModel: string, provider: AIProvider): string[] {
    const baseChain = provider === 'gemini'
        ? ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3-flash-preview', 'gemini-4-hydrogen']
        : ['google/gemini-3.5-flash-lite', 'google/gemini-3.5-flash', 'google/gemini-4-hydrogen', 'google/gemini-3.8-flash'];

    const ordered = [primaryModel, ...baseChain.filter(m => m !== primaryModel)];
    return Array.from(new Set(ordered));
}

/**
 * SOTA Adaptive 2/3-Tier Model Chain selector.
 * - If user explicitly chose a non-auto effort OR pinned a heavy frontier model (Hydrogen/Claude/Pro),
 *   respect their explicit primary model first.
 * - In 'auto' mode on a fast default model, automatically routes:
 *   - 'fast'  -> sub-second Flash-Lite
 *   - 'smart' -> full-intelligence Flash (~1.2-1.5s)
 *   - 'deep'  -> Gemini 4 Hydrogen frontier precision (~2-8s) with Flash failover
 */
export function getAdaptiveModelChain(
    primaryModel: string,
    provider: AIProvider,
    tier: QueryComplexityTier,
    reasoningEffort: ReasoningEffort
): string[] {
    // Respect explicit heavy model or explicit manual effort override
    if (reasoningEffort !== 'auto' || isHeavyReasoningModel(primaryModel)) {
        return getFailoverModels(primaryModel, provider);
    }

    if (provider === 'gemini') {
        if (tier === 'deep') {
            return Array.from(new Set([
                'gemini-4-hydrogen',
                'gemini-3.6-flash',
                'gemini-3.5-flash',
                'gemini-3-flash-preview',
                primaryModel,
                'gemini-3.5-flash-lite'
            ]));
        }
        if (tier === 'smart') {
            return Array.from(new Set([
                'gemini-3.5-flash',
                'gemini-3.6-flash',
                'gemini-3-flash-preview',
                'gemini-4-hydrogen',
                primaryModel,
                'gemini-3.5-flash-lite'
            ]));
        }
        return getFailoverModels(primaryModel, provider);
    }

    // OpenRouter adaptive chains
    if (tier === 'deep') {
        return Array.from(new Set([
            'google/gemini-4-hydrogen',
            'google/gemini-3.5-flash',
            'google/gemini-3.8-flash',
            primaryModel,
            'google/gemini-3.5-flash-lite'
        ]));
    }
    if (tier === 'smart') {
        return Array.from(new Set([
            'google/gemini-3.5-flash',
            'google/gemini-4-hydrogen',
            'google/gemini-3.8-flash',
            primaryModel,
            'google/gemini-3.5-flash-lite'
        ]));
    }
    return getFailoverModels(primaryModel, provider);
}

/**
 * Adaptive socket read timeout so fast turns fail over quickly (~8s),
 * while complex/multimodal/deep reasoning turns NEVER get prematurely killed!
 */
export function getAdaptiveTimeoutMs(params: {
    model: string;
    effort: 'low' | 'medium' | 'high';
    tier: QueryComplexityTier;
    hasAttachments: boolean;
    hasPdf?: boolean;
    isLastCandidate: boolean;
}): number {
    const heavy = isHeavyReasoningModel(params.model);
    const lite = isFlashLiteModel(params.model);

    // Deep reasoning, explicit high effort, or native multi-page PDF document analysis -> generous thinking window (45s / 60s)
    if (params.effort === 'high' || params.tier === 'deep' || heavy || params.hasPdf) {
        return params.isLastCandidate ? 60000 : 45000;
    }

    // Smart interactive, medium effort, multimodal vision, or full Flash -> balanced 18s / 30s
    if (params.effort === 'medium' || params.tier === 'smart' || params.hasAttachments || !lite) {
        return params.isLastCandidate ? 30000 : 18000;
    }

    // Fast interactive Flash-Lite turn -> snappy 8s failover / 20s final backup
    return params.isLastCandidate ? 20000 : 8000;
}

/**
 * Escalation model chains for Self-Escalating Adaptive Reasoning (`consult_deep_reasoner`).
 * Prioritizes verified live frontier models (`gemini-4-hydrogen` first; `gemini-4-argon` only as late fallback).
 */
export function getEscalationModels(depth: 'medium' | 'high', provider: AIProvider): string[] {
    if (depth === 'high') {
        return provider === 'gemini'
            ? ['gemini-4-hydrogen', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-4-argon']
            : ['google/gemini-4-hydrogen', 'google/gemini-3.5-flash', 'google/gemini-4-argon', 'google/gemini-3.8-flash'];
    }
    return provider === 'gemini'
        ? ['gemini-4-hydrogen', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview']
        : ['google/gemini-4-hydrogen', 'google/gemini-3.5-flash', 'google/gemini-3.8-flash'];
}

/**
 * Sanitize user-entered or stored model IDs while preserving valid OpenRouter routing tags
 * (e.g. `:free`, `:nitro`, `:exacto`, `:floor`, `:thinking`).
 */
export function sanitizeModelId(raw: string | undefined | null, provider: AIProvider): string {
    if (!raw) return provider === 'gemini' ? DEFAULT_GEMINI_MODEL : DEFAULT_OPENROUTER_MODEL;
    let clean = raw.trim();

    // 1. Strip surrounding quotes or backticks
    clean = clean.replace(/^[ "'`]+|[ "'`]+$/g, '').trim();

    // 2. If user pasted a full URL or path containing '/models/'
    if (clean.includes('/models/')) {
        clean = clean.split('/models/')[1];
    }

    // 3. Strip query parameters
    if (clean.includes('?')) {
        clean = clean.split('?')[0];
    }

    // 4. Strip Google REST action suffixes like :generateContent / :streamGenerateContent
    //    WITHOUT stripping valid OpenRouter tags like :free, :nitro, :floor, :exacto
    clean = clean.replace(/:(generateContent|streamGenerateContent|batchGenerateContent|countTokens)$/i, '');

    // 5. Strip Vertex AI / Model Garden prefixes
    clean = clean.replace(/^.*publishers\/google\/models\//i, '');
    clean = clean.replace(/^publishers\/[^\/]+\/models\//i, '');
    clean = clean.replace(/^models\//i, '');

    // 6. Strip trailing display notes like " (latest)"
    clean = clean.split(' ')[0].split('(')[0].trim();

    // 7. Auto-migrate known retired/broken legacy slugs seamlessly
    const bareLower = clean.replace(/^google\//i, '').toLowerCase();
    const retiredMigrations: Record<string, string> = {
        'gemini-2.0-flash': 'gemini-3.5-flash',
        'gemini-2.0-flash-exp': 'gemini-3.5-flash',
        'gemini-2.0-flash-lite': 'gemini-3.5-flash-lite',
        'gemini-2.5-flash': 'gemini-3.5-flash',
        'gemini-2.5-pro': 'gemini-4-hydrogen',
        'gemini-3.0-flash': 'gemini-3.5-flash',
        'gemini-3-flash': 'gemini-3-flash-preview',
        'gemini-3-flash-lite': 'gemini-3.5-flash-lite',
        'gemini-3.1-pro': 'gemini-4-hydrogen',
        'gemini-3.1-pro-preview': 'gemini-4-hydrogen'
    };

    if (retiredMigrations[bareLower]) {
        const migrated = retiredMigrations[bareLower];
        clean = provider === 'openrouter' ? `google/${migrated}` : migrated;
    }

    if (provider === 'gemini') {
        clean = clean.replace(/^google\//i, '');
        // Direct Google API does not accept OpenRouter routing suffixes
        clean = clean.replace(/:(free|nitro|floor|exacto|batch)$/i, '');
    } else {
        if (!clean.includes('/')) {
            clean = `google/${clean}`;
        }
    }

    return clean || (provider === 'gemini' ? DEFAULT_GEMINI_MODEL : DEFAULT_OPENROUTER_MODEL);
}

/**
 * Gemini 3.6+, 3.8, 3.5-flash-lite, and Gemini 4 deprecate sampling params (`temperature`, `top_p`, `top_k`)
 * and use `reasoning_effort` instead.
 */
export function supportsTemperatureParam(model: string): boolean {
    const lower = model.toLowerCase();
    if (lower.includes('gemini-3.5') || lower.includes('gemini-3.6') || lower.includes('gemini-3.7') || lower.includes('gemini-3.8') || lower.includes('gemini-4') || lower.includes('gemini-flash-latest')) {
        return false;
    }
    return true;
}

export function supportsReasoningEffort(model: string): boolean {
    const lower = model.toLowerCase();
    return lower.includes('gemini-3') || lower.includes('gemini-4') || lower.includes('gemini-flash-latest');
}

export interface AIResolvedConfig {
    apiKey: string;
    provider: AIProvider;
    model: string;
    endpoint: string;
    fallbackModels: string[];
    reasoningEffort: ReasoningEffort;
}

/**
 * Resolves the active AI provider, API key, and model cleanly.
 * Respects the user's explicit provider choice (`butler.ai_provider`) instead of letting
 * a stale Gemini key hijack OpenRouter selection.
 */
export function resolveAIConfig(
    providedKey?: string,
    providedModel?: string,
    providedProvider?: AIProvider
): AIResolvedConfig {
    const storedProvider = localStorage.getItem('butler.ai_provider') as AIProvider | null;
    const geminiKey = (
        localStorage.getItem('butler.gemini_api_key') ||
        (import.meta as any).env?.VITE_GEMINI_API_KEY || ''
    ).trim();
    const openRouterKey = (
        localStorage.getItem('butler.openrouter_api_key') ||
        (import.meta as any).env?.VITE_OPENROUTER_API_KEY || ''
    ).trim();
    const genericKey = (localStorage.getItem('butler.api_key') || '').trim();

    let provider: AIProvider = providedProvider || storedProvider || 'gemini';
    let apiKey = (providedKey || '').trim();

    if (apiKey) {
        // Explicit key passed directly (e.g., from Settings Test button)
        if (!providedProvider) {
            if (apiKey.startsWith('sk-or-')) provider = 'openrouter';
            else if (apiKey.startsWith('AIzaSy')) provider = 'gemini';
        }
    } else {
        // Pick the key that matches the explicitly chosen provider FIRST
        if (provider === 'openrouter') {
            apiKey = openRouterKey || (genericKey.startsWith('sk-or-') ? genericKey : '') || geminiKey;
            if (!openRouterKey && !genericKey.startsWith('sk-or-') && geminiKey) {
                provider = 'gemini';
            }
        } else {
            apiKey = geminiKey || (genericKey.startsWith('AIzaSy') ? genericKey : '') || openRouterKey || genericKey;
            if (!geminiKey && !genericKey.startsWith('AIzaSy') && openRouterKey) {
                provider = 'openrouter';
            }
        }
    }

    // One-time auto-migration off overloaded legacy default `gemini-3.8-flash` onto sub-second `gemini-3.5-flash-lite`
    if (provider === 'gemini' && !providedModel && localStorage.getItem('butler.migrated_fast_default_v3122') !== 'true') {
        const cur = localStorage.getItem('butler.gemini_model');
        if (!cur || cur === 'gemini-3.8-flash') {
            localStorage.setItem('butler.gemini_model', DEFAULT_GEMINI_MODEL);
            localStorage.setItem('butler.llm_model', DEFAULT_GEMINI_MODEL);
        }
        localStorage.setItem('butler.migrated_fast_default_v3122', 'true');
    }

    const storedModel = provider === 'openrouter'
        ? (localStorage.getItem('butler.openrouter_model') || localStorage.getItem('butler.llm_model'))
        : (localStorage.getItem('butler.gemini_model') || localStorage.getItem('butler.llm_model'));

    const defaultModel = provider === 'gemini' ? DEFAULT_GEMINI_MODEL : DEFAULT_OPENROUTER_MODEL;
    const model = sanitizeModelId(providedModel || storedModel || defaultModel, provider);
    const endpoint = provider === 'gemini' ? GOOGLE_GEMINI_API_URL : OPENROUTER_API_URL;
    const fallbackModels = getFailoverModels(model, provider);

    const storedEffort = localStorage.getItem('butler.reasoning_effort') as ReasoningEffort | null;
    const reasoningEffort: ReasoningEffort =
        storedEffort && ['auto', 'low', 'medium', 'high'].includes(storedEffort)
            ? storedEffort
            : 'auto';

    return { apiKey, provider, model, endpoint, fallbackModels, reasoningEffort };
}
