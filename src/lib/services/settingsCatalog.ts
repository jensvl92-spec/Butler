/**
 * SOTA Butler Settings Catalog & Situation Profiles (Single Source of Truth)
 *
 * Shared by:
 *  - Conversational Settings LLM Tools (on-demand schema + plain-language explanations)
 *  - Interactive Confirmation Cards & Undo Bridge (`settingsBridge.ts`)
 *  - Guided Onboarding Wizard (`ButlerOnboardingWizard.tsx`)
 *  - Habit-Based Proactive Setup Suggestions (`setupSuggestionEngine.ts`)
 *  - Settings Screen (`Settings.tsx`) contextual help triggers
 *
 * SECURITY INVARIANT:
 *  Secrets (API keys, Home Assistant Long-Lived Access Tokens, OAuth tokens) are
 *  NEVER part of readable/writable LLM setting values. They are strictly isolated
 *  as `SecureSetupTarget` actions that open dedicated native/in-app secure UI flows.
 */

import {
    DEFAULT_GEMINI_MODEL,
    DEFAULT_OPENROUTER_MODEL,
    GEMINI_MODEL_PRESETS,
    OPENROUTER_MODEL_PRESETS
} from './modelRegistry';
import { GEMINI_TTS_VOICES, DEEPGRAM_TTS_VOICES_NL } from '../../utils/speechUtils';
import { isAndroidNative } from '../../utils/platform';

export type SettingCategory =
    | 'ai_brain'
    | 'budget'
    | 'voice_tts'
    | 'speech_stt'
    | 'proactive'
    | 'interface';

export type SettingStorageTarget =
    | 'local'
    | 'supabase_preferences'
    | 'supabase_settings'
    | 'supabase_wallet';

export type SettingRiskLevel = 'low' | 'confirm_required';

export type SettingValueType = 'boolean' | 'enum' | 'time' | 'number' | 'string';

export type SecureSetupTarget =
    | 'google_oauth'
    | 'spotify_oauth'
    | 'home_assistant_setup'
    | 'byok_api_keys'
    | 'presence_setup';

export type SituationProfileId = 'eco' | 'balanced' | 'proactive' | 'vacation' | 'quiet';

export interface SettingOption {
    value: string;
    label: string;
    hint?: string;
}

export interface SettingDefinition {
    id: string;
    label: string;
    category: SettingCategory;
    type: SettingValueType;
    storage: SettingStorageTarget;
    riskLevel: SettingRiskLevel;
    defaultValue: boolean | string | number;
    options?: SettingOption[];
    min?: number;
    max?: number;
    unit?: string;
    plainExplanation: string;
    costImpact: string;
    requires?: Array<'ha' | 'google' | 'spotify' | 'gemini_key'>;
    keywords: string[];
}

export interface SituationProfile {
    id: SituationProfileId;
    icon: string;
    name: string;
    shortDescription: string;
    plainExplanation: string;
    estimatedCostNote: string;
    changes: Array<{ setting_id: string; value: boolean | string | number }>;
}

export interface SecureSetupDefinition {
    target: SecureSetupTarget;
    icon: string;
    title: string;
    buttonLabel: string;
    plainExplanation: string;
    securityNote: string;
}

export const CATEGORY_LABELS: Record<SettingCategory, { icon: string; label: string; description: string }> = {
    ai_brain: {
        icon: '🧠',
        label: 'AI Brein & Model',
        description: 'Kies welk AI-model Butler gebruikt en hoe diep hij nadenkt.'
    },
    budget: {
        icon: '💰',
        label: 'Budget & Guardrails',
        description: 'Dag- en maandlimieten zodat je AI-verbruik nooit onverwacht oploopt.'
    },
    voice_tts: {
        icon: '🗣️',
        label: 'Stem & Spraak (TTS)',
        description: 'Of en met welke natuurlijke stem Butler antwoorden voorleest.'
    },
    speech_stt: {
        icon: '🎙️',
        label: 'Spraakherkenning (STT)',
        description: 'Hoe Butler naar je luistert, inclusief TV- en achtergrondruisfilter.'
    },
    proactive: {
        icon: '☀️',
        label: 'Proactieve Butler & Ochtendbriefing',
        description: 'Automatische ochtendbriefing, energieprijzen en slimme gewoonte-tips.'
    },
    interface: {
        icon: '🎨',
        label: 'App, Thema & Zwevende Knop',
        description: 'Uiterlijk, taal, zwevende microfoonknop en spraakmeldingen.'
    }
};

export const SECURE_SETUP_TARGETS: Record<SecureSetupTarget, SecureSetupDefinition> = {
    google_oauth: {
        target: 'google_oauth',
        icon: '📅',
        title: 'Google Workspace koppelen',
        buttonLabel: '🔗 Koppel Google Workspace',
        plainExplanation: 'Geeft Butler toegang tot je Google Agenda, Gmail, Taken, Docs, Sheets en YouTube. Na eenmalig koppelen blijft je account permanent verbonden met automatische vernieuwing.',
        securityNote: 'OAuth-inlog verloopt rechtstreeks via Google; tokens worden versleuteld op de server bewaard en nooit in de chat gedeeld.'
    },
    spotify_oauth: {
        target: 'spotify_oauth',
        icon: '🎵',
        title: 'Spotify koppelen',
        buttonLabel: '🎵 Koppel Spotify',
        plainExplanation: 'Laat Butler muziek afspelen, pauzeren, nummers overslaan en playlists starten op je actieve Spotify-apparaten.',
        securityNote: 'Inlog verloopt rechtstreeks via Spotify; inloggegevens gaan nooit via de AI.'
    },
    home_assistant_setup: {
        target: 'home_assistant_setup',
        icon: '🏠',
        title: 'Home Assistant koppelen',
        buttonLabel: '🏠 Koppel Home Assistant',
        plainExplanation: 'Verbindt Butler met jouw slimme huis voor verlichting, klimaat, camera\'s, sensoren, energiebeheer en automatiseringen.',
        securityNote: 'Je Home Assistant URL en Long-Lived Access Token worden veilig buiten de AI-chat ingevuld.'
    },
    byok_api_keys: {
        target: 'byok_api_keys',
        icon: '🔑',
        title: 'Eigen API-sleutel veilig invullen (BYOK)',
        buttonLabel: '🔑 Vul API-sleutel veilig in',
        plainExplanation: 'Vul je eigen Google Gemini of OpenRouter API-sleutel in zodat je direct tegen kostprijs betaalt zonder tussenmarge.',
        securityNote: 'API-sleutels worden uitsluitend lokaal opgeslagen via het beveiligde instellingenveld — nooit in de chatgeschiedenis.'
    },
    presence_setup: {
        target: 'presence_setup',
        icon: '📍',
        title: 'SOTA Aanwezigheidsdetectie inschakelen (Geofence + Thuis-Wi-Fi)',
        buttonLabel: '📍 Open Aanwezigheidsdetectie',
        plainExplanation: 'Combineert hardware-geofencing met directe Thuis-Wi-Fi herkenning zodat thuiskomst-automatiseringen binnen 1–2 seconden afgaan — zonder batterijverlies en onafhankelijk van de HA Companion App.',
        securityNote: 'Locatiecoördinaten worden uitsluitend direct met jouw eigen Home Assistant gesynchroniseerd (device_tracker.butler_phone).'
    }
};

const ALL_MODEL_OPTIONS: SettingOption[] = [
    ...GEMINI_MODEL_PRESETS.map(p => ({ value: p.id, label: p.label, hint: p.description })),
    ...OPENROUTER_MODEL_PRESETS.map(p => ({ value: p.id, label: p.label, hint: p.description }))
];

export const SETTINGS_CATALOG: SettingDefinition[] = [
    // === AI BRAIN ===
    {
        id: 'ai_provider',
        label: 'AI Provider',
        category: 'ai_brain',
        type: 'enum',
        storage: 'local',
        riskLevel: 'confirm_required',
        defaultValue: 'gemini',
        options: [
            { value: 'gemini', label: 'Google Gemini (Direct — aanbevolen)', hint: 'Laagste latency, directe verbinding met Google.' },
            { value: 'openrouter', label: 'OpenRouter (Multi-model)', hint: 'Toegang tot Gemini, Claude en andere modellen via één sleutel.' }
        ],
        plainExplanation: 'Bepaalt via welke AI-dienst Butler zijn antwoorden opvraagt. Google Gemini direct is het snelst en voordeligst; OpenRouter is handig als backup of voor Claude-modellen.',
        costImpact: 'Gemini direct is gemiddeld het goedkoopst; OpenRouter rekent kostprijs + kleine routing-opslag.',
        keywords: ['provider', 'gemini', 'openrouter', 'ai', 'brein', 'sleutel']
    },
    {
        id: 'ai_model',
        label: 'Standaard AI-model',
        category: 'ai_brain',
        type: 'enum',
        storage: 'local',
        riskLevel: 'confirm_required',
        defaultValue: DEFAULT_GEMINI_MODEL,
        options: ALL_MODEL_OPTIONS,
        plainExplanation: 'Het brein dat je dagelijkse vragen beantwoordt. Flash-Lite is ultrasnel en spotgoedkoop; Gemini 3.8 Flash biedt de beste balans; Gemini 4 Hydrogen/Argon zijn het slimst voor complexe analyses.',
        costImpact: 'Flash-Lite bespaart ~60–75% t.o.v. grotere modellen. Standaard (3.8 Flash) kost typisch €0,05–€0,25/dag bij normaal gebruik.',
        keywords: ['model', 'flash', 'lite', 'hydrogen', 'argon', 'claude', 'sneller', 'slimmer', 'goedkoper']
    },
    {
        id: 'reasoning_effort',
        label: 'Denkdiepte (Reasoning)',
        category: 'ai_brain',
        type: 'enum',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: 'auto',
        options: [
            { value: 'auto', label: 'Adaptief (Aanbevolen)', hint: 'Snel bij simpele vragen, schakelt automatisch op bij complexe taken.' },
            { value: 'low', label: 'Laag (Snel & zuinig)', hint: 'Minimale wachttijd en laagste tokenkosten.' },
            { value: 'medium', label: 'Gemiddeld', hint: 'Extra zorgvuldig bij dagelijkse taken.' },
            { value: 'high', label: 'Hoog (Diep redeneren)', hint: 'Maximale precisie, maar trager en duurder.' }
        ],
        plainExplanation: 'Bepaalt hoe uitgebreid Butler nadenkt vóór hij antwoordt. "Adaptief" is ideaal: razendsnel bij een lamp aandoen, maar schakelt automatisch op voor complexe automatiseringen.',
        costImpact: '"Auto" of "Laag" houdt kosten minimaal; "Hoog" verbruikt 2x–4x meer output-tokens.',
        keywords: ['reasoning', 'denkdiepte', 'nadenken', 'effort', 'adaptief', 'traag', 'snel']
    },

    // === BUDGET & GUARDRAILS ===
    {
        id: 'daily_budget_usd',
        label: 'Dagelijkse budgetlimiet',
        category: 'budget',
        type: 'number',
        storage: 'supabase_wallet',
        riskLevel: 'confirm_required',
        defaultValue: 5,
        min: 0,
        max: 100,
        unit: '€ / dag',
        plainExplanation: 'Maximale AI-uitgave per dag (0 = geen daglimiet). Zodra deze grens bereikt wordt, stopt Butler automatisch met betaalde server-calls om onverwachte rekeningen te voorkomen.',
        costImpact: 'Beschermt je portemonnee — bij €1–€2/dag kun je honderden gewone vragen stellen.',
        keywords: ['budget', 'limiet', 'daglimiet', 'guardrail', 'kosten', 'uitgaven', 'cap']
    },
    {
        id: 'monthly_budget_usd',
        label: 'Maandelijkse budgetlimiet',
        category: 'budget',
        type: 'number',
        storage: 'supabase_wallet',
        riskLevel: 'confirm_required',
        defaultValue: 25,
        min: 0,
        max: 500,
        unit: '€ / maand',
        plainExplanation: 'Hard plafond voor je totale AI-verbruik per kalendermaand (0 = geen limiet). Ideaal om precies binnen je eigen maandbudget te blijven.',
        costImpact: 'Modeste gebruikers zitten vaak rond €2–€8/maand; intensieve gebruikers rond €15–€50/maand.',
        keywords: ['maandlimiet', 'budget', 'limiet', 'guardrail', 'maand', 'plafond', 'tokens']
    },
    {
        id: 'byok_mode',
        label: 'Eigen API-sleutel modus (BYOK)',
        category: 'budget',
        type: 'boolean',
        storage: 'supabase_wallet',
        riskLevel: 'confirm_required',
        defaultValue: true,
        plainExplanation: 'Als BYOK aan staat gebruik je je eigen Gemini/OpenRouter API-sleutel rechtstreeks. Zet uit als je via je Butler-tegoed wilt afrekenen.',
        costImpact: 'Met BYOK betaal je direct bij Google/OpenRouter zonder opslag.',
        keywords: ['byok', 'eigen sleutel', 'api key', 'tegoed', 'wallet']
    },

    // === VOICE & TTS ===
    {
        id: 'tts_enabled',
        label: 'Antwoorden voorlezen (Spraak)',
        category: 'voice_tts',
        type: 'boolean',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: true,
        plainExplanation: 'Bepaalt of Butler zijn antwoorden hardop uitspreekt. Zet uit als je liever stil wilt lezen (bijv. op kantoor of \'s avonds laat).',
        costImpact: 'Uit = €0 spraakkosten. Aan met apparaat-stem = €0; met Gemini/Deepgram neural stem ≈ fractie van een cent per antwoord.',
        keywords: ['stem', 'spraak', 'tts', 'voorlezen', 'geluid', 'stil', 'praten', 'hoor', 'mute']
    },
    {
        id: 'tts_provider',
        label: 'Stem-engine (TTS)',
        category: 'voice_tts',
        type: 'enum',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: 'auto',
        options: [
            { value: 'auto', label: 'Automatisch (Gemini Neural → Deepgram → Apparaat)', hint: 'Beste kwaliteit met automatische fallback.' },
            { value: 'gemini', label: 'Google Gemini Neural', hint: 'Zeer natuurlijke Nederlands/Vlaamse studio-stemmen (vereist Gemini sleutel).' },
            { value: 'deepgram', label: 'Deepgram Aura-2', hint: 'Snelle Nederlandse en Engelse neural stemmen.' },
            { value: 'native', label: 'Apparaat-stem (Gratis offline)', hint: 'Gebruikt de ingebouwde Android-stem zonder API-kosten.' }
        ],
        plainExplanation: 'Kiest welke technologie Butler\'s stem maakt. "Automatisch" kiest de mooiste beschikbare neural stem; "Apparaat" is 100% gratis en werkt offline.',
        costImpact: '"Apparaat" = €0. Neural stemmen kosten ~€0,002–€0,01 per minuut spraak.',
        keywords: ['tts', 'stem', 'deepgram', 'gemini', 'native', 'apparaat', 'robot']
    },
    {
        id: 'tts_gemini_voice',
        label: 'Gemini Stem',
        category: 'voice_tts',
        type: 'enum',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: 'Orus',
        options: GEMINI_TTS_VOICES.map(v => ({ value: v.id, label: v.label })),
        plainExplanation: 'Kies het stemkarakter van Butler bij Gemini Neural spraak (bijv. Orus voor een kalme mannelijke butler-stem, of Aoede/Kore voor een warme vrouwelijke stem).',
        costImpact: 'Geen prijsverschil tussen stemmen.',
        requires: ['gemini_key'],
        keywords: ['stem', 'orus', 'kore', 'aoede', 'charon', 'puck', 'vrouwenstem', 'mannenstem']
    },
    {
        id: 'tts_deepgram_voice_nl',
        label: 'Deepgram Nederlandse Stem',
        category: 'voice_tts',
        type: 'enum',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: 'aura-2-sander-nl',
        options: DEEPGRAM_TTS_VOICES_NL.map(v => ({ value: v.id, label: v.label })),
        plainExplanation: 'Kies de Nederlandse Deepgram Aura-2 stem (Sander, Beatrix of Cornelia).',
        costImpact: 'Geen prijsverschil tussen stemmen.',
        keywords: ['deepgram', 'sander', 'beatrix', 'cornelia', 'nederlandse stem']
    },

    // === SPEECH STT ===
    {
        id: 'stt_provider',
        label: 'Spraakherkenning-engine (STT)',
        category: 'speech_stt',
        type: 'enum',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: 'deepgram',
        options: [
            { value: 'deepgram', label: 'Deepgram Nova-3 Streaming (Aanbevolen)', hint: 'Verstaat lange zinnen, dialecten & negeert TV-geluid.' },
            { value: 'native', label: 'Apparaat spraakherkenning (Gratis)', hint: 'Ingebouwde Android/browser spraakherkenning zonder extra kosten.' }
        ],
        plainExplanation: 'Bepaalt hoe Butler jouw spraak omzet naar tekst. Deepgram Nova-3 is veel nauwkeuriger bij langere opdrachten en achtergrondgeluid; Apparaat is gratis.',
        costImpact: 'Apparaat = €0. Deepgram Nova-3 ≈ €0,004 per minuut spraak.',
        keywords: ['microfoon', 'stt', 'spraakherkenning', 'deepgram', 'verstaan', 'luisteren']
    },
    {
        id: 'stt_background_filter',
        label: 'Achtergrondspraak & TV-filter',
        category: 'speech_stt',
        type: 'boolean',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: true,
        plainExplanation: 'Filtert televisie, radio en gesprekken verderop in de kamer weg zodat Butler alleen op jouw stem dichtbij de microfoon reageert.',
        costImpact: '€0 extra — draait lokaal op de audio-stream.',
        keywords: ['tv', 'ruis', 'ruisfilter', 'achtergrond', 'filter', 'microfoon']
    },

    // === PROACTIVE & BRIEFING ===
    {
        id: 'briefing_enabled',
        label: 'Automatische Ochtendbriefing',
        category: 'proactive',
        type: 'boolean',
        storage: 'supabase_preferences',
        riskLevel: 'confirm_required',
        defaultValue: false,
        plainExplanation: 'Butler zet elke ochtend op jouw gekozen tijdstip automatisch een compact overzicht klaar met het weer, je afspraken en eventueel de stroomprijzen.',
        costImpact: '~€0,01 tot €0,03 per dag (1 korte LLM-samenvatting per ochtend).',
        requires: ['ha'],
        keywords: ['ochtendbriefing', 'briefing', 'ochtend', 'samenvatting', 'dagelijks', 'vakantie']
    },
    {
        id: 'briefing_time',
        label: 'Tijdstip Ochtendbriefing',
        category: 'proactive',
        type: 'time',
        storage: 'supabase_preferences',
        riskLevel: 'low',
        defaultValue: '07:30',
        plainExplanation: 'Het exacte tijdstip (UU:MM, bijv. 07:30) waarop Butler je ochtendbriefing verstuurt.',
        costImpact: '€0 verschil.',
        requires: ['ha'],
        keywords: ['tijd', 'uur', 'ochtendbriefing', 'briefing', 'opstaan', 'wekker']
    },
    {
        id: 'briefing_include_weather',
        label: 'Weer in Ochtendbriefing',
        category: 'proactive',
        type: 'boolean',
        storage: 'supabase_preferences',
        riskLevel: 'low',
        defaultValue: true,
        plainExplanation: 'Neemt de weersverwachting en regen/temperatuur van vandaag mee in je ochtendbriefing.',
        costImpact: 'Verwaarloosbaar (zit al in de briefing-call).',
        requires: ['ha'],
        keywords: ['weer', 'regen', 'briefing', 'ochtendbriefing']
    },
    {
        id: 'briefing_include_energy',
        label: 'Dynamische stroomprijzen in Briefing',
        category: 'proactive',
        type: 'boolean',
        storage: 'supabase_preferences',
        riskLevel: 'low',
        defaultValue: true,
        plainExplanation: 'Toont de goedkoopste en duurste stroomuren van vandaag (en tips voor wasmachine/EV-lader) in je ochtendbriefing.',
        costImpact: 'Verwaarloosbaar — kan juist tientallen euro\'s per jaar besparen op energie!',
        requires: ['ha'],
        keywords: ['energie', 'stroom', 'stroomprijs', 'dynamisch', 'epex', 'scheduler', 'briefing']
    },
    {
        id: 'briefing_include_calendar',
        label: 'Agenda in Ochtendbriefing',
        category: 'proactive',
        type: 'boolean',
        storage: 'supabase_preferences',
        riskLevel: 'low',
        defaultValue: true,
        plainExplanation: 'Neemt je Google Agenda-afspraken van vandaag mee in je ochtendbriefing (vereist een gekoppeld Google-account).',
        costImpact: 'Verwaarloosbaar.',
        requires: ['ha', 'google'],
        keywords: ['agenda', 'calendar', 'afspraken', 'briefing', 'ochtendbriefing']
    },
    {
        id: 'briefing_speak_aloud',
        label: 'Ochtendbriefing hardop voorlezen',
        category: 'proactive',
        type: 'boolean',
        storage: 'supabase_preferences',
        riskLevel: 'low',
        defaultValue: false,
        plainExplanation: 'Leest de ochtendbriefing automatisch voor wanneer je hem opent.',
        costImpact: '€0 met apparaat-stem; ~€0,005 met neural stem.',
        requires: ['ha'],
        keywords: ['briefing', 'voorlezen', 'spraak', 'ochtend']
    },
    {
        id: 'proactive_suggestions_opt_in',
        label: 'Slimme gewoonte-suggesties',
        category: 'proactive',
        type: 'boolean',
        storage: 'supabase_settings',
        riskLevel: 'low',
        defaultValue: true,
        plainExplanation: 'Laat Butler stilletjes meedenken: als je een paar dagen achter elkaar hetzelfde vraagt (bijv. elke ochtend weer + agenda), stelt hij eenmalig voor om dat automatisch voor je in te stellen.',
        costImpact: '€0 extra — draait op lichtgewicht patroonherkenning.',
        keywords: ['suggesties', 'gewoontes', 'proactief', 'tips', 'automatisch']
    },

    // === INTERFACE & DEVICE ===
    {
        id: 'floating_button_enabled',
        label: 'Zwevende Microfoonknop (Floating Button)',
        category: 'interface',
        type: 'boolean',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: false,
        plainExplanation: 'Toont een subtiele zwevende microfoonknop boven andere Android-apps, zodat je Butler vanaf elk scherm met 1 tik kunt aanspreken.',
        costImpact: '€0 — puur lokaal op je telefoon.',
        keywords: ['floating', 'zwevende', 'knop', 'overlay', 'bubble', 'pill', 'microfoon']
    },
    {
        id: 'voice_alerts_enabled',
        label: 'Gesproken meldingen (Voice Alerts)',
        category: 'interface',
        type: 'boolean',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: true,
        plainExplanation: 'Spreekt belangrijke meldingen en waarschuwingen van Butler direct uit.',
        costImpact: '€0 — gebruikt lokale TTS.',
        keywords: ['meldingen', 'alerts', 'waarschuwing', 'voice alerts', 'stil']
    },
    {
        id: 'theme',
        label: 'App-thema',
        category: 'interface',
        type: 'enum',
        storage: 'local',
        riskLevel: 'low',
        defaultValue: 'dark',
        options: [
            { value: 'dark', label: 'Donker (Standaard)' },
            { value: 'midnight', label: 'Midnight Blauw' },
            { value: 'amoled', label: 'AMOLED Zwart (Batterijbesparend)' },
            { value: 'light', label: 'Licht' }
        ],
        plainExplanation: 'Past het kleurenpalet van Butler aan. AMOLED Zwart bespaart batterij op OLED-schermen.',
        costImpact: '€0 — puur visueel.',
        keywords: ['thema', 'theme', 'donker', 'licht', 'dark', 'light', 'amoled', 'kleur']
    },
    {
        id: 'language',
        label: 'Taal van Butler',
        category: 'interface',
        type: 'enum',
        storage: 'supabase_settings',
        riskLevel: 'low',
        defaultValue: 'nl-BE',
        options: [
            { value: 'nl-BE', label: 'Nederlands (Vlaams / België)' },
            { value: 'nl-NL', label: 'Nederlands (Nederland)' },
            { value: 'en-US', label: 'English (US)' }
        ],
        plainExplanation: 'Bepaalt de voorkeurstaal voor antwoorden, spraakherkenning en uitspraak van Butler.',
        costImpact: '€0.',
        keywords: ['taal', 'language', 'nederlands', 'vlaams', 'engels', 'english']
    }
];

export const SETTINGS_BY_ID: Record<string, SettingDefinition> = Object.fromEntries(
    SETTINGS_CATALOG.map(s => [s.id, s])
);

export const SITUATION_PROFILES: SituationProfile[] = [
    {
        id: 'eco',
        icon: '🌱',
        name: 'Zuinig (Eco)',
        shortDescription: 'Minimale tokenkosten, snelle lokale spraak, strakke budget-guardrail.',
        plainExplanation: 'Schakelt over op Gemini 3.5 Flash-Lite met lage denkdiepte, gratis apparaat-spraak en een strakke maandlimiet van €5.',
        estimatedCostNote: 'Typisch €1 – €4 per maand (~65% goedkoper)',
        changes: [
            { setting_id: 'ai_model', value: 'gemini-3.5-flash-lite' },
            { setting_id: 'reasoning_effort', value: 'low' },
            { setting_id: 'tts_provider', value: 'native' },
            { setting_id: 'stt_provider', value: 'native' },
            { setting_id: 'daily_budget_usd', value: 0.5 },
            { setting_id: 'monthly_budget_usd', value: 5 }
        ]
    },
    {
        id: 'balanced',
        icon: '⚖️',
        name: 'Gebalanceerd (Aanbevolen)',
        shortDescription: 'Beste mix van slimheid, snelheid, natuurlijke stem en beheersbare kosten.',
        plainExplanation: 'Gebruikt Gemini 3.8 Flash met adaptieve denkdiepte, natuurlijke spraak (Auto), Deepgram ruisfilter en een veilige €15/maand limiet.',
        estimatedCostNote: 'Typisch €4 – €15 per maand',
        changes: [
            { setting_id: 'ai_model', value: DEFAULT_GEMINI_MODEL },
            { setting_id: 'reasoning_effort', value: 'auto' },
            { setting_id: 'tts_enabled', value: true },
            { setting_id: 'tts_provider', value: 'auto' },
            { setting_id: 'stt_provider', value: 'deepgram' },
            { setting_id: 'stt_background_filter', value: true },
            { setting_id: 'daily_budget_usd', value: 2 },
            { setting_id: 'monthly_budget_usd', value: 15 }
        ]
    },
    {
        id: 'proactive',
        icon: '🚀',
        name: 'Volledig Proactief',
        shortDescription: 'Ochtendbriefing met weer, energie & agenda + slimme gewoonte-tips aan.',
        plainExplanation: 'Zet de dagelijkse ochtendbriefing om 07:30 aan met weer, dynamische stroomprijzen en agenda, plus slimme gewoonte-suggesties.',
        estimatedCostNote: 'Extra ~€0,50 – €1,00 per maand voor dagelijkse briefings',
        changes: [
            { setting_id: 'ai_model', value: DEFAULT_GEMINI_MODEL },
            { setting_id: 'reasoning_effort', value: 'auto' },
            { setting_id: 'briefing_enabled', value: true },
            { setting_id: 'briefing_time', value: '07:30' },
            { setting_id: 'briefing_include_weather', value: true },
            { setting_id: 'briefing_include_energy', value: true },
            { setting_id: 'briefing_include_calendar', value: true },
            { setting_id: 'voice_alerts_enabled', value: true },
            { setting_id: 'proactive_suggestions_opt_in', value: true }
        ]
    },
    {
        id: 'vacation',
        icon: '✈️',
        name: 'Vakantiemodus',
        shortDescription: 'Geen ochtendbriefings of spraakmeldingen — anomalie-bewaking blijft waken.',
        plainExplanation: 'Pauzeert je ochtendbriefing, schakelt spraak en de zwevende knop uit, terwijl je huis-beveiliging en anomalie-detectie op de achtergrond actief blijven.',
        estimatedCostNote: 'Minimale achtergrondkosten tijdens je afwezigheid',
        changes: [
            { setting_id: 'briefing_enabled', value: false },
            { setting_id: 'briefing_speak_aloud', value: false },
            { setting_id: 'voice_alerts_enabled', value: false },
            { setting_id: 'floating_button_enabled', value: false }
        ]
    },
    {
        id: 'quiet',
        icon: '🤫',
        name: 'Stille / Tekstmodus',
        shortDescription: '100% stil lezen en typen — geen stemmen of gesproken meldingen.',
        plainExplanation: 'Zet alle voorleesfuncties en gesproken waarschuwingen uit zodat Butler volledig stil blijft (ideaal voor werk of \'s nachts).',
        estimatedCostNote: 'Bespaart alle TTS-kosten (€0 spraak)',
        changes: [
            { setting_id: 'tts_enabled', value: false },
            { setting_id: 'voice_alerts_enabled', value: false },
            { setting_id: 'briefing_speak_aloud', value: false }
        ]
    }
];

export function getProfileById(id: string): SituationProfile | undefined {
    return SITUATION_PROFILES.find(p => p.id === id);
}

/**
 * Format any setting value into clean, human-readable Dutch for Proposal Cards.
 */
export function formatSettingValueForDisplay(settingId: string, value: any): string {
    const def = SETTINGS_BY_ID[settingId];
    if (value === undefined || value === null || value === '') return 'Niet ingesteld';
    if (typeof value === 'boolean') return value ? 'Aan' : 'Uit';
    if (def?.options) {
        const matched = def.options.find(o => o.value === String(value));
        if (matched) return matched.label.split(' (')[0];
    }
    if (def?.type === 'number') {
        const num = Number(value);
        if (num === 0 && (settingId === 'daily_budget_usd' || settingId === 'monthly_budget_usd')) {
            return 'Geen limiet';
        }
        return def.unit ? `€${num}${def.unit.replace('€', '')}` : String(num);
    }
    return String(value);
}

/**
 * Lightweight zero-cost router deciding whether to attach the 4 Butler Settings LLM tools
 * on this turn. Returns FALSE for ordinary smart-home/weather/search commands so they pay
 * ZERO extra prompt tokens!
 */
export function shouldLoadSettingsTools(
    userMessage: string,
    recentHistory: Array<{ role: string; content: string }> = [],
    forceSettingsMode = false
): boolean {
    if (forceSettingsMode) return true;
    const text = (userMessage || '').toLowerCase();

    const directPattern =
        /\b(instelling|instellingen|settings?|voorkeuren|preferences?|onboarding|setup|configureer|configuratie|stel\s+butler|help\s+(me|mij)\s+(met\s+)?instellen|ochtendbriefing|briefing|guardrail|budget|maandlimiet|daglimiet|tokenkosten|tokens?\s+besparen|zuinige?\s+modus|eco\s*modus|vakantiemodus|stille\s+modus|tekstmodus|profiel|zwevende\s+(knop|mic|microfoon)|floating\s+(button|mic)|tts|stt|spraakherkenning|stem\s*(verander|wijzig|kiezen|uit|aan|hoor|praat)|voorlezen|ruisfilter|tv-?filter|thema|donkere\s+modus|lichte\s+modus|amoled|byok|openrouter|reasoning|denkdiepte|energy\s*scheduler|gewoonte-?suggestie|waarom\s+(praat|hoor|werkt|krijg|stuurt)\s+(butler|je|hij)|leg\s+(me\s+)?(deze\s+)?instelling|wat\s+doet\s+(de\s+)?(energy|floating|tts|stt|briefing|byok|guardrail|reasoning|proactie)|koppel\s+(mijn\s+)?(google|spotify|home\s*assistant))\b/i;

    if (directPattern.test(text)) return true;

    // Also keep tools loaded if the previous assistant turn was discussing settings/onboarding/proposals
    const lastTwo = recentHistory.slice(-2).map(m => (m.content || '').toLowerCase()).join(' ');
    if (/\b(instellingen?|ochtendbriefing|budgetlimiet|vakantiemodus|zuinige modus|toepassen|voorgestelde wijziging|koppel google|koppel spotify|onboarding|setup-gids)\b/i.test(lastTwo)) {
        return true;
    }

    return false;
}

/**
 * Compact schema summary for the LLM tool responses so it always has accurate IDs,
 * allowed values, explanations, and honest cost notes without bloating normal prompts.
 */
export function getCatalogSummaryForLLM(filterCategory?: string, query?: string) {
    let items = SETTINGS_CATALOG.filter(s => isAndroidNative() || s.id !== 'floating_button_enabled');
    if (filterCategory && filterCategory !== 'all') {
        items = items.filter(s => s.category === filterCategory);
    }
    if (query && query.trim()) {
        const q = query.trim().toLowerCase();
        const filtered = items.filter(s =>
            s.id.toLowerCase().includes(q) ||
            s.label.toLowerCase().includes(q) ||
            s.plainExplanation.toLowerCase().includes(q) ||
            s.keywords.some(k => k.toLowerCase().includes(q))
        );
        if (filtered.length > 0) items = filtered;
    }
    return items.map(s => ({
        id: s.id,
        label: s.label,
        category: s.category,
        type: s.type,
        risk_level: s.riskLevel,
        allowed_values: s.options ? s.options.map(o => o.value) : undefined,
        range: s.min !== undefined ? { min: s.min, max: s.max, unit: s.unit } : undefined,
        plain_explanation: s.plainExplanation,
        cost_impact: s.costImpact,
        requires: s.requires
    }));
}
