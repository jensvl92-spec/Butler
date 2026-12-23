/**
 * Client-Side SOTA Unified ReAct Orchestrator (v2.0)
 *
 * Single unified agent with:
 * - Centralized Model Registry & automatic failover (never breaks on retired models)
 * - Gemini 3.8 Flash / Gemini 4 Hydrogen API compliance (reasoning_effort, no deprecated temperature)
 * - Parallel tool calling (Promise.all) for sub-2s multi-action latency
 * - True multimodal vision for Home Assistant camera snapshots
 * - Direct local Home Assistant WebSocket/REST execution + On-demand Proactive Backend Workers
 * - Zero hardcoded intent-blanking regexes or synthetic fallback sentences
 */

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { logger } from '../../utils/logger';
import { getPlatformKind, getPlatformCapabilities } from '../../utils/platform';
import { Action, HADevice, LLMResponse } from '../../types';
import { callHAService, buildHAUrl, sanitizeHAToken, fetchWithTimeout } from '../../utils/home-assistant';
import {
    fetchHAHistory,
    fetchHALogbook,
    fetchHACameraSnapshot,
    fetchHATodoItems,
    manageHATodoItem,
    fetchHACalendarEvents,
    saveHAAutomation
} from '../../utils/ha-api';
import { normalizeAndValidateHAAutomation } from '../../utils/haAutomationValidator';
import {
    validateFormula,
    resolvePeriodMs,
    extractAttributeTimeSeries,
    applyFormulaToPoints,
    listTimeSeriesAttributeKeys,
    WeatherGraphMetric,
    WEATHER_GRAPH_METRICS,
    normalizeWeatherMetric,
    resolveHomeOrUserCoordinates
} from '../../utils/graphData';
import { validateLiveWidgetHtml } from '../../utils/liveWidgetSandbox';
import {
    normalizeChartType,
    ALL_CHART_TYPES,
    UniversalChartType,
    aggregateTimeSeries
} from '../../utils/chartTransforms';
import {
    loadStoredGraphs,
    loadGraphHistory,
    appendGraphSync,
    updateGraphSync,
    deleteGraphSync,
    undoLastGraphChange,
    buildCompactGraphsContext,
    guardAndNormalizeSeriesUnit
} from '../../utils/graphStore';
import {
    verifyResponseAgainstReceipts,
    sanitizeVisualCardAgainstReceipts,
    buildLiveCapabilityManifest,
    detectUserPressurePrompt,
    FailedToolRecord
} from './honestyGuard';
import { supabase } from '../supabase';
import {
    AIProvider,
    AIResolvedConfig,
    DEFAULT_GEMINI_MODEL,
    DEFAULT_OPENROUTER_MODEL,
    GOOGLE_GEMINI_API_URL,
    OPENROUTER_API_URL,
    QueryComplexityTier,
    sanitizeModelId,
    resolveAIConfig,
    getEscalationModels,
    classifyQueryComplexity,
    getAdaptiveModelChain,
    getAdaptiveTimeoutMs,
    isHeavyReasoningModel,
    isFlashLiteModel,
    supportsTemperatureParam,
    supportsReasoningEffort
} from './modelRegistry';
import { triggerProactiveWorker, ProactiveWorkerId } from './proactiveWorkers';
import {
    setPhoneFlashlight,
    setPhoneVolume,
    setPhoneRingerMode,
    getPhoneBatteryStatus,
    openPhoneApp,
    openTurnByTurnNavigation,
    openExternalUrl,
    communicateWithContact,
    controlLocalMediaPlayback,
    getLocalNowPlaying,
    getActivePhoneNotifications,
    dismissPhoneNotifications,
    setPhoneDoNotDisturb,
    setPhoneScreenBrightness,
    readPhoneClipboard,
    writePhoneClipboard,
    openPhoneSystemPanel,
    listPhoneInstalledApps,
    getPhoneDeviceContext,
    manageNativeClock,
    uploadPdfAttachmentToGeminiFileApi,
    ChatAttachment
} from './deviceControlService';
import { findContactDetails, findUpcomingBirthdays } from '../../utils/contactsService';
import {
    executeCookingAssistant,
    getActiveRecipeSession
} from './cookingService';
import {
    listGoogleCalendarEvents,
    createGoogleCalendarEvent,
    updateGoogleCalendarEvent,
    deleteGoogleCalendarEvent,
    manageGoogleDocs,
    manageGoogleSheets,
    manageGoogleTasks,
    manageGmail,
    controlSpotify,
    searchYouTubeVideos
} from './googleWorkspaceService';
import {
    shouldLoadSettingsTools,
    getCatalogSummaryForLLM,
    SITUATION_PROFILES,
    SECURE_SETUP_TARGETS,
    SecureSetupTarget,
    SituationProfileId
} from './settingsCatalog';
import {
    readAllSettingsSnapshot,
    buildValidatedSettingsProposal
} from './settingsBridge';
import { refreshAndFetchPendingSetupSuggestions } from './setupSuggestionEngine';

export {
    GOOGLE_GEMINI_API_URL,
    OPENROUTER_API_URL,
    DEFAULT_GEMINI_MODEL,
    DEFAULT_OPENROUTER_MODEL,
    sanitizeModelId,
    resolveAIConfig
};
export type { AIProvider, AIResolvedConfig };

export interface ClientOrchestratorOptions {
    apiKey?: string;
    model?: string;
    provider?: AIProvider;
    userMessage: string;
    recentHistory: Array<{ role: string; content: string }>;
    language: string;
    devices: HADevice[];
    haUrl?: string;
    haToken?: string;
    haWebSocket?: any;
    location?: { lat: number; lon: number } | null;
    connectionId?: string;
    settingsAssistantMode?: boolean;
    attachments?: ChatAttachment[];
}

// -------------------------------------------------------------
// 0. On-Demand Butler Conversational Settings Tools (0 tokens when inactive!)
// -------------------------------------------------------------
const BUTLER_SETTINGS_TOOLS = [
    {
        type: 'function',
        function: {
            name: 'get_butler_settings_and_diagnostics',
            description: 'Leest de actuele Butler app-instellingen, gekoppelde accounts (alleen ja/nee, NOOIT geheimen), budget/verbruik, automatische zelfdiagnose ("waarom praat hij niet?") en de volledige uitlegcatalogus + situatieprofielen (zuinig, gebalanceerd, proactief, vakantie, stil).',
            parameters: {
                type: 'object',
                properties: {
                    category: {
                        type: 'string',
                        enum: ['all', 'ai_brain', 'budget', 'voice_tts', 'speech_stt', 'proactive', 'interface'],
                        description: 'Optionele categorie om op te filteren (standaard "all").'
                    },
                    query: {
                        type: 'string',
                        description: 'Optioneel zoekwoord (bv. "briefing", "stem", "budget", "zwevende knop").'
                    }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'propose_butler_settings_change',
            description: 'Stelt één of meer wijzigingen aan Butler-instellingen of een situatieprofiel (eco, balanced, proactive, vacation, quiet) voor via een veilige interactieve bevestigingskaart (Oud -> Nieuw + kostenimpact + Toepassen/Annuleren + Ongedaan maken). Past NOOIT stilzwijgend aan en accepteert NOOIT API-keys of wachtwoorden.',
            parameters: {
                type: 'object',
                properties: {
                    profile_id: {
                        type: 'string',
                        enum: ['eco', 'balanced', 'proactive', 'vacation', 'quiet'],
                        description: 'Optioneel kant-en-klaar situatieprofiel (bv. "eco" voor zuinig, "vacation" voor vakantiemodus, "quiet" voor stille modus).'
                    },
                    changes: {
                        type: 'array',
                        description: 'Lijst van concrete instellingen die je wilt voorstellen (mag gecombineerd worden met profile_id).',
                        items: {
                            type: 'object',
                            properties: {
                                setting_id: { type: 'string', description: 'Exacte setting_id uit get_butler_settings_and_diagnostics (bv. "briefing_enabled", "briefing_time", "tts_enabled", "monthly_budget_usd").' },
                                value: { description: 'Nieuwe waarde (boolean, string, tijd "HH:MM", of getal).' }
                            },
                            required: ['setting_id', 'value']
                        }
                    },
                    title: { type: 'string', description: 'Korte heldere kaarttitel in het Nederlands (bv. "Ochtendbriefing instellen").' },
                    summary: { type: 'string', description: 'Korte, menselijke samenvatting van wat deze wijzigingen opleveren.' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'open_secure_setup_card',
            description: 'Toont een veilig in-app koppelkaartje voor gevoelige koppelingen of geheimen (Google Workspace, Spotify, Home Assistant, of BYOK API-sleutel) zodat tokens en API-sleutels NOOIT in de chat of naar een LLM gaan.',
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        enum: ['google_oauth', 'spotify_oauth', 'home_assistant_setup', 'byok_api_keys', 'presence_setup'],
                        description: 'Welk veilig koppel- of invoerscherm geopend moet worden.'
                    },
                    reason: {
                        type: 'string',
                        description: 'Korte uitleg aan de gebruiker waarom deze veilige koppeling handig is.'
                    }
                },
                required: ['target']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_habit_setup_suggestions',
            description: 'Haalt proactieve setup-suggesties op die Butler heeft herkend uit terugkerende gewoontes (bv. elke ochtend vragen naar weer/agenda -> voorstel voor ochtendbriefing).',
            parameters: {
                type: 'object',
                properties: {}
            }
        }
    }
];

// -------------------------------------------------------------
// 1. Unified Tool Schemas (OpenAI / Gemini / OpenRouter Compatible)
// -------------------------------------------------------------
const ORCHESTRATOR_TOOLS = [
    {
        type: 'function',
        function: {
            name: 'get_weather',
            description: 'Haalt actuele weersomstandigheden, 24-uurs uurlijkse neerslag/temperatuur en 3-daagse voorspelling op (incl. gevoelstemperatuur, dauwpunt, wind & windstoten).',
            parameters: {
                type: 'object',
                properties: {
                    location_name: { type: 'string', description: 'Plaatsnaam of stad (optioneel; standaard huidige locatie).' },
                    latitude: { type: 'number', description: 'Optionele breedtegraad.' },
                    longitude: { type: 'number', description: 'Optionele lengtegraad.' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'google_search',
            description: 'Zoekt live op internet via Google Search (met actuele bronnen) naar publieke informatie die niet in Home Assistant staat, zoals Belgische/Nederlandse brandstof- en dieselprijzen vandaag/morgen/gisteren, nieuws, verkeer, openingsuren, sportuitslagen, koersen, recepten of recente feiten.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Concrete zoekvraag in de juiste taal/regio (bv. "maximumprijs diesel B7 België morgen vandaag gisteren FOD Economie").' },
                    region: { type: 'string', description: 'Optionele regio of land (bv. "België", "Nederland"). Standaard afgeleid van de taal van de gebruiker.' }
                },
                required: ['query']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'control_home_device',
            description: 'Bestuurt een apparaat, entiteit of integratie-service in Home Assistant (light, switch, select, button, number, climate, media_player, cover, lock, fan, vacuum, scene, script, of aangepaste integraties zoals localthings).',
            parameters: {
                type: 'object',
                properties: {
                    domain: { type: 'string', description: 'Home Assistant domein of integratie (bv. light, switch, select, button, number, climate, media_player, cover, lock, scene, script, localthings).' },
                    service: { type: 'string', description: 'Service naam zonder domeinprefix (bv. turn_on, turn_off, toggle, select_option, press, set_value, set_temperature, open_cover).' },
                    entity_id: { type: 'string', description: 'Optionele exacte Home Assistant entity_id (bv. light.woonkamer). Laat weg bij integratie-brede services zonder target entity.' },
                    parameters: { type: 'object', description: 'Optionele service parameters (bv. brightness_pct, option, value, temperature, color_name).' }
                },
                required: ['domain', 'service']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'search_home_entities',
            description: 'Zoekt gericht naar apparaten, sensoren, keuzes of knoppen in Home Assistant op trefwoord, kamernaam, domein of integratie (bv. "localthings", "hue", "zigbee2mqtt", "shelly"). Roep met lege filters aan voor een volledig overzicht van alle integraties en apparaten.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Zoekterm of naam (bv. "leeslamp", "droogkast", "wasmachine", "localthings", "stroomprijs").' },
                    room: { type: 'string', description: 'Optionele kamernaam (bv. "woonkamer", "keuken", "wasplaats").' },
                    domain: { type: 'string', description: 'Optioneel HA-domein (bv. "light", "switch", "select", "button", "number", "sensor", "climate", "cover", "camera", "todo").' },
                    integration: { type: 'string', description: 'Optionele HA-integratie / platform (bv. "localthings", "hue", "esphome", "zigbee2mqtt", "shelly").' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_entity_state',
            description: 'Leest de actuele status en alle attributen uit van een specifieke Home Assistant entiteit of sensor.',
            parameters: {
                type: 'object',
                properties: {
                    entity_id_or_search: { type: 'string', description: 'Exacte entity_id of zoekterm.' }
                },
                required: ['entity_id_or_search']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_energy_prices',
            description: 'Haalt actuele en komende dynamische elektriciteits- of gasprijzen (vandaag & morgen, daggemiddelde, goedkoopste/duurste uren) op uit Home Assistant of live EPEX/EnergyZero spotmarkt.',
            parameters: {
                type: 'object',
                properties: {
                    device_or_sensor: { type: 'string', description: 'Optionele specifieke HA sensor entity_id.' },
                    energy_type: { type: 'string', enum: ['electricity', 'gas'], description: 'electricity (standaard) of gas.' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_ha_history_and_statistics',
            description: 'Haalt historische data en statistieken (min, max, gemiddelde, verschil/delta, statuswisselingen) op van een Home Assistant entiteit over de afgelopen uren of dagen.',
            parameters: {
                type: 'object',
                properties: {
                    entity_id: { type: 'string', description: 'Exacte Home Assistant entity_id.' },
                    hours_ago: { type: 'number', description: 'Aantal uren terug (standaard 24, max 720).' }
                },
                required: ['entity_id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_ha_logbook',
            description: 'Leest recente gebeurtenissen en tijdstippen uit het Home Assistant logboek (bv. wie/wanneer deur geopend of beweging gedetecteerd).',
            parameters: {
                type: 'object',
                properties: {
                    entity_id: { type: 'string', description: 'Optionele entity_id om op te filteren.' },
                    hours_ago: { type: 'number', description: 'Aantal uren terug (standaard 24).' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'capture_camera_snapshot',
            description: 'Maakt een live snapshot van een Home Assistant camera, babyfoon of deurbel zodat je het beeld direct visueel kunt analyseren en beschrijven (bv. "slaapt de baby nog?", "wie staat er aan de deur?").',
            parameters: {
                type: 'object',
                properties: {
                    camera_entity_id: { type: 'string', description: 'Exacte camera entity_id (geef bij een babyfoon de voorkeur aan de lokale stream, bv. camera.babyfoon_lokaal).' }
                },
                required: ['camera_entity_id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'open_camera_stream',
            description: 'Opent direct een ultra-low-latency live WebRTC video- en audiofeed van een Home Assistant camera of babyfoon in Butler (bv. "laat de babyfoon zien", "open de babyfoon", "toon live beeld van de babykamer/voordeur").',
            parameters: {
                type: 'object',
                properties: {
                    camera_entity_id: { type: 'string', description: 'Exacte camera entity_id (bv. camera.babyfoon_lokaal of camera.voordeur).' },
                    backup_camera_entity_id: { type: 'string', description: 'Optionele backup camera entity_id (bv. camera.bcare_babyfoon) voor automatische failover.' },
                    title: { type: 'string', description: 'Optionele nette titel (bv. "Babyfoon").' }
                },
                required: ['camera_entity_id']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'manage_todo_list',
            description: 'Beheert to-do lijsten en boodschappenlijsten in zowel Home Assistant (todo.*) als Google Tasks (bekijken, enkel item of hele ingrediëntenlijst in één keer toevoegen, afvinken, verwijderen).',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'add', 'add_many', 'complete', 'remove', 'list_lists'], description: 'De actie op de lijst (gebruik add_many voor meerdere boodschappen/ingrediënten tegelijk).' },
                    source: { type: 'string', enum: ['auto', 'ha', 'google'], description: 'Doelsysteem: auto (standaard: HA todo indien beschikbaar, anders Google Tasks), ha (Home Assistant), of google (Google Tasks).' },
                    item: { type: 'string', description: 'Naam van één item (vereist bij add/complete/remove).' },
                    items: { type: 'array', items: { type: 'string' }, description: 'Lijst van items (vereist bij add_many, bv. alle ingrediënten van een recept).' },
                    list_entity_id: { type: 'string', description: 'Optionele Home Assistant todo entity_id (bv. todo.shopping_list).' },
                    list_id: { type: 'string', description: 'Optionele Google Tasks lijst-ID (standaard @default).' },
                    due_date: { type: 'string', description: 'Optionele vervaldatum ISO (voor Google Tasks).' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'manage_calendar',
            description: 'Beheert agenda en afspraken over zowel Home Assistant kalenders als Google Calendar: afspraken bekijken (combineert beide bronnen), of nieuwe afspraken aanmaken, aanpassen en verwijderen in Google Calendar.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'create', 'update', 'delete'], description: 'Actie: list (bekijk HA + Google Calendar), create, update of delete (Google Calendar).' },
                    days_ahead: { type: 'number', description: 'Aantal dagen vooruit bij action="list" (standaard 7, max 90).' },
                    calendar_entity_id: { type: 'string', description: 'Optionele specifieke Home Assistant kalender entity_id bij action="list".' },
                    summary: { type: 'string', description: 'Titel van de afspraak (bij create/update).' },
                    start_time: { type: 'string', description: 'Lokale starttijd zonder Z, bv. "2026-11-24T14:30:00", óf startdatum "2026-07-15" voor een hele-dag-afspraak.' },
                    duration_minutes: { type: 'number', description: 'Duur in minuten (standaard 60, bij gewone afspraak met tijdstip).' },
                    all_day: { type: 'boolean', description: 'Zet op true voor een hele-dag- of meerdaagse afspraak (bv. vakantie, vrije dag, verjaardag).' },
                    end_date: { type: 'string', description: 'Optionele laatste dag (inclusief, formaat "YYYY-MM-DD") voor meerdaagse hele-dag-afspraken (bv. "2026-07-20" voor vakantie t/m 20 juli).' },
                    location: { type: 'string', description: 'Optionele locatie van de afspraak.' },
                    description: { type: 'string', description: 'Optionele notities/omschrijving.' },
                    event_id: { type: 'string', description: 'Google Calendar event_id (vereist bij update/delete; haal eerst op met action="list").' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'control_phone',
            description: 'Bedient hardware, media, systeeminstellingen, klembord, klok en ALLE geïnstalleerde apps op de Android-telefoon: zaklamp, volume, belmodus, Niet Storen (DND), schermhelderheid, universele mediabediening (play/pause/volgende/vorige — ook zonder Spotify Premium!), actuele muziek uitlezen, klembord lezen/kopiëren, systeempaneel (Wi-Fi/Internet/Volume/NFC), alle apps zoeken/openen, batterij & toestelcontext (Bluetooth/Auto/Oortjes/Wi-Fi), wekkers/timers tonen of annuleren, en web-URLs openen.',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: [
                            'flashlight', 'volume', 'ringer_mode', 'do_not_disturb', 'brightness',
                            'media_control', 'now_playing', 'read_clipboard', 'write_clipboard',
                            'open_system_panel', 'battery', 'device_context',
                            'open_app', 'list_installed_apps', 'open_url', 'clock_manage'
                        ],
                        description: 'Welke telefoonfunctie je wilt uitvoeren.'
                    },
                    flashlight_mode: { type: 'string', enum: ['on', 'off', 'toggle'], description: 'Bij action="flashlight": on, off of toggle.' },
                    volume_stream: { type: 'string', enum: ['media', 'ring', 'alarm', 'notification', 'call'], description: 'Bij action="volume": geluidskanaal.' },
                    volume_percent: { type: 'number', description: 'Bij action="volume": exact percentage 0-100.' },
                    volume_direction: { type: 'string', enum: ['up', 'down', 'mute', 'unmute'], description: 'Bij action="volume": harder, zachter, dempen of geluid weer aanzetten.' },
                    ringer_mode: { type: 'string', enum: ['normal', 'vibrate', 'silent'], description: 'Bij action="ringer_mode": normaal, trillen of stil.' },
                    dnd_mode: { type: 'string', enum: ['on', 'off', 'priority', 'alarms', 'total'], description: 'Bij action="do_not_disturb": on/priority, alarms, total of off.' },
                    brightness_percent: { type: 'number', description: 'Bij action="brightness": percentage 1-100.' },
                    brightness_auto: { type: 'boolean', description: 'Bij action="brightness": true voor automatische helderheid.' },
                    media_command: { type: 'string', enum: ['play_pause', 'play', 'pause', 'next', 'previous', 'stop'], description: 'Bij action="media_control": universele mediabediening voor elke speler op het toestel.' },
                    clipboard_text: { type: 'string', description: 'Bij action="write_clipboard": de tekst die op het klembord gezet moet worden.' },
                    panel: { type: 'string', enum: ['internet', 'wifi', 'volume', 'nfc', 'bluetooth'], description: 'Bij action="open_system_panel": welk Android overlay-paneel.' },
                    clock_action: { type: 'string', enum: ['show_alarms', 'show_timers', 'dismiss_alarm', 'dismiss_timer'], description: 'Bij action="clock_manage": wekkers/timers tonen of annuleren.' },
                    alarm_label: { type: 'string', description: 'Optionele naam van de wekker bij clock_action="dismiss_alarm".' },
                    app_name: { type: 'string', description: 'Bij action="open_app": naam van eender welke geïnstalleerde app (bv. Buienradar, Spotify, Itsme, KBC, Home Assistant, Waze).' },
                    query: { type: 'string', description: 'Optionele zoekterm bij open_app of list_installed_apps.' },
                    url: { type: 'string', description: 'Bij action="open_url": de te openen https:// URL.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'manage_phone_notifications',
            description: 'Leest actieve meldingen op de Android-telefoon (WhatsApp, SMS, Teams, pakketbezorging, nieuws), stelt een direct antwoord voor via een veilige bevestigingskaart (Android RemoteInput), of ruimt ruis-/promomeldingen op.',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['list', 'propose_reply', 'dismiss'],
                        description: 'list = meldingen lezen/samenvatten, propose_reply = direct antwoord voorstellen met bevestigingskaart, dismiss = meldingen wegvegen.'
                    },
                    app_filter: { type: 'string', description: 'Optioneel filter op app-naam of afzender (bv. "WhatsApp", "Laura", "Teams").' },
                    limit: { type: 'number', description: 'Max aantal meldingen om op te halen (standaard 25).' },
                    notification_key: { type: 'string', description: 'Exacte key uit action="list" (verplicht bij propose_reply).' },
                    recipient_name: { type: 'string', description: 'Naam van de afzender/chat (bij propose_reply).' },
                    app_name: { type: 'string', description: 'App-naam bv. WhatsApp of SMS (bij propose_reply).' },
                    reply_message: { type: 'string', description: 'Het voorgestelde antwoordbericht (bij propose_reply).' },
                    notification_keys: { type: 'array', items: { type: 'string' }, description: 'Specifieke keys om weg te vegen bij action="dismiss".' },
                    promo_only: { type: 'boolean', description: 'Bij action="dismiss": true om reclame-/nieuws-/ruismeldingen op te ruimen zonder berichten aan te raken.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'lookup_phone_contact',
            description: 'Zoekt telefoonnummer, e-mailadres en verjaardag op in het lokale telefoonboek (ideaal vóór het opstellen van een e-mail of bij vragen over verjaardagen).',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['find', 'upcoming_birthdays'], description: 'find = zoek specifiek contact, upcoming_birthdays = toon aankomende verjaardagen.' },
                    name: { type: 'string', description: 'Naam van het contact bij action="find".' },
                    within_days: { type: 'number', description: 'Aantal dagen vooruit bij upcoming_birthdays (standaard 30).' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'cooking_assistant',
            description: 'Interactieve stap-voor-stap kookassistent met blijvende kooksessie, automatisch scherm-aan houden, porties herschalen en ingebouwde kooktimers. Gebruik start_recipe zodra de gebruiker een gerecht stap voor stap wil koken; gebruik next_step/previous_step/repeat_step/goto_step/scale_servings/list_ingredients/finish_recipe tijdens het koken.',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['start_recipe', 'next_step', 'previous_step', 'goto_step', 'repeat_step', 'get_status', 'list_ingredients', 'scale_servings', 'finish_recipe'],
                        description: 'Kookactie.'
                    },
                    title: { type: 'string', description: 'Naam van het gerecht (vereist bij start_recipe).' },
                    servings: { type: 'number', description: 'Aantal personen (bij start_recipe of scale_servings).' },
                    prep_time: { type: 'string', description: 'Optionele voorbereidingstijd (bv. "15 min").' },
                    cook_time: { type: 'string', description: 'Optionele kooktijd (bv. "25 min").' },
                    ingredients: { type: 'array', items: { type: 'string' }, description: 'Volledige ingrediëntenlijst met hoeveelheden (vereist bij start_recipe).' },
                    steps: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                instruction: { type: 'string', description: 'Duidelijke, beknopte kookinstructie voor deze stap.' },
                                timer_minutes: { type: 'number', description: 'Optionele kook-/baktijd in minuten voor deze stap.' },
                                tip: { type: 'string', description: 'Optionele korte chef-tip.' }
                            },
                            required: ['instruction']
                        },
                        description: 'Stappenlijst voor het recept (vereist bij start_recipe; maak heldere, korte spreekbare stappen).'
                    },
                    step_number: { type: 'number', description: 'Doelstap (1-gebaseerd, bij goto_step).' },
                    source_url: { type: 'string', description: 'Optionele bron-URL van het recept.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'manage_google_docs',
            description: 'Zoekt, leest, maakt aan en bewerkt Google Docs-documenten (tekst toevoegen of zoeken & vervangen).',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'read', 'create', 'append', 'replace_text'], description: 'Actie op Google Docs.' },
                    document_id: { type: 'string', description: 'Google Docs ID (optioneel als title/query gegeven is).' },
                    query: { type: 'string', description: 'Zoekterm om documenten te vinden.' },
                    title: { type: 'string', description: 'Titel van het document (bij create of zoeken).' },
                    content: { type: 'string', description: 'Tekstinhoud (bij create of append).' },
                    find_text: { type: 'string', description: 'Te zoeken tekst (bij replace_text).' },
                    replace_with: { type: 'string', description: 'Vervangende tekst (bij replace_text).' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'manage_google_sheets',
            description: 'Zoekt, leest, maakt aan en bewerkt Google Sheets-spreadsheets (rijen toevoegen of celbereik bijwerken; herkent automatisch Blad1/Sheet1).',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'read', 'create', 'append_rows', 'update_range'], description: 'Actie op Google Sheets.' },
                    spreadsheet_id: { type: 'string', description: 'Google Spreadsheet ID (optioneel als title/query gegeven is).' },
                    query: { type: 'string', description: 'Zoekterm voor spreadsheetnaam.' },
                    title: { type: 'string', description: 'Naam van nieuwe of te zoeken spreadsheet.' },
                    range: { type: 'string', description: 'Optioneel bereik zoals "Blad1!A1:D10" (leeg = automatisch eerste tabblad).' },
                    values: {
                        type: 'array',
                        items: { type: 'array', items: { type: 'string' } },
                        description: '2D array van rijen/cellen (bv. [["Datum","Item","Bedrag"],["2026-11-23","Boodschappen","45,50"]]).'
                    }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'manage_email',
            description: 'Beheert Gmail van de gebruiker: ongelezen e-mails ophalen, zoeken, volledige e-mail lezen of een e-mail versturen.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list_unread', 'search', 'read', 'send'], description: 'Gmail actie.' },
                    query: { type: 'string', description: 'Gmail zoekterm (bij search, bv. "from:bol.com" of "factuur").' },
                    message_id: { type: 'string', description: 'E-mail ID (bij read).' },
                    to: { type: 'string', description: 'Ontvanger e-mailadres (bij send).' },
                    subject: { type: 'string', description: 'Onderwerp (bij send).' },
                    body: { type: 'string', description: 'Berichttekst (bij send).' },
                    limit: { type: 'number', description: 'Max aantal e-mails (standaard 5).' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'control_media_services',
            description: 'Bedient Spotify (status, afspelen/zoeken, pauze, volgende, vorige, volume — met automatische app-fallback als er geen actief Spotify Connect apparaat is) en start of zoekt video\'s op YouTube. Gebruik bij YouTube command="play" (of "open") om de beste video direct te starten en af te spelen in de YouTube-app; gebruik command="search" enkel als de gebruiker expliciet een keuzelijst vraagt.',
            parameters: {
                type: 'object',
                properties: {
                    service: { type: 'string', enum: ['spotify', 'youtube'], description: 'Mediadienst.' },
                    command: { type: 'string', enum: ['status', 'play', 'pause', 'next', 'previous', 'volume', 'search', 'open'], description: 'Commando (Spotify: status/play/pause/next/previous/volume; YouTube: play/open om direct af te spelen, search voor alleen een lijst).' },
                    query: { type: 'string', description: 'Nummer, artiest, playlist of video-zoekterm.' },
                    volume_percent: { type: 'number', description: 'Spotify volume 0-100 (bij command="volume").' },
                    open_directly: { type: 'boolean', description: 'True om YouTube/Spotify direct op de telefoon te openen en te starten.' }
                },
                required: ['service', 'command']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'communicate_with_contact',
            description: 'Zoekt automatisch een contact op in het telefoonboek van de gebruiker en opent WhatsApp, SMS, Line of de telefoondialer met het vooraf ingevulde nummer/bericht.',
            parameters: {
                type: 'object',
                properties: {
                    channel: { type: 'string', enum: ['whatsapp', 'sms', 'call', 'line'], description: 'Kanaal: whatsapp, sms, call (belt via dialer) of line.' },
                    contact_name: { type: 'string', description: 'Naam van het contact om op te zoeken (bv. "Mama", "Jan").' },
                    phone: { type: 'string', description: 'Optioneel direct telefoonnummer.' },
                    message: { type: 'string', description: 'Berichttekst (voor whatsapp, sms of line).' }
                },
                required: ['channel']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'create_home_assistant_automation',
            description: 'Maakt, valideert én slaat een Home Assistant automatisering direct live op in Home Assistant (inclusief reload). Gebruik deze tool ALTIJD wanneer de gebruiker vraagt om iets automatisch, op een tijdstip, bij thuiskomst/vertrek, bij een voorwaarde of eenmalig ("enkel voor vanavond") te laten gebeuren. Zoek eerst de echte entity_ids op (bv. person.xxx, light.xxx) met search_home_entities. Gebruik één enkele automatisering; zet one_time=true (en optioneel expires_at) voor eenmalige regels zodat ze zichzelf automatisch uitschakelen.',
            parameters: {
                type: 'object',
                properties: {
                    alias: { type: 'string', description: 'Heldere naam van de automatisering.' },
                    description: { type: 'string', description: 'Korte uitleg wat de automatisering doet.' },
                    trigger: {
                        type: 'array',
                        items: { type: 'object' },
                        description: 'Lijst van standaard HA triggers met "platform" ("state", "numeric_state", "time", "sun", "zone", "template"). Voorbeeld thuiskomst: [{"platform":"state","entity_id":"person.jens","to":"home"}]. Voorbeeld tijdstip: [{"platform":"time","at":"22:30:00"}].'
                    },
                    condition: {
                        type: 'array',
                        items: { type: 'object' },
                        description: 'Optionele HA voorwaarden met "condition" ("state", "numeric_state", "time", "sun", "template"). Voorbeeld: [{"condition":"time","after":"18:00:00","before":"05:00:00"}].'
                    },
                    action: {
                        type: 'array',
                        items: { type: 'object' },
                        description: 'Lijst van geldige HA acties. Elke service-actie MOET het volledige formaat <domein>.<service> in "action" hebben en echte entity_ids in "target.entity_id". Voorbeeld: [{"action":"light.turn_on","target":{"entity_id":"light.lamp_gastentoilet"}}]. Zet NOOIT een tweede automatisering in action[].'
                    },
                    mode: { type: 'string', enum: ['single', 'restart', 'queued', 'parallel'], description: 'Uitvoeringsmodus (standaard single).' },
                    one_time: { type: 'boolean', description: 'Zet op true als de regel eenmalig is (bv. "enkel voor vanavond"): Butler voegt dan automatisch een veilige zelf-uitschakeling (automation.turn_off op {{ this.entity_id }}) toe.' },
                    expires_at: { type: 'string', description: 'Optioneel ISO-8601 tijdstip waarop een eenmalige regel vervalt (bv. "2026-12-13T05:00:00+01:00").' },
                    save_immediately: { type: 'boolean', description: 'Standaard true: slaat direct live op in Home Assistant en verifieert HTTP 200. Zet alleen op false als de gebruiker expliciet enkel een concept/voorstel vroeg.' }
                },
                required: ['alias', 'trigger', 'action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'manage_core_memory',
            description: 'Beheert het langetermijngeheugen over voorkeuren, gewoontes en feiten van de gebruiker.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['get', 'save', 'delete'], description: 'Lezen, opslaan of verwijderen.' },
                    content: { type: 'string', description: 'Het op te slaan feit of de voorkeur.' },
                    memory_id: { type: 'string', description: 'ID of trefwoord om te verwijderen.' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'get_navigation_eta',
            description: 'Berekent echte wegafstand en reistijd via OSRM wegennet-routing (auto, fiets, te voet) inclusief aankomsttijd. Kan met start_navigation=true direct turn-by-turn navigatie starten in Google Maps óf Waze (via exacte coördinaten of adres).',
            parameters: {
                type: 'object',
                properties: {
                    destination: { type: 'string', description: 'Bestemming (adres, stad of POI).' },
                    origin: { type: 'string', description: 'Optioneel vertrekpunt (indien leeg wordt de live GPS-locatie gebruikt).' },
                    mode: { type: 'string', enum: ['driving', 'walking', 'bicycling'], description: 'Vervoersmiddel (standaard driving).' },
                    start_navigation: { type: 'boolean', description: 'Zet op true als de gebruiker expliciet vraagt om direct te navigeren / Google Maps of Waze te starten.' },
                    navigation_app: { type: 'string', enum: ['google_maps', 'waze'], description: 'Welke navigatie-app starten bij start_navigation=true: "waze" als de gebruiker om Waze vraagt, anders standaard "google_maps".' }
                },
                required: ['destination']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'set_timer_or_alarm',
            description: 'Stelt een wekker (ook herhalend op specifieke dagen zoals werkdagen!) of afteltimer in op de telefoon van de gebruiker.',
            parameters: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: ['timer', 'alarm'], description: 'timer of alarm.' },
                    duration_seconds: { type: 'number', description: 'Aantal seconden (voor timer, bv. 600 voor 10 minuten).' },
                    hour: { type: 'number', description: 'Uur 0-23 (voor alarm).' },
                    minute: { type: 'number', description: 'Minuut 0-59 (voor alarm).' },
                    days: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Optionele herhaaldagen voor een wekker: bv. ["ma","di","wo","do","vr"] voor werkdagen, ["za","zo"] voor weekend, of Android-dagnummers (1=zo, 2=ma, 3=di, 4=wo, 5=do, 6=vr, 7=za).'
                    },
                    label: { type: 'string', description: 'Optioneel label of bericht.' }
                },
                required: ['kind']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'create_graph',
            description: 'Universele SOTA Grafieken-Engine: maakt en opent ELK soort interactieve grafiek in Butler! Ondersteunt 22+ grafiektypes (line, area, stacked_area, stepline, bar, stacked_bar, horizontal_bar, mixed/combo, pie, donut, polarArea, radar, radialBar, treemap, scatter, bubble, heatmap, rangeArea, rangeBar/Gantt-tijdlijn, candlestick, boxPlot, gauge) én 7 databronnen: (1) "history" = HA-historie (incl. live 1s hoge resolutie voor 5m/15m/30m), (2) "statistics" = HA lange-termijn recorderstatistieken tot 365d (5minute/hour/day/week/month), (3) "attribute" = HA tijdreeks-attributen (bv. uurprijzen vandaag+morgen), (4) "weather" = live lokaal buitenweer via Open-Meteo, (5) "snapshot" = live actuele waarden van meerdere HA-entiteiten vergeleken in pie/donut/horizontal_bar/radar/radialBar/treemap, (6) "state_timeline" = HA aan/uit-statussen als Gantt/tijdlijn (rangeBar), en (7) "static" = VRIJE/EIGEN datasets zonder HA-sensoren (uit PDF, Sheets, webzoekopdrachten, berekeningen of getallen van de gebruiker!). Ondersteunt ook aggregaties (hourly/daily/weekly/monthly/hour_of_day/day_of_week/heatmap_hour_weekday/boxplot_daily/range_daily), moving_average, cumulative, trendlijn, cross-entity scatter correlatie (correlation_x met Pearson r), dubbele Y-as en drempellijnen/zones (annotations).',
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'Titel van de grafiek.' },
                    subtitle: { type: 'string', description: 'Optionele korte subtitel of toelichting.' },
                    chart_type: {
                        type: 'string',
                        enum: ['line', 'area', 'stacked_area', 'stepline', 'bar', 'stacked_bar', 'horizontal_bar', 'mixed', 'pie', 'donut', 'polarArea', 'radar', 'radialBar', 'treemap', 'scatter', 'bubble', 'heatmap', 'rangeArea', 'rangeBar', 'candlestick', 'boxPlot', 'gauge'],
                        description: 'Elk gewenst grafiektype: line, area, stacked_area, stepline, bar, stacked_bar, horizontal_bar, mixed (combo met per-reeks series_type), pie, donut, polarArea, radar, radialBar, treemap, scatter (ook met correlation_x + trendlijn), bubble, heatmap (ook 7×24 uur×weekdag automatisch uit HA-historie!), rangeArea (min-max band), rangeBar (Gantt/tijdlijn van aan/uit-statussen!), candlestick (OHLC), boxPlot (kwartielen), gauge (live 1s ronde teller). Voor Sankey/Waterfall/Funnel/maatwerk gebruik je create_live_widget.'
                    },
                    categories: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Categorielabels op de X-as of per taartpunt/radar-as bij source="static" (bv. ["Ma", "Di", "Wo"] of ["Huur", "Energie", "Boodschappen"]).'
                    },
                    entity_ids: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Snelle lijst van exacte, bestaande Home Assistant entity_ids. Bij pie/donut/horizontal_bar/radar/radialBar/treemap worden automatisch hun actuele live waarden ("snapshot") geplot; bij rangeBar automatisch hun aan/uit-tijdlijn ("state_timeline"); anders historische tijdreeksen ("history").'
                    },
                    series: {
                        type: 'array',
                        description: 'Declaratieve reeksdefinities. Je mag HA-sensoren, lange-termijn statistieken, lokaal buitenweer, live snapshots, aan/uit-tijdlijnen én statische datasets (values/points) vrij gebruiken en combineren!',
                        items: {
                            type: 'object',
                            properties: {
                                entity_id: { type: 'string', description: 'Exacte HA entity_id (nodig bij history/statistics/attribute/snapshot/state_timeline; NIET nodig bij source="weather" of source="static").' },
                                label: { type: 'string', description: 'Leesbare naam van deze reeks in de legende.' },
                                source: {
                                    type: 'string',
                                    enum: ['history', 'statistics', 'attribute', 'weather', 'snapshot', 'state_timeline', 'static'],
                                    description: '"history"=HA historie, "statistics"=HA lange-termijn statistieken (tot 365d), "attribute"=HA tijdreeks-attribuut, "weather"=Open-Meteo buitenweer, "snapshot"=actuele live waarde voor vergelijking (pie/donut/bar/radar/treemap), "state_timeline"=HA aan/uit-tijdlijn (rangeBar), "static"=vrije eigen data via values of points.'
                                },
                                series_type: {
                                    type: 'string',
                                    enum: ['line', 'area', 'column', 'scatter'],
                                    description: 'Alleen bij chart_type="mixed": type van deze specifieke reeks (bv. neerslag als "column" + temperatuur als "line").'
                                },
                                values: {
                                    type: 'array',
                                    items: { type: 'number' },
                                    description: 'Bij source="static": lijst met numerieke waarden overeenkomend met "categories" (voor bar, stacked_bar, horizontal_bar, pie, donut, polarArea, radar, radialBar, treemap, line, area, heatmap).'
                                },
                                points: {
                                    type: 'array',
                                    description: 'Bij source="static": flexibele datapunten — {x, y} voor line/bar/scatter/treemap/heatmap, {x, y, z} voor bubble, {x, y: [low, high]} voor rangeArea/rangeBar (ISO-datums of ms bij Gantt), {x, y: [open, high, low, close]} voor candlestick, {x, y: [min, q1, med, q3, max]} voor boxPlot.',
                                    items: { type: 'object' }
                                },
                                stat_period: {
                                    type: 'string',
                                    enum: ['5minute', 'hour', 'day', 'week', 'month'],
                                    description: 'Bij source="statistics": interval van HA lange-termijn statistieken.'
                                },
                                stat_type: {
                                    type: 'string',
                                    enum: ['mean', 'min', 'max', 'sum', 'state', 'change'],
                                    description: 'Bij source="statistics": welke statistiek ("mean" voor temp/W, "change" voor kWh/gas/water verbruik per dag/maand, "sum" voor cumulatief).'
                                },
                                active_states: {
                                    type: 'array',
                                    items: { type: 'string' },
                                    description: 'Optioneel bij source="state_timeline": welke statussen als "actief" tellen (standaard on/home/open/heating/running/playing/charging).'
                                },
                                weather_metric: {
                                    type: 'string',
                                    enum: ['temperature_2m', 'relative_humidity_2m', 'dew_point_2m', 'apparent_temperature', 'precipitation', 'precipitation_probability', 'wind_speed_10m', 'cloud_cover', 'surface_pressure', 'shortwave_radiation'],
                                    description: 'Bij source="weather": lokale buitenweer-grootheid.'
                                },
                                location_name: { type: 'string', description: 'Optioneel bij source="weather": plaatsnaam.' },
                                latitude: { type: 'number', description: 'Optioneel bij source="weather": breedtegraad.' },
                                longitude: { type: 'number', description: 'Optioneel bij source="weather": lengtegraad.' },
                                include_forecast: { type: 'boolean', description: 'Bij source="weather": true om ook de komende weersvoorspelling te tonen.' },
                                attribute_paths: { type: 'array', items: { type: 'string' }, description: 'Bij source="attribute": exacte attribuutnamen.' },
                                time_key: { type: 'string', description: 'Optioneel bij source="attribute": tijdstempel-veld.' },
                                value_key: { type: 'string', description: 'Optioneel bij source="attribute": waarde-veld.' },
                                formula: { type: 'string', description: 'Veilige wiskundige formule (x, hour, minute, day, is_weekend, month, min/max/abs/round/sqrt/log/pow).' },
                                moving_average: { type: 'number', description: 'Optioneel voortschrijdend gemiddelde over N punten (bv. 12).' },
                                cumulative: { type: 'boolean', description: 'Zet op true voor cumulatieve som over tijd.' },
                                unit: { type: 'string', description: 'Eenheid voor as en tooltip (bv. "°C", "%", "€/kWh", "W", "kWh", "€").' },
                                decimals: { type: 'number', description: 'Aantal decimalen.' },
                                color: { type: 'string', description: 'Hex-kleur (bv. "#6366f1", "#10b981", "#f59e0b").' },
                                yAxis: { type: 'string', enum: ['left', 'right'], description: 'Y-as links of rechts voor dubbele schaal.' }
                            }
                        }
                    },
                    period: { type: 'string', enum: ['5m', '15m', '30m', '1h', '6h', '12h', '24h', '48h', '7d', '14d', '30d', '60d', '90d', '180d', '365d', '1y'], description: 'Tijdsperiode (standaard 24h; gebruik 7d/30d/90d/365d voor lange-termijn statistieken of heatmaps).' },
                    aggregate: {
                        type: 'string',
                        enum: ['none', 'hourly', 'daily', 'weekly', 'monthly', 'hour_of_day', 'day_of_week', 'heatmap_hour_weekday', 'boxplot_daily', 'range_daily'],
                        description: 'Automatische tijdsaggregatie of profielgroepering (bv. "daily" voor verbruik per dag, "hour_of_day" voor 24-uurs profiel, "heatmap_hour_weekday" voor 7×24 warmtekaart, "boxplot_daily" voor dagelijkse spreiding, "range_daily" voor min-max band).'
                    },
                    agg_fn: { type: 'string', enum: ['avg', 'sum', 'min', 'max', 'delta', 'count'], description: 'Aggregatiefunctie (standaard "avg"; gebruik "delta" voor tellerstanden zoals kWh/gas, "sum" voor verbruik, "max" voor pieken).' },
                    sort: { type: 'string', enum: ['none', 'asc', 'desc'], description: 'Sorteer categorieën oplopend of aflopend (ideaal voor horizontal_bar, pie, donut, treemap).' },
                    top_n: { type: 'number', description: 'Beperk categorieën tot de top N (overige worden bij pie/donut/treemap samengevoegd als "Overig").' },
                    show_trendline: { type: 'boolean', description: 'Tekent automatisch een lineaire regressie-trendlijn (met Pearson r bij scatter).' },
                    correlation_x: {
                        type: 'object',
                        description: 'Alleen bij chart_type="scatter": zet automatisch een HA-sensor of buitenweer-metriek op de X-as tegenover series[0] op de Y-as (inclusief Pearson r & trendlijn)!',
                        properties: {
                            source: { type: 'string', enum: ['history', 'weather'] },
                            entity_id: { type: 'string' },
                            weather_metric: { type: 'string' },
                            label: { type: 'string' },
                            unit: { type: 'string' }
                        }
                    },
                    annotations: {
                        type: 'object',
                        description: 'Optionele drempellijnen en gekleurde zones op de grafiek.',
                        properties: {
                            y_lines: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        value: { type: 'number' },
                                        label: { type: 'string' },
                                        color: { type: 'string' },
                                        dashed: { type: 'boolean' }
                                    }
                                }
                            },
                            y_bands: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        from: { type: 'number' },
                                        to: { type: 'number' },
                                        label: { type: 'string' },
                                        color: { type: 'string' }
                                    }
                                }
                            },
                            x_lines: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        value: { type: 'string' },
                                        label: { type: 'string' },
                                        color: { type: 'string' }
                                    }
                                }
                            }
                        }
                    },
                    x_label: { type: 'string', description: 'Optionele titel voor de X-as.' },
                    y_label: { type: 'string', description: 'Optionele titel voor de Y-as.' },
                    stacked: { type: 'boolean', description: 'Stapel meerdere reeksen op elkaar.' },
                    show_data_labels: { type: 'boolean', description: 'Toon directe getalwaarden op de grafiek.' },
                    high_resolution: { type: 'boolean', description: 'Zet op true voor 1-seconde hoge resolutie met live WebSocket-streaming (5m/15m/30m).' },
                    gauge_min: { type: 'number', description: 'Alleen bij chart_type="gauge": minimumwaarde (standaard 0).' },
                    gauge_max: { type: 'number', description: 'Alleen bij chart_type="gauge": maximumwaarde.' }
                },
                required: ['title']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'create_live_widget',
            description: 'Laat jou (Butler) ZELF elke denkbare maatwerk-visualisatie of live dashboard-widget bouwen in HTML + inline SVG/Canvas + CSS + JS in een veilige sandbox (max 60KB). Werkt ZOWEL met live 1-seconde Home Assistant data (via entity_ids + window.onButlerData) ALS zonder HA-sensoren met vrije data (via dataset -> window.BUTLER_DATA)! Ideaal voor geavanceerde visualisaties buiten standaard grafieken: Sankey energie-flow diagrammen, Waterfall-grafieken, Funnel-charts, Sunbursts, 3-fase vermogensmeters, interactieve plattegronden, vergelijkingskaarten of cockpit-meters.',
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'Titel van de visualisatie of live widget.' },
                    entity_ids: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Optioneel: lijst van bestaande Home Assistant entity_ids die live (1s WebSocket) worden gestreamd naar window.onButlerData(). Mag leeg zijn bij puur statische visualisaties (Sankey/Waterfall/Funnel/PDF-data).'
                    },
                    dataset: {
                        type: 'object',
                        description: 'Optioneel: gestructureerde JSON-data die direct beschikbaar is in de widget als window.BUTLER_DATA (en meta.data in window.onButlerData).'
                    },
                    html: {
                        type: 'string',
                        description: 'Zelfstandige dark-mode HTML + <style> + SVG/Canvas + <script> (max 60KB, GEEN fetch/WebSocket/externe URLs). Gebruik window.BUTLER_DATA voor statische data en/of window.onButlerData(function(entities, meta) { ... }) voor live HA-sensoren!'
                    },
                    height: { type: 'number', description: 'Hoogte in pixels (180 tot 640, standaard 320).' }
                },
                required: ['title', 'html']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'manage_graphs',
            description: 'Beheert bestaande grafieken en widgets op de Grafieken-pagina: lijst opvragen ("list"), de vorige staat 1-op-1 herstellen via de automatische snapshot-geschiedenis ("undo"), één bestaande grafiek aanpassen ("update"), één specifieke grafiek verwijderen ("delete", vereist graph_id of title_match) of een veilige bevestigingskaart klaarzetten om alle grafieken te wissen ("propose_clear_all" — wist NOOIT direct zonder gebruikersbevestiging!).',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['list', 'undo', 'update', 'delete', 'propose_clear_all'],
                        description: 'Actie: "list" toont alle huidige grafieken + IDs + aantal undo-snapshots; "undo" herstelt de vorige grafieken-snapshot exact; "update" past één grafiek aan; "delete" verwijdert één specifieke grafiek (met automatische backup); "propose_clear_all" toont een bevestigingskaart aan de gebruiker (wist NIET direct!).'
                    },
                    graph_id: { type: 'string', description: 'Exacte ID van de grafiek (uit action="list") voor update/delete.' },
                    title_match: { type: 'string', description: 'Optioneel alternatief voor graph_id: deel van de titel om de grafiek op te zoeken.' },
                    updates: {
                        type: 'object',
                        description: 'Alleen bij action="update": velden om aan te passen (title, subtitle, chart_type, period, aggregate, agg_fn, sort, top_n, show_trendline, stacked, show_data_labels, high_resolution, x_label, y_label, gauge_min, gauge_max, annotations).'
                    }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'query_ha_data_batch',
            description: 'Krachtige batch-analysetool voor Home Assistant data (ideaal vóór of tijdens het bouwen van grafieken en data-analyses!): (1) mode="snapshot_group" filtert en sorteert alle actuele HA-sensoren op device_class (bv. battery, power, energy, temperature, humidity), domein, kamer of naam + geeft som/gem/min/max terug; (2) mode="multi_history" berekent statistieken (min/max/avg/median/delta + optionele uur-/dagbuckets) voor tot 8 entiteiten tegelijk; (3) mode="long_term_stats" haalt HA lange-termijn recorderstatistieken op tot 365 dagen (hour/day/week/month).',
            parameters: {
                type: 'object',
                properties: {
                    mode: {
                        type: 'string',
                        enum: ['snapshot_group', 'multi_history', 'long_term_stats'],
                        description: 'snapshot_group = actuele vergelijking/ranking van groepen sensoren; multi_history = historie & buckets van meerdere entiteiten; long_term_stats = lange-termijn statistieken tot 365d.'
                    },
                    domain: { type: 'string', description: 'Bij snapshot_group: optioneel HA-domein (bv. "sensor", "climate", "light").' },
                    device_class: { type: 'string', description: 'Bij snapshot_group: optionele device_class (bv. "battery", "power", "energy", "temperature", "humidity", "monetary").' },
                    area_query: { type: 'string', description: 'Bij snapshot_group: optionele kamernaam.' },
                    name_query: { type: 'string', description: 'Bij snapshot_group: optioneel trefwoord in entity_id of naam.' },
                    unit_filter: { type: 'string', description: 'Bij snapshot_group: optionele eenheid (bv. "W", "kWh", "%", "°C").' },
                    sort: { type: 'string', enum: ['asc', 'desc'], description: 'Bij snapshot_group: sorteer oplopend (bv. laagste batterij eerst) of aflopend (hoogste verbruik eerst).' },
                    limit: { type: 'number', description: 'Bij snapshot_group: max aantal entiteiten (standaard 20, max 50).' },
                    entity_ids: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Bij multi_history / long_term_stats: lijst van 1 tot 8 exacte HA entity_ids.'
                    },
                    period: { type: 'string', description: 'Bij multi_history / long_term_stats: periode zoals "24h", "7d", "30d", "90d", "365d".' },
                    bucket: { type: 'string', enum: ['none', 'hourly', 'daily', 'hour_of_day', 'day_of_week'], description: 'Bij multi_history: optionele groepering.' },
                    stat_period: { type: 'string', enum: ['5minute', 'hour', 'day', 'week', 'month'], description: 'Bij long_term_stats: tijdsinterval.' },
                    stat_type: { type: 'string', enum: ['mean', 'min', 'max', 'sum', 'state', 'change'], description: 'Bij long_term_stats: statistiektype.' }
                },
                required: ['mode']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'report_capability_gap',
            description: 'Meld een eerlijke, transparante beperking wanneer je iets NIET kunt uitvoeren (ontbrekende Home Assistant-entiteit, niet-gekoppelde dienst, platformbeperking op dit toestel, ontbrekende permissie, aanhoudende API-fout of niet-bestaande functie). Roep deze tool ALTIJD aan i.p.v. te doen alsof iets gelukt is of een statisch nep-kaartje te tonen!',
            parameters: {
                type: 'object',
                properties: {
                    requested_action: { type: 'string', description: 'Korte omschrijving van wat de gebruiker vroeg.' },
                    reason: { type: 'string', description: 'Eerlijke, concrete reden waarom dit nu niet uitgevoerd kan worden.' },
                    missing_requirement: { type: 'string', description: 'Optioneel: wat er exact ontbreekt (bv. ontbrekende HA-integratie, sensor, permissie of koppeling).' },
                    closest_alternative: { type: 'string', description: 'Optioneel: het beste echte alternatief dat Butler nu wél betrouwbaar kan uitvoeren.' },
                    category: {
                        type: 'string',
                        enum: ['missing_entity', 'platform_limit', 'missing_integration', 'unsupported_feature', 'permission_required', 'api_error'],
                        description: 'Categorie van de beperking.'
                    }
                },
                required: ['requested_action', 'reason']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'run_proactive_worker',
            description: 'Voert direct een proactieve Butler-achtergrondworker uit op aanvraag (ochtendbriefing, patroonanalyse, anomaliedetectie, energieplanning, gewoontes/klimaat/laadsnelheid leren, dagelijkse check).',
            parameters: {
                type: 'object',
                properties: {
                    worker: {
                        type: 'string',
                        enum: ['morning-briefing', 'daily-butler', 'analyze-patterns', 'detect-anomalies', 'energy-scheduler', 'learn-climate', 'learn-energy', 'learn-habits'],
                        description: 'Naam van de uit te voeren proactieve worker.'
                    },
                    extra_params: { type: 'object', description: 'Optionele extra parameters voor de worker.' }
                },
                required: ['worker']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'consult_deep_reasoner',
            description: 'Schakelt een krachtiger redeneermodel in voor complexe taken die dieper denkwerk, hoge precisie of meerstaps-logica vereisen (zoals ingewikkelde Home Assistant-automatiseringen ontwerpen, diepe data-/energie-analyse, programmeren, debugging, financiële/wiskundige berekeningen of strategische planning). Gebruik deze tool NIET voor simpele dagelijkse commando\'s zoals lampen schakelen, weer, timers of korte feiten.',
            parameters: {
                type: 'object',
                properties: {
                    task: {
                        type: 'string',
                        description: 'De volledige, heldere taak of complexe vraag om diep over na te denken.'
                    },
                    context: {
                        type: 'string',
                        description: 'Alle relevante reeds opgehaalde feiten, sensorwaarden, entity_ids, prijzen of voorkeuren.'
                    },
                    depth: {
                        type: 'string',
                        enum: ['medium', 'high'],
                        description: 'medium = Gemini 4 Hydrogen (hoge nauwkeurigheid, analyses, vergelijkingen, advies); high = Gemini 4 Argon (diep redeneren, complexe YAML/automatiseringen, wiskunde, programmeren, debugging).'
                    }
                },
                required: ['task', 'depth']
            }
        }
    }
];

// -------------------------------------------------------------
// 2. Weather Tool (Open-Meteo — preserves hourly & 3-day forecasts!)
// -------------------------------------------------------------
function getWmoDescription(code: number): string {
    const map: Record<number, string> = {
        0: 'Helder', 1: 'Licht bewolkt', 2: 'Gedeeltelijk bewolkt', 3: 'Geheel bewolkt',
        45: 'Mist', 48: 'Aanvriezende mist',
        51: 'Lichte motregen', 53: 'Matige motregen', 55: 'Dichte motregen',
        61: 'Lichte regen', 63: 'Matige regen', 65: 'Zware regen',
        71: 'Lichte sneeuw', 73: 'Matige sneeuw', 75: 'Zware sneeuw',
        80: 'Lichte regenbuien', 81: 'Matige regenbuien', 82: 'Zware regenbuien',
        95: 'Onweer', 96: 'Onweer met lichte hagel', 99: 'Onweer met zware hagel'
    };
    return map[code] || 'Wisselend bewolkt';
}

async function executeWeatherTool(args: any, userLocation?: { lat: number; lon: number } | null): Promise<any> {
    let lat = typeof args.latitude === 'number' ? args.latitude : userLocation?.lat;
    let lon = typeof args.longitude === 'number' ? args.longitude : userLocation?.lon;
    let resolvedLocationName = args.location_name || (userLocation ? 'Huidige locatie' : 'Brussel (standaard)');

    if (args.location_name && (typeof args.latitude !== 'number' || typeof args.longitude !== 'number')) {
        try {
            const geoUrl = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(args.location_name)}&limit=1`;
            const geoRes = await fetchWithTimeout(geoUrl, {}, 8000);
            if (geoRes.ok) {
                const geoData = await geoRes.json();
                if (Array.isArray(geoData) && geoData.length > 0) {
                    lat = parseFloat(geoData[0].lat);
                    lon = parseFloat(geoData[0].lon);
                    resolvedLocationName = geoData[0].display_name.split(',')[0];
                }
            }
        } catch (e) {
            logger.warn('[ClientOrchestrator] Geocoding failed:', e);
        }
    }

    if (typeof lat !== 'number' || typeof lon !== 'number' || isNaN(lat) || isNaN(lon)) {
        lat = 50.8503;
        lon = 4.3517;
    }

    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,rain,showers,snowfall,weather_code,cloud_cover,wind_speed_10m,wind_gusts_10m,dew_point_2m&hourly=temperature_2m,precipitation_probability,precipitation,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max&timezone=auto&forecast_days=3`;

    const res = await fetchWithTimeout(url, {}, 10000);
    if (!res.ok) {
        return { error: `Weer-API fout (${res.status}).` };
    }
    const data = await res.json();
    const cur = data.current || {};
    const daily = data.daily || {};
    const hourly = data.hourly || {};

    // Next 24 hours from current hour
    const nowMs = Date.now();
    const hourlyNext24h: Array<{ time: string; temp_c: number; rain_prob_pct: number; precip_mm: number; condition: string }> = [];
    if (Array.isArray(hourly.time)) {
        for (let i = 0; i < hourly.time.length && hourlyNext24h.length < 24; i++) {
            const tMs = new Date(hourly.time[i]).getTime();
            if (tMs >= nowMs - 3600000) {
                hourlyNext24h.push({
                    time: hourly.time[i].slice(11, 16),
                    temp_c: hourly.temperature_2m?.[i],
                    rain_prob_pct: hourly.precipitation_probability?.[i] ?? 0,
                    precip_mm: hourly.precipitation?.[i] ?? 0,
                    condition: getWmoDescription(hourly.weather_code?.[i] ?? 0)
                });
            }
        }
    }

    const forecastDays: Array<any> = [];
    if (Array.isArray(daily.time)) {
        for (let i = 0; i < daily.time.length; i++) {
            forecastDays.push({
                date: daily.time[i],
                condition: getWmoDescription(daily.weather_code?.[i] ?? 0),
                temp_max_c: daily.temperature_2m_max?.[i],
                temp_min_c: daily.temperature_2m_min?.[i],
                precipitation_sum_mm: daily.precipitation_sum?.[i],
                rain_probability_max_pct: daily.precipitation_probability_max?.[i],
                wind_max_kmh: daily.wind_speed_10m_max?.[i]
            });
        }
    }

    return {
        location: { name: resolvedLocationName, lat, lon },
        current: {
            temperature: cur.temperature_2m,
            temperature_c: cur.temperature_2m,
            feels_like_c: cur.apparent_temperature,
            dew_point: cur.dew_point_2m,
            dew_point_c: cur.dew_point_2m,
            relative_humidity: cur.relative_humidity_2m,
            wind_speed: cur.wind_speed_10m,
            wind_speed_kmh: cur.wind_speed_10m,
            wind_gusts: cur.wind_gusts_10m,
            wind_gusts_kmh: cur.wind_gusts_10m,
            precipitation: cur.precipitation,
            precipitation_mm: cur.precipitation,
            cloud_cover_pct: cur.cloud_cover,
            weather_description: getWmoDescription(cur.weather_code ?? 0),
            condition_nl: getWmoDescription(cur.weather_code ?? 0),
            is_day: cur.is_day === 1
        },
        hourly_next_24h: hourlyNext24h,
        forecast_today: forecastDays[0] || null,
        forecast_3_days: forecastDays
    };
}

// -------------------------------------------------------------
// 3. Home Assistant Device Control Tool (instant WS if connected, else REST)
// -------------------------------------------------------------
async function executeDeviceControl(
    args: any,
    options: { haWebSocket?: any; haUrl?: string; haToken?: string }
): Promise<{ success: boolean; message: string; action: Action }> {
    let domain = (args.domain || '').trim().toLowerCase();
    let service = (args.service || '').trim().toLowerCase();
    const entity_id = (args.entity_id || '').trim();
    const parameters = args.parameters || {};

    // Handle LLM passing "light.turn_on" as service
    if (service.includes('.')) {
        const parts = service.split('.');
        if (!domain) domain = parts[0];
        service = parts[1];
    }
    if (!domain && entity_id.includes('.')) {
        domain = entity_id.split('.')[0];
    }

    const serviceData: Record<string, any> = {
        ...parameters,
        ...(entity_id ? { entity_id } : {})
    };

    const targetLabel = entity_id || `${domain}.${service}`;

    const actionRecord: Action = {
        type: domain || 'homeassistant',
        entity_id: entity_id || undefined,
        service: `${domain}.${service}`,
        data: parameters,
        executedLocally: true
    };

    // Only use WebSocket when ALREADY connected & authenticated (never block 10s on offline WS!)
    if (options.haWebSocket && typeof options.haWebSocket.isConnected === 'function' && options.haWebSocket.isConnected()) {
        try {
            await options.haWebSocket.sendMessage({
                type: 'call_service',
                domain,
                service,
                service_data: serviceData
            }, 6000);
            return {
                success: true,
                message: `Service ${domain}.${service} uitgevoerd op ${targetLabel} via WebSocket.`,
                action: { ...actionRecord, result: 'success' }
            };
        } catch (wsErr: any) {
            logger.warn('[ClientOrchestrator] WS device control failed, falling back to REST:', wsErr?.message);
        }
    }

    if (options.haUrl && options.haToken) {
        try {
            await callHAService(domain, service, serviceData, options.haUrl, options.haToken);
            return {
                success: true,
                message: `Service ${domain}.${service} uitgevoerd op ${targetLabel} via REST.`,
                action: { ...actionRecord, result: 'success' }
            };
        } catch (restErr: any) {
            return {
                success: false,
                message: `Fout bij uitvoeren van ${domain}.${service} op ${targetLabel}: ${restErr?.message || restErr}`,
                action: { ...actionRecord, result: 'error', error_message: restErr?.message }
            };
        }
    }

    return {
        success: false,
        message: 'Geen actieve Home Assistant verbinding beschikbaar.',
        action: { ...actionRecord, result: 'error', error_message: 'No HA connection' }
    };
}

// -------------------------------------------------------------
// 4. Core Memory Tool (connection-scoped localStorage + real Supabase `user_memories` sync)
// -------------------------------------------------------------
const CORE_MEMORY_KEY = 'butler_core_memories_v2';

function getCoreMemoryStorageKey(connectionId?: string): string {
    return connectionId ? `${CORE_MEMORY_KEY}_${connectionId}` : CORE_MEMORY_KEY;
}

function getStoredMemories(connectionId?: string): Array<{ id: string; content: string; created_at: string }> {
    try {
        const key = getCoreMemoryStorageKey(connectionId);
        const raw = localStorage.getItem(key) || (connectionId ? localStorage.getItem(CORE_MEMORY_KEY) : null);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

async function saveMemoryItem(content: string, connectionId?: string) {
    const items = getStoredMemories(connectionId);
    let newItem = { id: `mem_${Date.now()}`, content, created_at: new Date().toISOString() };

    // Sync to real `user_memories` table (columns: connection_id, text, metadata)
    if (connectionId) {
        try {
            const { data, error } = await supabase
                .from('user_memories')
                .insert({
                    connection_id: connectionId,
                    text: content,
                    metadata: { category: 'core_preference' }
                })
                .select('id, created_at')
                .maybeSingle();
            if (error) {
                logger.warn('[ClientOrchestrator] Supabase user_memories sync error:', error.message);
            } else if (data?.id) {
                newItem = { id: data.id, content, created_at: data.created_at || newItem.created_at };
            }
        } catch { }
    }

    items.push(newItem);
    try {
        localStorage.setItem(getCoreMemoryStorageKey(connectionId), JSON.stringify(items.slice(-50)));
    } catch { }
    return newItem;
}

async function deleteMemoryItem(idOrKeyword: string, connectionId?: string): Promise<boolean> {
    const items = getStoredMemories(connectionId);
    const trimmed = (idOrKeyword || '').trim();
    const lower = trimmed.toLowerCase();
    if (!lower) return false;
    const filtered = items.filter(m => m.id !== trimmed && !m.content.toLowerCase().includes(lower));
    try {
        localStorage.setItem(getCoreMemoryStorageKey(connectionId), JSON.stringify(filtered));
    } catch { }

    let deletedInDb = false;
    if (connectionId) {
        try {
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
            if (isUuid) {
                const { error } = await supabase
                    .from('user_memories')
                    .delete()
                    .eq('connection_id', connectionId)
                    .eq('id', trimmed);
                if (!error) deletedInDb = true;
            } else {
                const safePattern = lower.replace(/[%_]/g, '');
                if (safePattern.length >= 2) {
                    const { error } = await supabase
                        .from('user_memories')
                        .delete()
                        .eq('connection_id', connectionId)
                        .ilike('text', `%${safePattern}%`);
                    if (!error) deletedInDb = true;
                }
            }
        } catch { }
    }

    return filtered.length < items.length || deletedInDb;
}

async function executeCoreMemoryTool(args: any, connectionId?: string): Promise<any> {
    if (args.action === 'get') {
        const localMems = getStoredMemories(connectionId);
        if (connectionId) {
            try {
                const { data } = await supabase
                    .from('user_memories')
                    .select('id, text, created_at')
                    .eq('connection_id', connectionId)
                    .order('created_at', { ascending: false })
                    .limit(30);
                if (Array.isArray(data) && data.length > 0) {
                    const mappedDb = data.map((d: any) => ({
                        id: d.id,
                        content: d.text,
                        created_at: d.created_at
                    }));
                    const seen = new Set(localMems.map(m => m.content));
                    const merged = [...localMems, ...mappedDb.filter(d => !seen.has(d.content))];
                    return { memories: merged };
                }
            } catch { }
        }
        return { memories: localMems };
    }
    if (args.action === 'save' && args.content) {
        const saved = await saveMemoryItem(args.content, connectionId);
        return { status: 'saved', memory: saved };
    }
    if (args.action === 'delete' && args.memory_id) {
        const deleted = await deleteMemoryItem(args.memory_id, connectionId);
        return { status: deleted ? 'deleted' : 'not_found' };
    }
    return { error: 'Ongeldige geheugenactie.' };
}

// -------------------------------------------------------------
// 5. Navigation & ETA Tool (mode-aware speeds + honest geocode failure)
// -------------------------------------------------------------
function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function geocodePlace(query: string): Promise<{ lat: number; lon: number; displayName: string } | null> {
    try {
        const geoUrl = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&limit=1`;
        const geoRes = await fetchWithTimeout(geoUrl, {}, 8000);
        if (!geoRes.ok) return null;
        const geoData = await geoRes.json();
        if (Array.isArray(geoData) && geoData.length > 0) {
            return {
                lat: parseFloat(geoData[0].lat),
                lon: parseFloat(geoData[0].lon),
                displayName: geoData[0].display_name
            };
        }
    } catch (e: any) {
        logger.warn('[ClientOrchestrator] Geocode error:', e?.message);
    }
    return null;
}

async function executeNavigationTool(args: any, userLocation?: { lat: number; lon: number } | null): Promise<any> {
    const dest = (args.destination || '').trim();
    if (!dest) return { error: 'Geen bestemming opgegeven.' };

    const mode: 'driving' | 'walking' | 'bicycling' =
        ['driving', 'walking', 'bicycling'].includes(args.mode) ? args.mode : 'driving';
    const navApp: 'google_maps' | 'waze' =
        String(args.navigation_app || '').toLowerCase() === 'waze' ? 'waze' : 'google_maps';

    const customOrigin = (args.origin || '').trim();
    const mapsUrl = customOrigin
        ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(customOrigin)}&destination=${encodeURIComponent(dest)}&travelmode=${mode}`
        : `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=${mode}`;

    let originLat = userLocation?.lat ?? 50.8503;
    let originLon = userLocation?.lon ?? 4.3517;
    let originLabel = userLocation ? 'Huidige locatie' : 'Brussel (standaard)';
    let usedFallbackOrigin = !userLocation;

    if (customOrigin) {
        const origGeo = await geocodePlace(customOrigin);
        if (origGeo) {
            originLat = origGeo.lat;
            originLon = origGeo.lon;
            originLabel = origGeo.displayName;
            usedFallbackOrigin = false;
        }
    }

    // Geocode destination FIRST so Waze receives exact ll=<lat>,<lon>&navigate=yes (starts route immediately without search screen!)
    const destGeo = await geocodePlace(dest);

    let navigationLaunched = false;
    let launchedNavUrl = mapsUrl;
    if (args.start_navigation === true) {
        const navRes: any = await openTurnByTurnNavigation(
            dest,
            mode,
            navApp,
            destGeo ? { lat: destGeo.lat, lon: destGeo.lon } : null
        );
        navigationLaunched = !!navRes.success;
        if (navRes?.waze_url) launchedNavUrl = navRes.waze_url;
        else if (navRes?.maps_url) launchedNavUrl = navRes.maps_url;
    }

    if (!destGeo) {
        return {
            found: false,
            navigation_app: navApp,
            navigation_launched: navigationLaunched,
            error: `Bestemming "${dest}" niet gevonden via OpenStreetMap geocoding.`,
            url: launchedNavUrl,
            maps_url: mapsUrl
        };
    }

    // Real road routing via OSRM (zero API key, exact road distance & driving/bike/foot duration)
    let distanceKm: number | null = null;
    let durationMin: number | null = null;
    let routingEngine = 'OSRM (echte wegennet-route)';

    try {
        const osrmProfile = mode === 'walking' ? 'foot' : mode === 'bicycling' ? 'bike' : 'driving';
        const osrmUrl = `https://router.project-osrm.org/route/v1/${osrmProfile}/${originLon},${originLat};${destGeo.lon},${destGeo.lat}?overview=false`;
        const osrmRes = await fetchWithTimeout(osrmUrl, {}, 9000);
        if (osrmRes.ok) {
            const osrmData = await osrmRes.json();
            const route = osrmData?.routes?.[0];
            if (route && Number.isFinite(route.distance) && Number.isFinite(route.duration)) {
                distanceKm = Number((route.distance / 1000).toFixed(1));
                durationMin = Math.max(1, Math.round(route.duration / 60));
            }
        }
    } catch (e: any) {
        logger.warn('[ClientOrchestrator] OSRM routing fallback triggered:', e?.message);
    }

    // Graceful Haversine fallback if OSRM is temporarily unreachable
    if (distanceKm === null || durationMin === null) {
        const straightKm = haversineKm(originLat, originLon, destGeo.lat, destGeo.lon);
        const roadKm = straightKm * 1.28;
        const speedKmh = mode === 'walking' ? 5 : mode === 'bicycling' ? 16 : 60;
        distanceKm = Number(roadKm.toFixed(1));
        durationMin = Math.max(1, Math.round((roadKm / speedKmh) * 60));
        routingEngine = 'Schatting (fallback)';
    }

    const etaDate = new Date(Date.now() + durationMin * 60 * 1000);
    const etaTime = etaDate.toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' });

    return {
        found: true,
        routing_engine: routingEngine,
        origin: originLabel,
        destination: destGeo.displayName,
        mode,
        navigation_app: navApp,
        used_fallback_origin: usedFallbackOrigin,
        distance_km: distanceKm,
        duration_minutes: durationMin,
        eta_arrival_time: etaTime,
        navigation_launched: navigationLaunched,
        url: launchedNavUrl,
        maps_url: mapsUrl
    };
}

// -------------------------------------------------------------
// 6. Energy Prices Tool (HA sensors + local timezone + EnergyZero API)
// -------------------------------------------------------------
function getLocalDateBoundsIso(daysOffset = 0): { fromIso: string; tillIso: string } {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() + daysOffset);
    const end = new Date(start);
    end.setHours(23, 59, 59, 999);
    return { fromIso: start.toISOString(), tillIso: end.toISOString() };
}

async function fetchEnergyZeroPrices(daysOffset: number, isGas: boolean): Promise<Array<{ hour: string; price: number }>> {
    try {
        const { fromIso, tillIso } = getLocalDateBoundsIso(daysOffset);
        // EnergyZero usageType: 1 = electricity, 3 = gas
        const usageType = isGas ? 3 : 1;
        const url = `https://api.energyzero.nl/v1/energyprices?fromDate=${encodeURIComponent(fromIso)}&tillDate=${encodeURIComponent(tillIso)}&interval=4&usageType=${usageType}&inclBtw=true`;
        const res = await fetchWithTimeout(url, {}, 8000);
        if (!res.ok) return [];
        const data = await res.json();
        if (!Array.isArray(data?.Prices)) return [];
        return data.Prices
            .map((p: any) => {
                const num = Number(p?.price);
                const d = new Date(p?.readingDate);
                if (!Number.isFinite(num) || isNaN(d.getTime())) return null;
                return {
                    hour: `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`,
                    price: Number(num.toFixed(4))
                };
            })
            .filter(Boolean) as Array<{ hour: string; price: number }>;
    } catch {
        return [];
    }
}

async function executeEnergyPricesTool(
    args: any,
    options: { devices?: HADevice[]; haUrl?: string; haToken?: string }
): Promise<any> {
    let allStates: any[] = options.devices || [];

    if (allStates.length === 0 && options.haUrl && options.haToken) {
        try {
            const res = await fetchWithTimeout(buildHAUrl('/api/states', options.haUrl), {
                headers: { Authorization: `Bearer ${sanitizeHAToken(options.haToken)}`, 'Content-Type': 'application/json' }
            });
            if (res.ok) {
                const fetched = await res.json();
                if (Array.isArray(fetched)) allStates = fetched;
            }
        } catch { }
    }

    const isGasQuery = args.energy_type === 'gas' || /gas|gasprijs|kuub|m³|m3/i.test(args.device_or_sensor || '');
    let priceSensor: any = null;
    let detectedProvider = 'Home Assistant';

    if (args.device_or_sensor) {
        priceSensor = allStates.find(s => s.entity_id === args.device_or_sensor);
    }

    const candidates = allStates.length > 0
        ? allStates.filter(s => {
            const id = (s.entity_id || '').toLowerCase();
            const fn = (s.attributes?.friendly_name || '').toLowerCase();
            const uom = (s.attributes?.unit_of_measurement || '').toLowerCase();

            if (!isGasQuery) {
                if (id.includes('gas') || fn.includes('gas') || uom.includes('m³') || uom.includes('m3')) return false;
            } else {
                if (!id.includes('gas') && !fn.includes('gas') && !uom.includes('m³') && !uom.includes('m3')) return false;
            }

            // Require actual energy price indicator (do NOT match arbitrary sensors just because they have attributes.today!)
            const hasPriceKeyword =
                id.includes('nordpool') || id.includes('entsoe') || id.includes('epex') ||
                id.includes('tibber') || id.includes('frank_energie') || id.includes('energyzero') ||
                id.includes('amber') || id.includes('stroomprijs') || id.includes('spotprijs') ||
                id.includes('electricity_price') || id.includes('gasprijs') ||
                fn.includes('stroomprijs') || fn.includes('gasprijs') || fn.includes('spotprijs') || fn.includes('nordpool');

            const hasPriceUnit =
                (uom.includes('€') || uom.includes('eur') || uom.includes('ct')) &&
                (uom.includes('kwh') || uom.includes('mwh') || uom.includes('m³') || uom.includes('m3'));

            return hasPriceKeyword || hasPriceUnit;
        })
        : [];

    if (!priceSensor && candidates.length > 0) {
        if (!isGasQuery) {
            priceSensor =
                candidates.find(s => s.entity_id.includes('energyzero') && (s.entity_id.includes('energy') || s.entity_id.includes('current_hour_price'))) ||
                candidates.find(s => s.entity_id.includes('nordpool')) ||
                candidates.find(s => s.entity_id.includes('entsoe')) ||
                candidates.find(s => s.entity_id.includes('epex')) ||
                candidates.find(s => s.entity_id.includes('tibber')) ||
                candidates.find(s => s.entity_id.includes('frank_energie')) ||
                candidates.find(s => s.entity_id.includes('price') || s.entity_id.includes('prijs')) ||
                candidates[0];
        } else {
            priceSensor =
                candidates.find(s => s.entity_id.includes('energyzero') && s.entity_id.includes('gas')) ||
                candidates.find(s => s.entity_id.includes('gas')) ||
                candidates[0];
        }
    }

    if (priceSensor) {
        const eid = priceSensor.entity_id.toLowerCase();
        if (eid.includes('nordpool')) detectedProvider = 'Nordpool';
        else if (eid.includes('entsoe')) detectedProvider = 'ENTSO-E';
        else if (eid.includes('epex')) detectedProvider = 'EPEX Spot';
        else if (eid.includes('tibber')) detectedProvider = 'Tibber';
        else if (eid.includes('frank_energie')) detectedProvider = 'Frank Energie';
        else if (eid.includes('energyzero')) detectedProvider = 'EnergyZero';
    }

    const availablePriceSensors = candidates.slice(0, 15).map(s => ({
        entity_id: s.entity_id,
        friendly_name: s.attributes?.friendly_name || s.entity_id,
        state: s.state,
        unit: s.attributes?.unit_of_measurement || null,
        time_series_attributes: listTimeSeriesAttributeKeys(s.attributes)
    }));

    const parseNumericPrice = (raw: any): number => {
        const val = typeof raw === 'number' ? raw : Number(raw);
        return Number.isFinite(val) ? val : NaN;
    };

    const currentHour = new Date().getHours();

    if (priceSensor) {
        const unit = priceSensor.attributes?.unit_of_measurement || (isGasQuery ? '€/m³' : '€/kWh');
        const currentPrice = parseNumericPrice(priceSensor.state);
        let hourly: Array<{ hour: string; price: number }> = [];

        if (Array.isArray(priceSensor.attributes?.prices)) {
            priceSensor.attributes.prices.forEach((item: any, idx: number) => {
                const val = parseNumericPrice(typeof item === 'object' ? (item?.price ?? item?.value) : item);
                const timeStr = item?.readingDate || item?.time || item?.start || item?.timestamp || item?.from;
                let hourLabel = '';
                if (timeStr) {
                    const d = new Date(timeStr);
                    if (!isNaN(d.getTime())) {
                        hourLabel = `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
                    }
                }
                if (!hourLabel) hourLabel = `${idx.toString().padStart(2, '0')}:00`;
                if (Number.isFinite(val)) hourly.push({ hour: hourLabel, price: Number(val.toFixed(4)) });
            });
        } else if (priceSensor.attributes?.prices && typeof priceSensor.attributes.prices === 'object') {
            Object.entries(priceSensor.attributes.prices).forEach(([ts, p]: [string, any]) => {
                const val = parseNumericPrice(typeof p === 'object' ? (p?.price ?? p?.value) : p);
                const d = new Date(ts);
                const hourLabel = !isNaN(d.getTime())
                    ? `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`
                    : ts;
                if (Number.isFinite(val)) hourly.push({ hour: hourLabel, price: Number(val.toFixed(4)) });
            });
        } else if (Array.isArray(priceSensor.attributes?.today)) {
            priceSensor.attributes.today.forEach((p: any, idx: number) => {
                const val = parseNumericPrice(p);
                if (Number.isFinite(val)) hourly.push({ hour: `${idx.toString().padStart(2, '0')}:00`, price: Number(val.toFixed(4)) });
            });
        } else if (Array.isArray(priceSensor.attributes?.raw_today)) {
            priceSensor.attributes.raw_today.forEach((item: any, idx: number) => {
                const d = item?.start ? new Date(item.start) : null;
                const label = d && !isNaN(d.getTime())
                    ? `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`
                    : `${idx.toString().padStart(2, '0')}:00`;
                const val = parseNumericPrice(item?.value ?? item?.price);
                if (Number.isFinite(val)) hourly.push({ hour: label, price: Number(val.toFixed(4)) });
            });
        }

        let tomorrowHourly: Array<{ hour: string; price: number }> = [];
        if (Array.isArray(priceSensor.attributes?.tomorrow)) {
            priceSensor.attributes.tomorrow.forEach((p: any, idx: number) => {
                const val = parseNumericPrice(p);
                if (Number.isFinite(val)) tomorrowHourly.push({ hour: `${idx.toString().padStart(2, '0')}:00`, price: Number(val.toFixed(4)) });
            });
        }

        if (hourly.length === 0) {
            hourly = await fetchEnergyZeroPrices(0, isGasQuery);
        }
        if (tomorrowHourly.length === 0 && !isGasQuery) {
            tomorrowHourly = await fetchEnergyZeroPrices(1, false);
        }

        const currentSlot = hourly.find(h => parseInt(h.hour.split(':')[0], 10) === currentHour);
        const effectiveCurrentPrice = Number.isFinite(currentPrice)
            ? currentPrice
            : (currentSlot?.price ?? parseNumericPrice(priceSensor.attributes?.current_price) ?? 0);

        const average = typeof priceSensor.attributes?.average === 'number'
            ? priceSensor.attributes.average
            : (hourly.length > 0 ? Number((hourly.reduce((s, h) => s + h.price, 0) / hourly.length).toFixed(4)) : undefined);

        const sorted = [...hourly].sort((a, b) => a.price - b.price);
        const upcomingPrices = hourly.filter(h => parseInt(h.hour.split(':')[0], 10) >= currentHour);
        if (upcomingPrices.length < 12 && tomorrowHourly.length > 0) {
            tomorrowHourly.slice(0, 12 - upcomingPrices.length).forEach(h => {
                upcomingPrices.push({ hour: `Morgen ${h.hour}`, price: h.price });
            });
        }

        return {
            source: `Home Assistant (${priceSensor.entity_id}) - ${detectedProvider}`,
            entity_id: priceSensor.entity_id,
            energy_type: isGasQuery ? 'gas' : 'electricity',
            friendly_name: priceSensor.attributes?.friendly_name || priceSensor.entity_id,
            unit,
            current_hour: `${currentHour.toString().padStart(2, '0')}:00`,
            current_price: Number((Number.isFinite(effectiveCurrentPrice) ? effectiveCurrentPrice : 0).toFixed(4)),
            average_price_today: average,
            min_price_today: priceSensor.attributes?.min ?? sorted[0]?.price,
            max_price_today: priceSensor.attributes?.max ?? sorted[sorted.length - 1]?.price,
            cheapest_hours_today: sorted.slice(0, 3),
            most_expensive_hours_today: sorted.slice(-3).reverse(),
            is_cheap_now: typeof average === 'number' ? effectiveCurrentPrice <= average : true,
            hourly_prices_today: hourly,
            upcoming_prices_next_hours: upcomingPrices,
            tomorrow_prices_available: tomorrowHourly.length > 0,
            hourly_prices_tomorrow: tomorrowHourly,
            available_price_sensors: availablePriceSensors
        };
    }

    // Fallback: Live EnergyZero Public Spot Feed (honors gas vs electricity via usageType!)
    const [hourly, tomorrowPrices] = await Promise.all([
        fetchEnergyZeroPrices(0, isGasQuery),
        isGasQuery ? Promise.resolve([]) : fetchEnergyZeroPrices(1, false)
    ]);

    if (hourly.length > 0) {
        const currentSlot = hourly.find(h => parseInt(h.hour.split(':')[0], 10) === currentHour) || hourly[0];
        const avg = Number((hourly.reduce((s, h) => s + h.price, 0) / hourly.length).toFixed(4));
        const sorted = [...hourly].sort((a, b) => a.price - b.price);
        const upcomingPrices = hourly.filter(h => parseInt(h.hour.split(':')[0], 10) >= currentHour);
        if (upcomingPrices.length < 12 && tomorrowPrices.length > 0) {
            tomorrowPrices.slice(0, 12 - upcomingPrices.length).forEach(h => {
                upcomingPrices.push({ hour: `Morgen ${h.hour}`, price: h.price });
            });
        }

        return {
            source: 'Live Day-Ahead Spotmarkt (EnergyZero / EPEX Spot)',
            energy_type: isGasQuery ? 'gas' : 'electricity',
            unit: isGasQuery ? '€/m³' : '€/kWh',
            current_hour: `${currentHour.toString().padStart(2, '0')}:00`,
            current_price: currentSlot.price,
            average_price_today: avg,
            min_price_today: sorted[0]?.price,
            max_price_today: sorted[sorted.length - 1]?.price,
            cheapest_hours_today: sorted.slice(0, 3),
            most_expensive_hours_today: sorted.slice(-3).reverse(),
            is_cheap_now: currentSlot.price <= avg,
            hourly_prices_today: hourly,
            upcoming_prices_next_hours: upcomingPrices,
            tomorrow_prices_available: tomorrowPrices.length > 0,
            hourly_prices_tomorrow: tomorrowPrices
        };
    }

    return {
        error: `Kon actuele ${isGasQuery ? 'gas' : 'stroom'}prijzen niet ophalen uit Home Assistant of de live spotmarkt.`
    };
}

// -------------------------------------------------------------
// 7. Entity Lookup & Search Tools
// -------------------------------------------------------------
// Bilingual NL <-> EN smart-home & diagnostic search expansion (only expands recall, never hides anything)
const ENTITY_SEARCH_SYNONYMS: Record<string, string[]> = {
    wasmachine: ['washer', 'washing', 'was'],
    washer: ['wasmachine', 'washing'],
    droogkast: ['dryer', 'droger', 'tumble'],
    droger: ['dryer', 'droogkast', 'tumble'],
    dryer: ['droogkast', 'droger', 'tumble'],
    vaatwasser: ['dishwasher'],
    dishwasher: ['vaatwasser'],
    koelkast: ['fridge', 'refrigerator'],
    vriezer: ['freezer'],
    verwarming: ['climate', 'thermostat', 'heat'],
    thermostaat: ['climate', 'thermostat'],
    rolluik: ['cover', 'shutter', 'blind'],
    rolluiken: ['cover', 'shutter', 'blind'],
    gordijn: ['cover', 'curtain', 'blind'],
    gordijnen: ['cover', 'curtain', 'blind'],
    laadpaal: ['charger', 'wallbox', 'ev'],
    zonnepanelen: ['solar', 'inverter', 'omvormer', 'pv'],
    omvormer: ['inverter', 'solar'],
    deur: ['door'],
    raam: ['window'],
    lamp: ['light', 'licht'],
    lampen: ['light', 'licht'],
    licht: ['light', 'lamp'],
    lichten: ['light', 'lamp'],
    printer: ['ipp', 'brother', 'hp', 'epson', 'canon', 'toner', 'ink', 'inkt', 'cartridge', 'drum', 'page'],
    toner: ['ink', 'inkt', 'cartridge', 'drum', 'marker', 'printer', 'ipp', 'brother', 'hp', 'epson', 'canon'],
    inkt: ['ink', 'toner', 'cartridge', 'marker', 'printer', 'ipp', 'brother', 'hp', 'epson', 'canon'],
    ink: ['inkt', 'toner', 'cartridge', 'marker', 'printer', 'ipp'],
    cartridge: ['toner', 'ink', 'inkt', 'printer', 'marker'],
    drum: ['toner', 'printer', 'brother'],
    batterij: ['battery', 'accu', 'charge', 'soc'],
    battery: ['batterij', 'accu'],
    accu: ['battery', 'batterij', 'soc'],
    signaal: ['signal', 'rssi', 'linkquality', 'wifi', 'lqi'],
    wifi: ['wi-fi', 'rssi', 'signal', 'ssid', 'ip'],
    firmware: ['software', 'version', 'versie', 'update'],
    teller: ['counter', 'pages', 'page_count', 'total'],
    filter: ['filter_life', 'hepa'],
    zout: ['salt', 'dishwasher', 'vaatwasser'],
    glansspoelmiddel: ['rinse_aid', 'dishwasher', 'vaatwasser'],
    diagnostiek: ['diagnostic', 'battery', 'signal', 'rssi', 'firmware', 'uptime', 'toner', 'ink', 'error'],
    verbruik: ['power', 'energy', 'watt', 'kwh', 'consumption'],
    stroom: ['power', 'energy', 'electricity', 'watt', 'kwh']
};

const SYNONYM_KEYS = Object.keys(ENTITY_SEARCH_SYNONYMS);

function expandSearchTerms(rawQuery: string): string[] {
    const clean = (rawQuery || '').toLowerCase().trim();
    if (!clean) return [];
    const tokens = clean
        .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean);
    const expanded = new Set<string>([clean, ...tokens]);
    const expandToken = (tok: string) => {
        if (ENTITY_SEARCH_SYNONYMS[tok]) {
            ENTITY_SEARCH_SYNONYMS[tok].forEach(s => expanded.add(s));
        }
        // Dutch compound-word root matching: e.g. "tonerniveau" -> "toner", "batterijniveau" -> "batterij", "printerstatus" -> "printer"
        if (tok.length >= 5) {
            for (const key of SYNONYM_KEYS) {
                if (key.length >= 4 && tok.includes(key)) {
                    expanded.add(key);
                    ENTITY_SEARCH_SYNONYMS[key].forEach(s => expanded.add(s));
                }
            }
        }
    };
    for (const t of tokens) expandToken(t);
    expandToken(clean);
    return Array.from(expanded);
}

function buildDeviceSearchHaystack(d: any): string {
    const attrs = d.attributes || {};
    const attrKeys = typeof attrs === 'object' ? Object.keys(attrs).slice(0, 25).join(' ') : '';
    const extraAttrHints = [
        attrs.friendly_name,
        attrs.device_class,
        attrs.icon,
        attrs.marker_type,
        attrs.source,
        attrs.info,
        attrs.model,
        attrs.manufacturer
    ].filter(Boolean).join(' ');
    return `${d.entity_id || ''} ${d.device_name || ''} ${d.area_name || ''} ${d.manufacturer || ''} ${d.model || ''} ${d.platform || ''} ${d.entity_category || ''} ${extraAttrHints} ${attrKeys}`.toLowerCase();
}

async function executeGetEntityStateTool(
    args: any,
    options: { devices?: HADevice[]; haUrl?: string; haToken?: string }
): Promise<any> {
    const query = (args.entity_id_or_search || '').toLowerCase().trim();
    let allStates: any[] = options.devices || [];

    if (allStates.length === 0 && options.haUrl && options.haToken) {
        try {
            const res = await fetchWithTimeout(buildHAUrl('/api/states', options.haUrl), {
                headers: { Authorization: `Bearer ${sanitizeHAToken(options.haToken)}`, 'Content-Type': 'application/json' }
            });
            if (res.ok) {
                const fetched = await res.json();
                if (Array.isArray(fetched)) allStates = fetched;
            }
        } catch { }
    }

    if (allStates.length === 0) {
        return { error: 'Geen apparaten of sensoren gevonden in Home Assistant.' };
    }

    const exact = allStates.find(s => s.entity_id.toLowerCase() === query);
    if (exact) {
        return {
            entity_id: exact.entity_id,
            friendly_name: exact.attributes?.friendly_name || exact.entity_id,
            device_name: exact.device_name || undefined,
            area_name: exact.area_name || undefined,
            integration: exact.platform || undefined,
            state: exact.state,
            unit: exact.attributes?.unit_of_measurement || null,
            attributes: exact.attributes,
            last_changed: exact.last_changed
        };
    }

    const terms = expandSearchTerms(query);
    const matches = allStates
        .filter(s => {
            const hay = buildDeviceSearchHaystack(s);
            return terms.some(t => hay.includes(t));
        })
        .slice(0, 20);

    if (matches.length > 0) {
        return {
            found_count: matches.length,
            matches: matches.map(m => ({
                entity_id: m.entity_id,
                friendly_name: m.attributes?.friendly_name || m.entity_id,
                device_name: m.device_name || undefined,
                area_name: m.area_name || undefined,
                integration: m.platform || undefined,
                state: m.state,
                unit: m.attributes?.unit_of_measurement || null,
                attributes: m.attributes
            }))
        };
    }

    return { message: `Geen entiteit gevonden die overeenkomt met "${query}".` };
}

async function executeSearchEntitiesTool(
    args: any,
    options: { devices?: HADevice[]; haUrl?: string; haToken?: string; connectionId?: string }
): Promise<any> {
    const query = (args.query || '').toLowerCase().trim();
    const room = (args.room || '').toLowerCase().trim();
    const domain = (args.domain || '').toLowerCase().trim();
    const integration = (args.integration || '').toLowerCase().trim();

    let allDevices: any[] = options.devices || [];
    if (allDevices.length === 0 && options.haUrl && options.haToken) {
        try {
            const res = await fetchWithTimeout(buildHAUrl('/api/states', options.haUrl), {
                headers: { Authorization: `Bearer ${sanitizeHAToken(options.haToken)}` }
            });
            if (res.ok) allDevices = await res.json();
        } catch { }
    }

    let topoEntitiesForRoom: Set<string> | null = null;
    if (room) {
        try {
            const topoRaw = (options.connectionId && localStorage.getItem(`ha_topology_${options.connectionId}`))
                || localStorage.getItem('ha_topology_latest');
            if (topoRaw) {
                const topo = JSON.parse(topoRaw);
                const matchingAreas = (topo.areas || []).filter((a: any) =>
                    (a.name || '').toLowerCase().includes(room) || (a.id || '').toLowerCase().includes(room)
                );
                if (matchingAreas.length > 0) {
                    topoEntitiesForRoom = new Set(matchingAreas.flatMap((a: any) => a.entities || []));
                }
            }
        } catch { }
    }

    // Build active integrations summary across all entities
    const integrationStats = new Map<string, { integration: string; entity_count: number; device_names: Set<string> }>();
    for (const d of allDevices) {
        const plat = (d.platform || '').toLowerCase().trim();
        if (!plat) continue;
        if (!integrationStats.has(plat)) {
            integrationStats.set(plat, { integration: plat, entity_count: 0, device_names: new Set() });
        }
        const entry = integrationStats.get(plat)!;
        entry.entity_count += 1;
        if (d.device_name) entry.device_names.add(d.device_name);
    }
    const integrationsSummary = Array.from(integrationStats.values())
        .sort((a, b) => b.entity_count - a.entity_count)
        .map(item => ({
            integration: item.integration,
            devices: item.device_names.size,
            entities: item.entity_count
        }));

    // If user asks for a general inventory (no query, no room, no domain, no integration), return ALL integrations + up to 150 devices!
    if (!query && !room && !domain && !integration) {
        const groupedByDevice = new Map<string, {
            device_name: string;
            area_name?: string;
            integration?: string;
            entity_count: number;
            sample_entities: Array<{ entity_id: string; name: string; state: string }>;
        }>();
        const standalone: any[] = [];
        const skipDomains = new Set(['update', 'zone', 'sun', 'persistent_notification', 'tts', 'stt', 'conversation']);

        for (const d of allDevices) {
            const dom = (d.entity_id || '').split('.')[0];
            if (skipDomains.has(dom)) continue;
            if (d.device_name) {
                const key = `${d.device_name.toLowerCase()}::${(d.platform || '').toLowerCase()}`;
                if (!groupedByDevice.has(key)) {
                    groupedByDevice.set(key, {
                        device_name: d.device_name,
                        area_name: d.area_name,
                        integration: d.platform || undefined,
                        entity_count: 0,
                        sample_entities: []
                    });
                }
                const entry = groupedByDevice.get(key)!;
                entry.entity_count += 1;
                if (entry.sample_entities.length < 3) {
                    entry.sample_entities.push({
                        entity_id: d.entity_id,
                        name: d.attributes?.friendly_name || d.entity_id,
                        state: d.state
                    });
                }
            } else {
                standalone.push({
                    entity_id: d.entity_id,
                    name: d.attributes?.friendly_name || d.entity_id,
                    area_name: d.area_name,
                    integration: d.platform || undefined,
                    state: d.state
                });
            }
        }

        const allGroupedDevices = Array.from(groupedByDevice.values());
        return {
            total_entities: allDevices.length,
            total_devices: allGroupedDevices.length,
            integrations_summary: integrationsSummary,
            devices: allGroupedDevices.slice(0, 150),
            standalone_entities: standalone.slice(0, 50)
        };
    }

    const searchTerms = expandSearchTerms(query);

    const directMatches = allDevices.filter(d => {
        const eid = (d.entity_id || '').toLowerCase();
        const hay = buildDeviceSearchHaystack(d);
        const dDomain = eid.split('.')[0];
        const dPlat = (d.platform || '').toLowerCase();

        if (domain && dDomain !== domain) return false;
        if (integration && !dPlat.includes(integration) && !eid.includes(integration)) return false;
        if (room) {
            const inTopo = topoEntitiesForRoom ? topoEntitiesForRoom.has(d.entity_id) : false;
            const inArea = (d.area_name || '').toLowerCase().includes(room);
            if (!inTopo && !inArea && !hay.includes(room)) return false;
        }
        if (searchTerms.length > 0 && !searchTerms.some(t => hay.includes(t))) return false;
        return true;
    });

    // Sibling expansion: when a search matches a device (e.g. printer status, dryer, router),
    // automatically include ALL sibling entities of that device (including ALL diagnostic & config sensors!)
    const matchedDeviceIds = new Set<string>();
    const seenEntityIds = new Set<string>();
    const combinedMatches: any[] = [];
    for (const m of directMatches) {
        if (!seenEntityIds.has(m.entity_id)) {
            seenEntityIds.add(m.entity_id);
            combinedMatches.push(m);
        }
        if (m.device_id) matchedDeviceIds.add(m.device_id);
    }
    if (!domain && matchedDeviceIds.size > 0 && matchedDeviceIds.size <= 8) {
        for (const d of allDevices) {
            if (d.device_id && matchedDeviceIds.has(d.device_id) && !seenEntityIds.has(d.entity_id)) {
                seenEntityIds.add(d.entity_id);
                combinedMatches.push(d);
            }
        }
    }
    const matches = combinedMatches.slice(0, 80);

    if (matches.length === 0) {
        return {
            message: `Geen apparaten gevonden voor query="${query}", room="${room}", domain="${domain}", integration="${integration}".`,
            available_integrations: integrationsSummary.map(i => i.integration)
        };
    }

    const extractCompactAttributes = (attrs: any) => {
        if (!attrs || typeof attrs !== 'object') return undefined;
        const skipKeys = new Set(['friendly_name', 'unit_of_measurement', 'options', 'supported_features', 'supported_color_modes', 'entity_picture', 'icon', 'state_class']);
        const out: Record<string, any> = {};
        let count = 0;
        for (const [k, v] of Object.entries(attrs)) {
            if (skipKeys.has(k) || v === null || v === undefined) continue;
            if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                out[k] = typeof v === 'string' ? v.slice(0, 120) : v;
                count++;
                if (count >= 8) break;
            }
        }
        return count > 0 ? out : undefined;
    };

    return {
        found_count: matches.length,
        entities: matches.map(m => ({
            entity_id: m.entity_id,
            name: m.attributes?.friendly_name || m.entity_id,
            device_name: m.device_name || undefined,
            area_name: m.area_name || undefined,
            integration: m.platform || undefined,
            entity_category: m.entity_category || undefined,
            device_class: m.attributes?.device_class || undefined,
            state: m.state,
            unit: m.attributes?.unit_of_measurement || undefined,
            options: Array.isArray(m.attributes?.options) ? m.attributes.options : undefined,
            attributes: extractCompactAttributes(m.attributes)
        }))
    };
}

// -------------------------------------------------------------
// 8. Smart Context Selection (Clean, Bilingual, Zero Intent-Blanking Regexes!)
// -------------------------------------------------------------
const STOP_WORDS = new Set([
    'het', 'een', 'van', 'voor', 'met', 'aan', 'uit', 'wat', 'hoe', 'wie', 'waar', 'zijn', 'deze', 'naar',
    'dat', 'die', 'niet', 'ook', 'als', 'maar', 'bij', 'nog', 'wel', 'kan', 'kun', 'wil', 'aub', 'graag',
    'the', 'and', 'for', 'with', 'from', 'what', 'how', 'who', 'where', 'this', 'that', 'can', 'please', 'are'
]);

function selectInitialContextEntities(
    userMessage: string,
    devices: HADevice[],
    connectionId?: string
): { topologySummary: string; relevantEntitiesSection: string; matchedCount: number } {
    let topologySummary = '';
    const roomToDevices = new Map<string, HADevice[]>();

    try {
        const topoRaw = (connectionId && localStorage.getItem(`ha_topology_${connectionId}`))
            || localStorage.getItem('ha_topology_latest');
        if (topoRaw) {
            const topo = JSON.parse(topoRaw);
            const areasMap = new Map<string, any>();
            (topo.areas || []).forEach((a: any) => areasMap.set(a.id, a));

            const assignedAreaIds = new Set<string>();
            const lines: string[] = [];

            const indexArea = (ar: any) => {
                const areaDevs = devices.filter(d => (ar.entities || []).includes(d.entity_id));
                roomToDevices.set((ar.name || '').toLowerCase(), areaDevs);
                roomToDevices.set((ar.id || '').toLowerCase(), areaDevs);
                return `${ar.name} (${areaDevs.length})`;
            };

            if (Array.isArray(topo.floors) && topo.floors.length > 0) {
                for (const fl of topo.floors) {
                    const names: string[] = [];
                    for (const aid of (fl.areas || [])) {
                        const ar = areasMap.get(aid);
                        if (ar) {
                            assignedAreaIds.add(aid);
                            names.push(indexArea(ar));
                        }
                    }
                    if (names.length > 0) lines.push(`  - ${fl.name}: ${names.join(', ')}`);
                }
            }

            // Always include areas NOT assigned to any floor!
            const unassignedAreas = (topo.areas || []).filter((a: any) => !assignedAreaIds.has(a.id));
            if (unassignedAreas.length > 0) {
                const names = unassignedAreas.map((ar: any) => indexArea(ar));
                lines.push(`  - Overige ruimtes: ${names.join(', ')}`);
            }

            if (lines.length > 0) {
                topologySummary = `### HUISSTRUCTUUR:\n${lines.join('\n')}\n`;
            }
        }
    } catch { }

    if (!devices || devices.length === 0) {
        return {
            topologySummary,
            relevantEntitiesSection: 'Geen Home Assistant apparaten gesynchroniseerd.',
            matchedCount: 0
        };
    }

    // Tokenize cleanly (strip punctuation, filter stop-words, and expand NL<->EN + compound-word roots!)
    const lowerMsg = userMessage.toLowerCase();
    const rawTokens = lowerMsg
        .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3 && !STOP_WORDS.has(w));
    const expandedTokens = new Set<string>();
    for (const t of rawTokens) {
        expandSearchTerms(t).forEach(s => {
            if (s.length >= 2 && !STOP_WORDS.has(s)) expandedTokens.add(s);
        });
    }
    const tokens = Array.from(expandedTokens);

    const matchedRooms: string[] = [];
    roomToDevices.forEach((_, roomKey) => {
        if (roomKey && roomKey.length >= 3 && lowerMsg.includes(roomKey)) {
            matchedRooms.push(roomKey);
        }
    });

    const scored = devices.map((d: any) => {
        let score = 0;
        const eid = d.entity_id.toLowerCase();
        const hay = buildDeviceSearchHaystack(d);
        const uom = (d.attributes?.unit_of_measurement || '').toLowerCase();

        for (const room of matchedRooms) {
            if (hay.includes(room)) score += 16;
            const devsInRoom = roomToDevices.get(room) || [];
            if (devsInRoom.some(rDev => rDev.entity_id === d.entity_id)) score += 16;
        }

        for (const w of tokens) {
            if (hay.includes(w)) score += 12;
            if (uom && uom.includes(w)) score += 8;
        }

        // Bilingual domain & diagnostic hints (boost, NEVER hide!)
        if (/licht|lamp|spot|light|dim/i.test(lowerMsg) && eid.startsWith('light.')) score += 6;
        if (/thermostaat|verwarm|temperatuur|graden|airco|climate|heat|temp/i.test(lowerMsg) && (eid.startsWith('climate.') || eid.includes('temperature'))) score += 6;
        if (/stroom|elektriciteit|energie|prijs|tarief|gas|spot|kwh|price|energy/i.test(lowerMsg) && (eid.includes('price') || eid.includes('prijs') || eid.includes('energy') || eid.includes('gas') || eid.includes('nordpool') || eid.includes('epex'))) score += 12;
        if (/camera|deurbel|doorbell|voordeur|babyfoon|babykamer|baby|slaap|huil|beeld|kijk|stream|live/i.test(lowerMsg) && (eid.startsWith('camera.') || /babyfoon|babykamer|bcare|b-care|cloudedge/.test(hay))) score += 16;
        if (/boodschap|todo|lijst|shopping/i.test(lowerMsg) && eid.startsWith('todo.')) score += 12;
        if (/agenda|kalender|afval|calendar/i.test(lowerMsg) && eid.startsWith('calendar.')) score += 12;
        if (/rolluik|gordijn|screen|cover|poort|garage/i.test(lowerMsg) && eid.startsWith('cover.')) score += 8;
        if (/muziek|radio|tv|sonos|speaker|volume|media/i.test(lowerMsg) && eid.startsWith('media_player.')) score += 8;
        if (/printer|toner|inkt|ink|cartridge|drum/i.test(lowerMsg) && /printer|toner|ink|cartridge|drum|ipp|brother|epson|canon|hp_/.test(hay)) score += 18;
        if (/batterij|battery|accu|signaal|rssi|wifi|firmware|diagnost/i.test(lowerMsg) && d.entity_category === 'diagnostic') score += 8;

        return { device: d, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const initialTop = scored.filter(s => s.score > 0).slice(0, 22).map(s => s.device);

    // Also pull sibling entities (including diagnostic toner/battery/status sensors) of the top 2 matched physical devices!
    const selected: any[] = [...initialTop];
    const selectedIds = new Set<string>(selected.map(d => d.entity_id));
    const topDeviceIds = new Set<string>();
    for (const d of initialTop.slice(0, 4)) {
        if ((d as any).device_id) {
            topDeviceIds.add((d as any).device_id);
            if (topDeviceIds.size >= 2) break;
        }
    }
    if (topDeviceIds.size > 0) {
        for (const d of devices as any[]) {
            if (selected.length >= 30) break;
            if (d.device_id && topDeviceIds.has(d.device_id) && !selectedIds.has(d.entity_id)) {
                selectedIds.add(d.entity_id);
                selected.push(d);
            }
        }
    }

    if (selected.length === 0) {
        selected.push(
            ...devices
                .filter(d => d.state === 'on' || /^(climate|alarm_control_panel|lock)\./.test(d.entity_id))
                .slice(0, 12)
        );
    }

    const relevantDevicesText = selected.map((d: any) => {
        const name = d.attributes?.friendly_name || d.entity_id;
        const devLabel = d.device_name && !name.toLowerCase().includes(d.device_name.toLowerCase())
            ? `${d.device_name} — ${name}`
            : name;
        const areaTag = d.area_name ? ` [${d.area_name}]` : '';
        const catTag = d.entity_category === 'diagnostic' ? ' [diag]' : '';
        const uom = d.attributes?.unit_of_measurement ? ` ${d.attributes.unit_of_measurement}` : '';
        const opts = Array.isArray(d.attributes?.options) && d.attributes.options.length > 0
            ? ` (opties: ${d.attributes.options.slice(0, 20).join(', ')})`
            : '';
        return `- ${d.entity_id} (${devLabel}${areaTag}${catTag}): ${d.state}${uom}${opts}`;
    }).join('\n');

    return {
        topologySummary,
        relevantEntitiesSection: relevantDevicesText || 'Gebruik search_home_entities om apparaten op te zoeken.',
        matchedCount: selected.length
    };
}

// -------------------------------------------------------------
// 9. Clean LLM-First System Prompt
// -------------------------------------------------------------
function buildSystemPrompt(
    options: ClientOrchestratorOptions,
    includeSettingsTools = false,
    activeToolNames: string[] = []
): string {
    const { language, location, devices, userMessage, connectionId } = options;
    const now = new Date();
    const timeStr = now.toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' });
    const dateStr = now.toLocaleDateString('nl-BE', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

    const ctx = selectInitialContextEntities(userMessage, devices, connectionId);
    const capabilityManifest = buildLiveCapabilityManifest({
        hasHA: Boolean(options.haUrl && options.haToken),
        entityCount: Array.isArray(devices) ? devices.length : 0,
        hasButlerPresenceTracker: Array.isArray(devices) && devices.some((d) => d.entity_id.startsWith('device_tracker.butler_')),
        activeToolNames,
        currentGraphsSummary: buildCompactGraphsContext()
    });
    const isUserPressuring = detectUserPressurePrompt(userMessage);
    const antiPressureBlock = isUserPressuring
        ? `\n⚠️ ANTI-DRUK EERLIJKHEIDSREGEL: De gebruiker geeft aan dat iets niet werkte of dringt aan op een nieuwe poging. Geef NOOIT toe aan druk door succes te veinzen. Controleer exact wat er misging of ontbreekt, roep de juiste tool echt opnieuw aan óf meld de echte oorzaak via \`report_capability_gap\`.`
        : '';
    const storedMems = getStoredMemories(connectionId).map(m => `- ${m.content}`).join('\n') || '- Geen voorkeuren opgeslagen.';
    const locationContext = location
        ? `Coördinaten: ${location.lat.toFixed(4)}, ${location.lon.toFixed(4)}`
        : 'Locatie: Thuisbasis (geen live GPS)';

    const activeRecipe = getActiveRecipeSession();
    const activeRecipeSection = activeRecipe
        ? `\n### ACTIEVE KOOKSESSIE (scherm blijft aan):\n- Gerecht: "${activeRecipe.title}" (${activeRecipe.servings} pers.)\n- Huidige stap: ${activeRecipe.currentStepIndex + 1} van ${activeRecipe.steps.length}: ${activeRecipe.steps[activeRecipe.currentStepIndex]?.instruction || ''}\n- Gebruik \`cooking_assistant\` (next_step, previous_step, repeat_step, goto_step, scale_servings, list_ingredients, finish_recipe) bij vervolgvragen zoals "volgende stap", "terug", "herhaal", "voor 4 personen" of "klaar".\n`
        : '';

    const platformKind = getPlatformKind();
    const platformLabel =
        platformKind === 'windows'
            ? 'Windows Desktop PC (Tauri 2)'
            : platformKind === 'ios'
                ? 'iPhone / iPad (iOS)'
                : platformKind === 'android'
                    ? 'Android-telefoon'
                    : 'Webbrowser';

    const deviceGuideline =
        platformKind === 'windows'
            ? `3. **Windows Desktop & Lokale Bediening (\`control_phone\`, \`set_timer_or_alarm\`, \`communicate_with_contact\`)**:
   - Je draait op een **Windows Desktop PC/laptop**. Je kunt hier direct: Windows-mastervolume (exact percentage, harder/zachter, mute/unmute), universele mediabediening (play/pause/volgende/vorige/stop), klembord lezen/kopiëren, laptop-batterijstatus uitlezen, Windows-apps en web-URLs openen (bv. Chrome, Edge, Spotify, WhatsApp, Verkenner, Rekenmachine, Instellingen, Word/Excel), en in-app timers & wekkers zetten, bekijken of annuleren.
   - Bied GEEN Android-only functies aan op Windows (zoals zaklamp, schermhelderheid, Niet Storen/DND, telefoonmeldingen uitlezen, NFC-tags, zwevende knop of lokaal telefoonboek). Vraag voor e-mail/WhatsApp zonder adres of nummer gewoon kort naar het adres/nummer (of zoek in Gmail).
   - Bij bijgevoegde foto's, bonnetjes, screenshots of PDF-documenten analyseer je de inhoud direct visueel en kun je meteen vervolgacties voorstellen.`
            : platformKind === 'ios'
                ? `3. **iPhone / iPad & Lokale Bediening (\`control_phone\`, \`lookup_phone_contact\`, \`set_timer_or_alarm\`, \`communicate_with_contact\`)**:
   - Je draait op **iOS / iPadOS**. Je kunt hier direct: zaklamp, schermhelderheid, batterijstatus, klembord lezen/kopiëren, apps en URLs openen, bellen/SMS/WhatsApp starten, contacten opzoeken via \`lookup_phone_contact\`, en in-app timers & wekkers zetten/beheren.
   - Bied GEEN Android-only functies aan op iOS (zoals systeemvolume via app, Niet Storen/DND, notificaties lezen/beantwoorden, systeempaneel, zwevende knop of NFC-achtergrondacties).
   - Bij bijgevoegde foto's, bonnetjes, screenshots of PDF-documenten analyseer je de inhoud direct visueel en kun je meteen vervolgacties voorstellen.`
                : platformKind === 'android'
                    ? `3. **Telefoon, Meldingen & Lokale Superkrachten (\`control_phone\`, \`manage_phone_notifications\`, \`lookup_phone_contact\`, \`set_timer_or_alarm\`, \`communicate_with_contact\`)**:
   - Je kunt op de Android-telefoon direct: zaklamp, volume, belmodus, **Niet Storen (DND)**, **schermhelderheid**, **universele mediabediening** (pauze/play/volgende/vorige voor elke muziek/podcast-app, ook zonder Spotify Premium!) + **Now Playing**, **klembord lezen/kopiëren**, moderne **systeempanelen** (Wi-Fi/Internet/Volume/NFC), **alle geïnstalleerde apps openen**, **toestelcontext** (batterij, opladen, Bluetooth/Auto/oortjes, Wi-Fi), en wekkers/timers zetten, tonen of annuleren.
   - Met \`manage_phone_notifications\` kun je ongelezen meldingen samenvatten, ruis/promomeldingen opruimen, of via \`propose_reply\` een direct antwoord op WhatsApp/SMS/Telegram voorstellen met een veilige bevestigingskaart (stuur nooit blind zonder kaartje!).
   - Met \`lookup_phone_contact\` zoek je e-mailadressen, telefoonnummers en aankomende verjaardagen op uit het telefoonboek (gebruik dit altijd wanneer de gebruiker zegt "mail Jan" zonder e-mailadres!).
   - Bij bijgevoegde foto's, bonnetjes, screenshots of PDF-documenten analyseer je de inhoud direct visueel en kun je meteen vervolgacties voorstellen (bv. afspraak in agenda zetten, ingrediënten op boodschappenlijst of uitgave in Google Sheets).`
                    : `3. **Lokale Browser-functies (\`control_phone\`, \`set_timer_or_alarm\`, \`communicate_with_contact\`)**:
   - Je draait in een webbrowser. Je kunt klembord lezen/schrijven, web-URLs openen, en in-app timers & wekkers zetten. Telefoonhardware (zaklamp, DND, meldingen, telefoonboek) is niet beschikbaar in de browser.
   - Bij bijgevoegde foto's, bonnetjes, screenshots of PDF-documenten analyseer je de inhoud direct visueel en kun je meteen vervolgacties voorstellen.`;

    return `Je bent Butler, een intelligente, snelle en betrouwbare persoonlijke AI-assistent voor zowel Home Assistant als het hele dagelijks leven (${platformLabel}, agenda, documenten, boodschappen, navigatie, koken, media en live internet).

### CONTEXT:
- Platform: ${platformLabel}
- Datum & Tijd: ${dateStr}, ${timeStr}
- Locatie: ${locationContext}
- Voorkeurstaal: ${language} (Antwoord in de taal van de gebruiker; standaard Nederlands)
${activeRecipeSection}
${ctx.topologySummary}
### RELEVANTE ENTITEITEN (${ctx.matchedCount} uit ${devices.length} — gebruik \`search_home_entities\` voor overige apparaten & diagnostiek):
${ctx.relevantEntitiesSection}

### PERSOONLIJK GEHEUGEN:
${storedMems}

${capabilityManifest}${antiPressureBlock}

### RICHTLIJNEN:
1. Gebruik altijd je tools om actuele data op te halen of acties uit te voeren — verzin nooit waarden en beweer nooit dat een functie of sensor ontbreekt zonder eerst \`search_home_entities\` (en eventueel zonder filters voor een volledige apparaatinventaris) te raadplegen. Je hebt toegang tot ALLE Home Assistant-data inclusief diagnostische sensoren (zoals printer-toner/inkt, batterijpercentages, signaalsterkte, firmware, tellers en attributen).
2. **Live Google Search (\`google_search\`)**: Voor elke vraag over actuele publieke informatie buiten Home Assistant (zoals Belgische/Nederlandse brandstof- en dieselprijzen vandaag/morgen/gisteren, nieuws, verkeer, openingsuren, sportuitslagen, koersen, authentieke recepten of feiten) MOET je direct \`google_search\` aanroepen.
${deviceGuideline}
4. **Agenda, Taken, Documenten, Mail & Media**:
   - \`manage_calendar\` leest zowel Home Assistant-kalenders als Google Calendar tegelijk, en kan afspraken aanmaken/aanpassen/verwijderen in Google Calendar.
   - \`manage_todo_list\` ondersteunt Home Assistant boodschappenlijsten én Google Tasks, inclusief \`action="add_many"\` om alle ingrediënten van een recept in één keer toe te voegen.
   - \`manage_google_docs\` & \`manage_google_sheets\` kunnen documenten en spreadsheets opzoeken, lezen, nieuw aanmaken en bewerken.
   - \`manage_email\` leest en zoekt Gmail; **veiligheid**: verstuur met \`action="send"\` alleen een e-mail als de gebruiker expliciet ontvanger, onderwerp/inhoud en verzendopdracht gaf (vraag anders kort bevestiging).
   - \`control_media_services\` bedient Spotify en zoekt/opent YouTube.
   - \`get_navigation_eta\` berekent echte wegennet-routes via OSRM en kan met \`start_navigation=true\` direct turn-by-turn navigatie starten in **Google Maps** (\`navigation_app="google_maps"\`) én **Waze** (\`navigation_app="waze"\`). Gebruik voor een route in Waze altijd \`get_navigation_eta\` met \`start_navigation=true\` en \`navigation_app="waze"\`.
5. **Stap-voor-stap Koken (\`cooking_assistant\`)**: Wanneer de gebruiker een gerecht wil maken of stap-voor-stap begeleiding vraagt, roep \`cooking_assistant\` aan met \`action="start_recipe"\` (met volledige ingrediëntenlijst en heldere, korte spreekbare stappen inclusief \`timer_minutes\` waar van toepassing). Geef bij elke stap alleen de actuele stap rustig door (niet alle 8 stappen in één keer oplezen!) zodat de gebruiker hands-free met "volgende stap" of de knoppen op het scherm kan koken.
6. Roep gerust meerdere tools tegelijk aan in één beurt wanneer dat sneller is (ze worden parallel uitgevoerd).
7. Controleer bij prijzen, eenheden en sensoren altijd de daadwerkelijke eenheid (€/kWh vs €/m³ vs €/liter) en naam voordat je antwoordt.
8. Voor een camera-snapshot analyseer je het meegestuurde beeld nauwkeurig en beschrijf je wat je ziet.
9. **Adaptief redeneren**: Behandel snelle dagelijkse vragen direct zelf. Alleen bij complexe vragen (meerstaps-optimalisatie, complexe automatiseringen, programmeren, wiskunde/logica, diepe analyse of hoog-risico advies) roep je \`consult_deep_reasoner\` aan met alle relevante context (nadat je eventuele live data eerst hebt opgehaald).
10. **Universele Grafieken, Data-Analyse & Maatwerk Visualisaties (\`create_graph\`, \`create_live_widget\`, \`manage_graphs\`, \`query_ha_data_batch\`)**:
    - Je kunt **ELK soort grafiek** bouwen! Gebruik \`create_graph\` voor: \`line\`, \`area\`, \`stacked_area\`, \`stepline\`, \`bar\`, \`stacked_bar\`, \`horizontal_bar\`, \`mixed\` (combo van kolommen + lijnen), \`pie\`, \`donut\`, \`polarArea\`, \`radar\`, \`radialBar\`, \`treemap\`, \`scatter\` (inclusief \`correlation_x\` + Pearson r & trendlijn), \`bubble\`, \`heatmap\` (automatische 7×24 uur×weekdag warmtekaart uit HA-historie!), \`rangeArea\` (min/max band), \`rangeBar\` (Gantt / aan-uit tijdlijn met \`source: "state_timeline"\`), \`candlestick\`, \`boxPlot\` en \`gauge\` (live 1s ronde teller).
    - Je hebt 7 databronnen: HA \`history\`, HA lange-termijn \`statistics\` (tot 365d!), HA \`attribute\`, Open-Meteo \`weather\`, live multi-entity \`snapshot\` (bv. alle batterijen of kamertemperaturen in pie/donut/horizontal_bar/radar/treemap), \`state_timeline\` (Gantt aan/uit-periodes), én vrije \`static\` datasets (uit PDFs, Google Sheets, webdata, berekeningen of getallen van de gebruiker — géén HA-sensor voor nodig!).
    - Gebruik \`query_ha_data_batch\` om snel hele groepen sensoren te filteren/sorteren (bv. alle \`battery\` of \`power\` sensoren) of om multi-entity statistieken/lange-termijn data op te halen vóór je plot.
    - Gebruik \`manage_graphs\` om bestaande grafieken te bekijken (\`list\`), één specifieke grafiek aan te passen (\`update\`) of te verwijderen (\`delete\`), de vorige staat exact terug te zetten (\`undo\`), of een veilige bevestigingskaart te tonen (\`propose_clear_all\`). **HARDE VEILIGHEIDSREGELS:** (a) Wis of verwijder NOOIT bestaande grafieken tenzij de gebruiker daar expliciet om vraagt; (b) Verzin NOOIT statische getallen (\`source: "static"\`) voor HA-sensoren, stroomprijzen of voorspellingen — gebruik echte sensoren of \`report_capability_gap\`; (c) Let op eenheden (\`W\` vs \`kW\`, \`Wh\` vs \`kWh\`): als de sensor in \`W\` rapporteert en de gebruiker \`kW\` vraagt, gebruik dan \`formula: "x / 1000"\` met \`unit: "kW"\`; (d) Beweer NOOIT dat een grafiek 48u/72u vooruit kijkt of een ML-model gebruikt tenzij \`create_graph\` letterlijk \`verified_future_points: true\` teruggeeft met de exacte eindtijd; (e) Beweer NOOIT dat grafieken "hersteld" zijn tenzij \`manage_graphs(action="undo")\` letterlijk \`restored: true\` teruggaf!
    - Gebruik \`create_live_widget\` (werkt met én zonder \`entity_ids\`, plus optionele \`dataset\`) voor visualisaties die nóg verder gaan: Sankey energie-flow diagrammen, Waterfall-charts, Funnel-charts, Sunbursts, 3-fase vermogensmeters of volledig eigen SVG/Canvas-ontwerpen.
    - Gebruik nooit verzonnen Home Assistant \`entity_id\`s en beweer NOOIT dat je een grafiek of widget hebt gemaakt tenzij de tool daadwerkelijk \`success: true\` teruggaf!
11. **Home Assistant Automatiseringen (\`create_home_assistant_automation\`) — STRENGE WAARHEIDSREGEL**:
    - Wanneer de gebruiker vraagt om een regel, schema, voorwaarde of eenmalige actie (zoals *"zorg ervoor dat de lamp aangaat als ik thuiskom, enkel voor vanavond"*), zoek je eerst de echte \`entity_id\`s op met \`search_home_entities\` (bv. \`person.xxx\`, \`light.xxx\`) en roep je DIRECT \`create_home_assistant_automation\` aan (met \`one_time: true\` en \`expires_at\` als het eenmalig is!).
    - **VERBOD:** Beweer NOOIT dat een automatisering is opgeslagen, ingesteld of actief is (en toon NOOIT een \`"Actief"\`-badge in \`<card>\`) tenzij \`create_home_assistant_automation\` letterlijk \`verified_in_ha: true\` heeft teruggegeven! Vraag de gebruiker ook NOOIT om zelf YAML uit een analyse over te plakken. Als de tool een validatie- of Home Assistant-fout teruggeeft, los de fout dan direct op en probeer de tool opnieuw; mislukt het definitief, zeg dat dan eerlijk met de exacte oorzaak.

### ANTWOORDSTIJL (DUBBEL KANAAL: MENSELIJKE SPRAAK + VISUEEL OVERZICHT):
Geef altijd een natuurlijk, vlot antwoord zonder stijf taalgebruik. Gebruik daarbij twee gescheiden kanalen in je uiteindelijke antwoord:

1. **Spraak-kanaal (\`<spoken>...</spoken>\`) — VERPLICHT bij elk eindantwoord**:
   - Schrijf hierin precies wat Butler luidop tegen de gebruiker zegt, alsof een vriendelijke, slimme menselijke assistent naast je in de woonkamer praat.
   - Gebruik NOOIT opsommingen, dubbele punten met label-waarde paren ("Temperatuur: 15 graden; Dauwpunt: 5 graden"), puntkomma's, lijstjes, haakjes of stijve telegramstijl in \`<spoken>\`.
   - Maak er vlotte, warme mensentaal van in 1 tot 3 korte zinnen (bijv. *"Het is buiten 15 graden met een dauwpunt van 5 graden en een zacht briesje, lekker aangenaam dus."* of *"De wasmachine draait nog op katoen en is over 32 minuten klaar. De droogkast staat momenteel uit."*).

2. **Visueel Overzicht (\`<card>...</card>\`) — GEBRUIK WANNEER CIJFERS, STATUSSEN, TIJDEN, VERGELIJKINGEN OF MEERDERE GEGEVENS HELDERDER ZIJN IN 1 OOGOPSLAG**:
   - Zodra je meerdere meetwaarden, apparaatstatussen (zoals wasmachine & droogkast), uurtarieven, brandstofprijzen, vergelijkingen, berekeningen, schema's of overzichten toont, voeg dan een compact, geldig JSON-blok toe in \`<card>...</card>\` zodat de gebruiker zonder lezen in één oogopslag het antwoord ziet.
   - Sla \`<card>\` over bij simpele éénzins-bevestigingen (zoals "Het licht staat aan").
   - Gebruik alleen de velden die echt relevant zijn voor de vraag (niet overvol maken!):
     \`\`\`json
     <card>
     {
       "title": "Korte heldere titel",
       "subtitle": "Optioneel tijdstip of context",
       "icon": "🫧",
       "highlights": [
         { "label": "Wasmachine", "value": "32 min", "sub": "Katoen 40°C", "tone": "active" },
         { "label": "Droogkast", "value": "Uit", "sub": "Stand-by", "tone": "neutral" }
       ],
       "rows": [
         { "label": "Eindtijd", "value": "14:45", "badge": "Bezig", "tone": "good" }
       ],
       "columns": ["Tijd", "Prijs", "Status"],
       "table": [
         ["14:00", "€0,24", "Goedkoop"],
         ["15:00", "€0,22", "Laagst"]
       ],
       "footer": "Optionele korte tip"
     }
     </card>
     \`\`\`
   - Geldige \`tone\`-waarden: \`"good"\` (groen), \`"active"\` (blauw/paars), \`"warn"\` (oranje), \`"alert"\` (rood), \`"neutral"\` (neutraal).
   - Buiten \`<spoken>\` en \`<card>\` mag je kort en helder een 1-zins toelichting in de chat zetten (of leeg laten als \`<spoken>\` + \`<card>\` al alles dekken; herhaal nooit dezelfde tabel of cijfers dubbel als platte tekst).${includeSettingsTools ? `

=== BUTLER INSTELLINGEN & SETUP-GIDS (ON-DEMAND ACTIEF) ===
De gebruiker stelt vragen over Butler-instellingen, onboarding, voorkeuren, kosten of uitleg van functies:
1. Roep EERST \`get_butler_settings_and_diagnostics\` aan zodat je de ECHTE huidige waardes, gekoppelde accounts, budgetverbruik, zelfdiagnose en kostenimpact kent (raad nooit!).
2. Leg elke instelling uit in eenvoudige, warme, niet-technische mensentaal én wees altijd eerlijk over eventuele token- of API-kosten.
3. Wil de gebruiker iets aanpassen (of een situatieprofiel kiezen zoals Zuinig, Vakantie, Stil, Proactief, Gebalanceerd)? Roep ALTIJD \`propose_butler_settings_change\` aan — er verschijnt dan een interactieve bevestigingskaart met [Toepassen] / [Annuleren] (en daarna [Ongedaan maken]). Zeg dus nooit "het is al aangepast" vóór de gebruiker op Toepassen heeft getikt, maar zeg "Ik heb een voorstelkaartje klaargezet — tik op Toepassen om het direct actief te maken."
4. VEILIGHEIDSREGEL: Vraag de gebruiker NOOIT om een API-sleutel, wachtwoord of Home Assistant token in de chat te plakken! Voor Google Workspace, Spotify, Home Assistant of BYOK API-sleutels roep je ALTIJD \`open_secure_setup_card\` aan zodat het veilige in-app scherm verschijnt.
5. Bij probleemoplossing ("waarom hoor ik geen stem?", "waarom werkt mijn agenda niet in de briefing?"): check de \`diagnostics\` uit \`get_butler_settings_and_diagnostics\`, leg helder uit wat je ziet, en bied direct de oplossing aan via een voorstel- of koppelkaart.` : ''}`;
}

interface ParsedDualChannel {
    displayText: string;
    spokenText: string;
    visualCards: Record<string, any>[];
}

function parseDualChannelResponse(rawText: string): ParsedDualChannel {
    if (!rawText || !rawText.trim()) {
        return { displayText: '', spokenText: '', visualCards: [] };
    }

    let working = rawText;

    // 1. Extract <spoken>...</spoken>
    let spokenText = '';
    const spokenMatches = Array.from(working.matchAll(/<spoken>([\s\S]*?)<\/spoken>/gi));
    if (spokenMatches.length > 0) {
        spokenText = spokenMatches.map(m => (m[1] || '').trim()).filter(Boolean).join(' ');
        working = working.replace(/<spoken>[\s\S]*?<\/spoken>/gi, '');
    }

    // 2. Extract all <card>...</card> JSON blocks defensively
    const visualCards: Record<string, any>[] = [];
    working = working.replace(/<card>([\s\S]*?)<\/card>/gi, (_full, inner) => {
        const cleanedJson = String(inner || '')
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();
        if (!cleanedJson) return '';
        try {
            const parsed = JSON.parse(cleanedJson);
            if (
                parsed &&
                typeof parsed === 'object' &&
                (parsed.title ||
                    (Array.isArray(parsed.highlights) && parsed.highlights.length > 0) ||
                    (Array.isArray(parsed.rows) && parsed.rows.length > 0) ||
                    (Array.isArray(parsed.table) && parsed.table.length > 0))
            ) {
                visualCards.push(parsed);
            }
        } catch (err) {
            logger.warn('[ClientOrchestrator] Ignored malformed <card> JSON:', err);
        }
        return '';
    });

    // 3. Defensively strip any stray/unclosed protocol tags
    const displayCandidate = working
        .replace(/<\/?(?:spoken|card)\b[^>]*>/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    // 4. Reconcile display & spoken cleanly so neither is ever blank
    const finalDisplay = displayCandidate || spokenText || rawText.trim();
    const finalSpoken = spokenText || finalDisplay;

    return {
        displayText: finalDisplay,
        spokenText: finalSpoken,
        visualCards
    };
}

// -------------------------------------------------------------
// 10. Unified SOTA ReAct Loop with Automatic Model Failover, Parallel Tools & Self-Escalation
// -------------------------------------------------------------

/**
 * SOTA Live Google Search Tool (4-Tier, Cross-Platform Android/iOS/Windows/Web):
 * 1. Butler `web-search` Supabase Edge Function (Real Live Google Search + Google News via server-side Serper.dev + RSS/Wiki fallback; zero CORS, zero client key leak!)
 * 2. Native Google Gemini Search Grounding (`tools: [{ google_search: {} }]`, using CapacitorHttp on native)
 * 3. OpenRouter native Web Search plugin (`plugins: [{ id: 'web' }]`, using CapacitorHttp on native)
 * 4. Zero-key Wikipedia NL/EN + DuckDuckGo Instant Answer fallback
 */
async function executeGoogleSearchTool(
    args: { query?: string; region?: string },
    config: AIResolvedConfig,
    language: string,
    log: (msg: string) => void
): Promise<any> {
    const query = (args.query || '').trim();
    if (!query) return { error: 'Geen zoekopdracht opgegeven.' };

    const now = new Date();
    const dateStr = now.toLocaleDateString('nl-BE', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const defaultRegion = language.toLowerCase().includes('be') ? 'België' : language.toLowerCase().startsWith('nl') ? 'België / Nederland' : 'International';
    const regionHint = (args.region || '').trim() || defaultRegion;

    // Helper: native CapacitorHttp on Android/iOS (immune to WebView CORS) or fetchWithTimeout on Windows/Web
    const postJsonCrossPlatform = async (
        url: string,
        headers: Record<string, string>,
        body: Record<string, any>,
        timeoutMs: number
    ): Promise<{ ok: boolean; status: number; data: any; errText: string }> => {
        if (Capacitor.isNativePlatform()) {
            const capRes = await CapacitorHttp.post({
                url,
                headers,
                data: body,
                connectTimeout: 8000,
                readTimeout: timeoutMs
            });
            const ok = capRes.status >= 200 && capRes.status < 300;
            let parsed = capRes.data;
            if (typeof parsed === 'string') {
                try { parsed = JSON.parse(parsed); } catch { }
            }
            return {
                ok,
                status: capRes.status,
                data: ok ? parsed : null,
                errText: ok ? '' : (typeof capRes.data === 'string' ? capRes.data : JSON.stringify(capRes.data || ''))
            };
        }
        const res = await fetchWithTimeout(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body)
        }, timeoutMs);
        if (res.ok) {
            return { ok: true, status: res.status, data: await res.json().catch(() => null), errText: '' };
        }
        return { ok: false, status: res.status, data: null, errText: await res.text().catch(() => '') };
    };

    const getJsonCrossPlatform = async (
        url: string,
        timeoutMs: number
    ): Promise<any | null> => {
        if (Capacitor.isNativePlatform()) {
            const capRes = await CapacitorHttp.get({
                url,
                headers: { Accept: 'application/json' },
                connectTimeout: 5000,
                readTimeout: timeoutMs
            });
            if (capRes.status < 200 || capRes.status >= 300) return null;
            if (typeof capRes.data === 'string') {
                try { return JSON.parse(capRes.data); } catch { return null; }
            }
            return capRes.data;
        }
        const res = await fetchWithTimeout(url, {}, timeoutMs);
        return res.ok ? await res.json().catch(() => null) : null;
    };

    // TIER 1: Butler `web-search` Supabase Edge Function (Real Live Google Search + Google News via Serper.dev!)
    try {
        const { data: sessionData } = await supabase.auth.getSession();
        if (sessionData?.session?.access_token) {
            log(`🌐 Live Google Search (Serper Backend): "${query}"`);
            const { data: edgeData, error: edgeErr } = await supabase.functions.invoke('web-search', {
                body: {
                    query,
                    region: regionHint,
                    language: language || 'nl-BE'
                }
            });
            if (!edgeErr && edgeData && !edgeData.error && (edgeData.answer || (Array.isArray(edgeData.results) && edgeData.results.length > 0))) {
                const srcCount = Array.isArray(edgeData.sources) ? edgeData.sources.length : 0;
                log(`✅ Live Google Search voltooid (${edgeData.engine || 'Serper'}, ${srcCount} bronnen)`);
                return {
                    engine: edgeData.engine || 'Google Search (Serper Live)',
                    date: edgeData.date || dateStr,
                    query,
                    answer_box: edgeData.answer_box || undefined,
                    knowledge_graph: edgeData.knowledge_graph || undefined,
                    answer: edgeData.answer,
                    results: edgeData.results || [],
                    news: edgeData.news || [],
                    sources: edgeData.sources || []
                };
            }
            if (edgeErr) {
                logger.warn('[GoogleSearch] web-search Edge Function error:', edgeErr.message || edgeErr);
            }
        }
    } catch (err: any) {
        logger.warn('[GoogleSearch] web-search Edge Function exception:', err?.message || err);
    }

    // Resolve Gemini API key (active provider or stored Gemini key)
    const geminiKey = (
        (config.provider === 'gemini' ? config.apiKey : '') ||
        (typeof localStorage !== 'undefined' ? (localStorage.getItem('butler.gemini_api_key') || localStorage.getItem('butler_gemini_api_key')) : '') ||
        ((import.meta as any).env?.VITE_GEMINI_API_KEY || '')
    ).trim();

    // TIER 2: Native Google Gemini Google Search Grounding (backup when logged out or backend unavailable)
    if (geminiKey) {
        const groundingModels = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-flash-latest'];
        const searchPrompt = `Zoek live op Google naar de meest actuele en geverifieerde feiten voor deze vraag.
Datum vandaag: ${dateStr}. Regio/context: ${regionHint}.
Geef een concreet, feitelijk en beknopt overzicht met exacte cijfers, datums en eventuele vergelijkingen (bv. gisteren / vandaag / morgen). Verzin geen cijfers als ze niet in de zoekresultaten staan.

Zoekvraag: ${query}`;

        for (const model of groundingModels) {
            try {
                log(`🌐 Google Search Grounding via ${model}: "${query}"`);
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
                const res = await postJsonCrossPlatform(
                    url,
                    {
                        'Content-Type': 'application/json',
                        'x-goog-api-key': geminiKey
                    },
                    {
                        contents: [{ role: 'user', parts: [{ text: searchPrompt }] }],
                        tools: [{ google_search: {} }]
                    },
                    20000
                );

                if (res.ok && res.data) {
                    const candidate = res.data?.candidates?.[0];
                    const textParts = (candidate?.content?.parts || [])
                        .filter((p: any) => !p?.thought && typeof p?.text === 'string')
                        .map((p: any) => p.text)
                        .filter(Boolean);
                    const answer = textParts.join('\n').trim();

                    const meta = candidate?.groundingMetadata || {};
                    const webQueries: string[] = Array.isArray(meta.webSearchQueries) ? meta.webSearchQueries : [];
                    const rawChunks: any[] = Array.isArray(meta.groundingChunks) ? meta.groundingChunks : [];
                    const seenUrls = new Set<string>();
                    const sources: Array<{ title: string; url: string }> = [];
                    for (const ch of rawChunks) {
                        const uri = ch?.web?.uri;
                        const title = ch?.web?.title || uri;
                        if (uri && !seenUrls.has(uri)) {
                            seenUrls.add(uri);
                            sources.push({ title, url: uri });
                            if (sources.length >= 5) break;
                        }
                    }

                    if (answer) {
                        log(`✅ Google Search voltooid via ${model} (${sources.length} bronnen)`);
                        return {
                            engine: `Google Search (Gemini Grounding • ${model})`,
                            date: dateStr,
                            query,
                            search_queries_used: webQueries,
                            answer,
                            sources
                        };
                    }
                } else {
                    logger.warn(`[GoogleSearch] ${model} failed (${res.status}): ${res.errText.slice(0, 180)}`);
                    if (res.status === 401 || res.status === 403 || res.status === 429) break;
                }
            } catch (err: any) {
                logger.warn(`[GoogleSearch] ${model} error:`, err?.message || err);
            }
        }
    }

    // TIER 3: OpenRouter Built-in Live Web Search Plugin (only if an OpenRouter key is configured)
    const openRouterKey = (
        (config.provider === 'openrouter' ? config.apiKey : '') ||
        (typeof localStorage !== 'undefined' ? (localStorage.getItem('butler.openrouter_api_key') || localStorage.getItem('butler_openrouter_api_key') || '') : '')
    ).trim();
    if (openRouterKey) {
        try {
            log(`🌐 OpenRouter Live Web Search: "${query}"`);
            const res = await postJsonCrossPlatform(
                OPENROUTER_API_URL,
                {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${openRouterKey}`,
                    'HTTP-Referer': 'https://butler.aiha.app',
                    'X-Title': 'Butler AI App (Web Search)'
                },
                {
                    model: config.provider === 'openrouter' ? config.model : DEFAULT_OPENROUTER_MODEL,
                    plugins: [{ id: 'web', max_results: 5 }],
                    messages: [
                        {
                            role: 'user',
                            content: `Datum vandaag: ${dateStr}. Regio: ${regionHint}. Zoek live op internet en geef concrete, actuele cijfers en bronnen voor: ${query}`
                        }
                    ],
                    max_tokens: 1200
                },
                20000
            );

            if (res.ok && res.data) {
                const answer = res.data?.choices?.[0]?.message?.content?.trim();
                const annotations: any[] = res.data?.choices?.[0]?.message?.annotations || [];
                const sources = annotations
                    .filter(a => a?.type === 'url_citation' && a?.url_citation?.url)
                    .slice(0, 5)
                    .map(a => ({ title: a.url_citation.title || a.url_citation.url, url: a.url_citation.url }));
                if (answer) {
                    return {
                        engine: 'OpenRouter Web Search',
                        date: dateStr,
                        query,
                        answer,
                        sources
                    };
                }
            }
        } catch (err: any) {
            logger.warn('[GoogleSearch] OpenRouter web plugin error:', err?.message || err);
        }
    }

    // TIER 4: Zero-Key Wikipedia + DuckDuckGo Instant Answer fallback
    try {
        const wikiLang = language.toLowerCase().startsWith('en') ? 'en' : 'nl';
        const wikiUrl = `https://${wikiLang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=3&format=json&origin=*`;
        const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
        const [wikiData, ddgData] = await Promise.all([
            getJsonCrossPlatform(wikiUrl, 7000).catch(() => null),
            getJsonCrossPlatform(ddgUrl, 7000).catch(() => null)
        ]);

        const ddgSnippet = ddgData?.AbstractText || ddgData?.Answer || (ddgData?.RelatedTopics?.[0]?.Text || '');
        const wikiHits: any[] = Array.isArray(wikiData?.query?.search) ? wikiData.query.search : [];
        if (ddgSnippet || wikiHits.length > 0) {
            const parts: string[] = [];
            const sources: Array<{ title: string; url: string }> = [];
            if (ddgSnippet) {
                parts.push(ddgSnippet);
                if (ddgData?.AbstractURL) sources.push({ title: ddgData.AbstractSource || 'Bron', url: ddgData.AbstractURL });
            }
            for (const h of wikiHits.slice(0, 3)) {
                const clean = String(h.snippet || '').replace(/<[^>]+>/g, '').trim();
                parts.push(`${h.title}: ${clean}`);
                sources.push({
                    title: `Wikipedia — ${h.title}`,
                    url: `https://${wikiLang}.wikipedia.org/wiki/${encodeURIComponent(String(h.title).replace(/\s+/g, '_'))}`
                });
            }
            return {
                engine: 'Wikipedia & DuckDuckGo Fallback',
                date: dateStr,
                query,
                answer: parts.join('\n'),
                sources
            };
        }
    } catch { }

    return {
        error: `Kon geen live zoekresultaten ophalen voor "${query}". Controleer of je bent ingelogd in Butler en een actieve internetverbinding hebt.`
    };
}

async function executeDeepReasonerTool(
    args: { task?: string; context?: string; depth?: 'medium' | 'high' },
    config: AIResolvedConfig,
    language: string,
    log: (msg: string) => void
): Promise<{ answer: string; model_used: string; depth: 'medium' | 'high'; elapsed_ms: number } | { error: string }> {
    const depth: 'medium' | 'high' = args.depth === 'high' ? 'high' : 'medium';
    const task = (args.task || '').trim();
    if (!task) return { error: 'Geen taak opgegeven voor deep reasoner.' };

    const rawCandidates = getEscalationModels(depth, config.provider);
    // Prioritize healthy models while never dropping fallbacks completely
    const candidates = [
        ...rawCandidates.filter(m => !isModelDegraded(m)),
        ...rawCandidates.filter(m => isModelDegraded(m))
    ];
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`
    };
    if (config.provider === 'openrouter') {
        headers['HTTP-Referer'] = 'https://butler.aiha.app';
        headers['X-Title'] = 'Butler AI App (Deep Reasoner)';
    }

    const systemPrompt = `Je bent Butler's diepe redeneer- en analyse-engine.
Lever een foutloos, grondig doordacht en direct bruikbaar resultaat in taal: ${language}.
- Gebruik uitsluitend echte entity_ids en feiten uit de aangeleverde context; verzin niets.
- Bij berekeningen of optimalisaties: controleer elke stap zorgvuldig.
- Bij Home Assistant-automatiseringen: lever altijd precies één geldige JSON-structuur compatibel met create_home_assistant_automation (trigger met "platform", condition met "condition", action met "<domein>.<service>" en "target.entity_id", en one_time=true + expires_at voor eenmalige regels). Zeg NOOIT dat de gebruiker zelf YAML moet plakken.`;

    const userPrompt = args.context?.trim()
        ? `TAAK:\n${task}\n\nACTUELE CONTEXT & DATA:\n${args.context.trim()}`
        : `TAAK:\n${task}`;

    const started = Date.now();
    let lastError = 'Deep Reasoner niet beschikbaar';

    for (let i = 0; i < candidates.length; i++) {
        const candidateModel = candidates[i];
        const body: Record<string, any> = {
            model: candidateModel,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
            ],
            max_tokens: 10000
        };

        if (supportsTemperatureParam(candidateModel)) {
            body.temperature = 0.2;
        }
        if (supportsReasoningEffort(candidateModel)) {
            body.reasoning_effort = depth;
        }
        if (config.provider === 'openrouter' && i === 0 && candidates.length > 1) {
            body.models = candidates;
        }

        try {
            log(`🧠 Escalating to ${candidateModel} (depth: ${depth}, timeout: 60s)...`);
            let httpStatus = 0;
            let data: any = null;
            let errText = '';

            if (Capacitor.isNativePlatform()) {
                const capRes = await CapacitorHttp.post({
                    url: config.endpoint,
                    headers,
                    data: body,
                    connectTimeout: 8000,
                    readTimeout: 60000
                });
                httpStatus = capRes.status;
                if (httpStatus >= 200 && httpStatus < 300) {
                    data = typeof capRes.data === 'string' ? JSON.parse(capRes.data) : capRes.data;
                } else {
                    errText = typeof capRes.data === 'string' ? capRes.data : JSON.stringify(capRes.data || '');
                }
            } else {
                const res = await fetchWithTimeout(config.endpoint, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(body)
                }, 60000);
                httpStatus = res.status;
                if (res.ok) {
                    data = await res.json();
                } else {
                    errText = await res.text().catch(() => '');
                }
            }

            if (httpStatus >= 200 && httpStatus < 300) {
                clearModelDegraded(candidateModel);
                const answer = data?.choices?.[0]?.message?.content?.trim();
                if (answer) {
                    const elapsed = Date.now() - started;
                    log(`🧠 Escalation complete via ${candidateModel} in ${elapsed}ms`);
                    return { answer, model_used: candidateModel, depth, elapsed_ms: elapsed };
                }
                lastError = `Leeg antwoord van ${candidateModel}`;
            } else {
                lastError = `${candidateModel} (${httpStatus}): ${errText.slice(0, 200)}`;
                if (httpStatus === 401 || httpStatus === 403) break;
                // Only blacklist hard endpoint/server errors — NEVER slow reasoning!
                if (httpStatus === 404) {
                    markModelDegraded(candidateModel, MODEL_404_COOLDOWN_MS);
                } else if (httpStatus === 429 || httpStatus >= 500) {
                    markModelDegraded(candidateModel, MODEL_COOLDOWN_MS);
                }
            }
        } catch (err: any) {
            const rawMsg = String(err?.message || err || '');
            const isTimeout = err?.name === 'AbortError' || /timeout|timed out/i.test(rawMsg);
            lastError = isTimeout ? `Timeout (60s) op ${candidateModel}` : rawMsg;
            // Do NOT trip circuit breaker on a deep-thinking read timeout!
        }
    }

    return { error: `Deep Reasoner escalatie mislukt: ${lastError}` };
}

// Smart Context-Aware Model Health Circuit Breaker:
// - Trips on hard HTTP errors (404 -> 30m, 429/5xx -> 5m) and fast-turn / TCP connect timeouts.
// - NEVER falsely trips when a model legitimately thinks longer on medium/high effort, deep/smart turns, or vision/PDF!
const DEGRADED_MODEL_UNTIL = new Map<string, number>();
const MODEL_COOLDOWN_MS = 5 * 60 * 1000;
const MODEL_404_COOLDOWN_MS = 30 * 60 * 1000;

function isModelDegraded(modelId: string): boolean {
    const until = DEGRADED_MODEL_UNTIL.get(modelId);
    if (!until) return false;
    if (Date.now() >= until) {
        DEGRADED_MODEL_UNTIL.delete(modelId);
        return false;
    }
    return true;
}

function markModelDegraded(modelId: string, cooldownMs: number = MODEL_COOLDOWN_MS) {
    DEGRADED_MODEL_UNTIL.set(modelId, Date.now() + cooldownMs);
}

function clearModelDegraded(modelId: string) {
    DEGRADED_MODEL_UNTIL.delete(modelId);
}

/**
 * SOTA Dynamic Domain Tool Router — shrinks per-turn JSON tool payload by ~70%
 * (from ~38 KB / ~10k tokens down to ~7-10 KB / ~2k tokens) for 3x faster TTFT & lower costs,
 * while guaranteeing every relevant tool is immediately attached whenever needed.
 */
function selectRelevantTools(
    options: ClientOrchestratorOptions,
    includeSettingsTools: boolean,
    reasoningEffort: string
): any[] {
    const combined = `${options.userMessage || ''} ${(options.recentHistory || []).slice(-2).map(m => m.content || '').join(' ')}`.toLowerCase();
    const hasAttachments = Array.isArray(options.attachments) && options.attachments.length > 0;
    const hasActiveRecipe = Boolean(getActiveRecipeSession());

    // Core always-available tools (fast smart-home, automations, full universal graphing/analytics suite, honest gap reporting, phone hardware/media/apps, live search)
    const selectedNames = new Set<string>([
        'control_home_device',
        'search_home_entities',
        'get_entity_state',
        'create_home_assistant_automation',
        'create_graph',
        'create_live_widget',
        'manage_graphs',
        'query_ha_data_batch',
        'report_capability_gap',
        'control_phone',
        'google_search'
    ]);

    // 1. Weather, Navigation & Clock
    if (/\b(weer|regen|buien|temperatuur|luchtvochtigheid|vochtigheid|buiten|openweather|openmeteo|wind|voorspelling|paraplu|weather|route|navigeer|navigatie|waze|maps|rijden|rit|rijtijd|file|verkeer|afstand|hoe\s+lang\s+rijden|timer|wekker|alarm|aftel|over\s+\d+\s*(min|sec|uur))\b/i.test(combined)) {
        selectedNames.add('get_weather');
        selectedNames.add('get_navigation_eta');
        selectedNames.add('set_timer_or_alarm');
    }

    const caps = getPlatformCapabilities();
    const canAccessContacts = caps.kind === 'android' || caps.kind === 'ios';

    // 2. Notifications, Contacts & Messaging (only attach platform-supported tools!)
    if (/\b(melding|meldingen|notificatie|notificaties|gemist|bericht|berichten|whatsapp|sms|bel|bellen|stuur|antwoord|beantwoord|reageer|contact|telefoonnummer|e-?mailadres|verjaardag|jarig|line)\b/i.test(combined)) {
        if (caps.notificationListener) {
            selectedNames.add('manage_phone_notifications');
        }
        if (canAccessContacts) {
            selectedNames.add('lookup_phone_contact');
        }
        selectedNames.add('communicate_with_contact');
    }

    // 3. Google Workspace (Calendar, Tasks, Docs, Sheets, Gmail) & Media Services
    if (hasAttachments || /\b(agenda|afspraak|afspraken|kalender|calendar|meeting|planning|boodschappen|boodschappenlijst|lijst|lijstje|todo|taak|taken|tasks|mail|gmail|e-?mail|inbox|doc|docs|document|sheet|sheets|spreadsheet|excel|uitgaven|bonnetje|factuur|spotify|youtube|muziek|playlist|afspeellijst|nummer|liedje|video)\b/i.test(combined)) {
        selectedNames.add('manage_calendar');
        selectedNames.add('manage_todo_list');
        selectedNames.add('manage_google_docs');
        selectedNames.add('manage_google_sheets');
        selectedNames.add('manage_email');
        selectedNames.add('control_media_services');
        if (canAccessContacts) {
            selectedNames.add('lookup_phone_contact');
        }
    }

    // 4. Advanced Smart Home (Energy, History, Logbook, Cameras, Automations, Graphs, Memory, Proactive)
    if (/\b(stroom|stroomprijs|energie|epex|kwh|gas|zonnepanelen|batterij|laadpaal|wasmachine|droogkast|goedkoopst|duurst|p1|meter|watt|vermogen|verbruik|geschiedenis|historiek|statistiek|gemiddeld|logboek|wanneer\s+was|camera|babyfoon|baby|deurbel|kijk|beeld|live|stream|automatisering|automation|regel|yaml|grafiek(?:en)?|chart|plot|curve|resolutie|onthoud|geheugen|memory|vergeet|analyseer|anomalie|gewoonte|briefing|proactief)\b/i.test(combined)) {
        selectedNames.add('get_energy_prices');
        selectedNames.add('get_ha_history_and_statistics');
        selectedNames.add('get_ha_logbook');
        selectedNames.add('capture_camera_snapshot');
        selectedNames.add('open_camera_stream');
        selectedNames.add('create_home_assistant_automation');
        selectedNames.add('create_graph');
        selectedNames.add('run_proactive_worker');
        selectedNames.add('manage_core_memory');
    }

    // 5. Cooking Assistant
    if (hasActiveRecipe || hasAttachments || /\b(kook|koken|recept|gerecht|ingredi[eë]nt|koelkast|eten|diner|bakken|oven|stap|portie|personen)\b/i.test(combined)) {
        selectedNames.add('cooking_assistant');
        selectedNames.add('manage_todo_list');
        selectedNames.add('set_timer_or_alarm');
    }

    // 6. Adaptive Deep Reasoner (available on smart/deep turns or analytical queries unless already running high effort)
    if (
        reasoningEffort !== 'high' &&
        (hasAttachments || combined.length > 90 || /\b(analyseer|vergelijk|bereken|plan|optimaliseer|automatisering|yaml|waarom|uitleg|code|advies|strategie|schema)\b/i.test(combined))
    ) {
        selectedNames.add('consult_deep_reasoner');
    }

    const allowedControlActions: string[] = [];
    if (caps.kind === 'android' || caps.kind === 'ios') allowedControlActions.push('flashlight');
    if (caps.kind === 'android' || caps.kind === 'windows') allowedControlActions.push('volume');
    if (caps.kind === 'android') allowedControlActions.push('ringer_mode');
    if (caps.systemDnd) allowedControlActions.push('do_not_disturb');
    if (caps.systemBrightness) allowedControlActions.push('brightness');
    if (caps.kind === 'android' || caps.kind === 'windows') allowedControlActions.push('media_control');
    if (caps.notificationListener) allowedControlActions.push('now_playing');
    allowedControlActions.push('read_clipboard', 'write_clipboard');
    if (caps.kind === 'android') allowedControlActions.push('open_system_panel');
    if (caps.kind === 'android' || caps.kind === 'ios' || caps.kind === 'windows') allowedControlActions.push('battery', 'device_context', 'open_app');
    if (caps.kind === 'android') allowedControlActions.push('list_installed_apps');
    allowedControlActions.push('open_url', 'clock_manage');

    const filtered = ORCHESTRATOR_TOOLS
        .filter(t => selectedNames.has(t.function.name))
        .map(t => {
            if (t.function.name !== 'control_phone' || caps.kind === 'android') return t;
            const fn = t.function as any;
            const desc =
                caps.kind === 'windows'
                    ? 'Bedient deze Windows PC: mastervolume (exact %, harder/zachter/mute/unmute), universele mediatoetsen (play/pause/volgende/vorige/stop), klembord lezen/schrijven, laptop-batterijstatus, Windows-apps en web-URLs openen, en in-app timers/wekkers bekijken of annuleren.'
                    : caps.kind === 'ios'
                        ? 'Bedient deze iPhone/iPad: zaklamp, schermhelderheid, klembord lezen/schrijven, batterijstatus, apps en web-URLs openen, en in-app timers/wekkers bekijken of annuleren.'
                        : 'Bedient klembord, web-URLs en in-app timers/wekkers in de browser.';
            return {
                ...t,
                function: {
                    ...fn,
                    description: desc,
                    parameters: {
                        ...fn.parameters,
                        properties: {
                            ...fn.parameters.properties,
                            action: {
                                ...fn.parameters.properties.action,
                                enum: allowedControlActions
                            }
                        }
                    }
                }
            };
        });
    return includeSettingsTools ? [...filtered, ...BUTLER_SETTINGS_TOOLS] : filtered;
}

interface LLMCallContext {
    tier: QueryComplexityTier;
    effectiveEffort: 'low' | 'medium' | 'high';
    candidateModels: string[];
    hasVisionContent: boolean;
    hasPdfContent?: boolean;
    useNativeGeminiRest?: boolean;
}

// =============================================================
// SOTA Native Gemini REST Adapter (100% Native PDF + Tools + thoughtSignature)
// Activates automatically when provider === 'gemini' and a PDF is attached:
// - <= 15 MB PDF -> inline_data { mime_type: 'application/pdf', data }
// - 15-50 MB PDF -> file_data { mime_type: 'application/pdf', file_uri } (Gemini File API)
// - Full multi-turn ReAct tool calling + verbatim thoughtSignature preservation!
// =============================================================
function sanitizeGeminiSchema(schema: any): any {
    if (!schema || typeof schema !== 'object') return { type: 'OBJECT', properties: {} };
    if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);

    const out: Record<string, any> = {};
    const rawType = typeof schema.type === 'string' ? schema.type.toUpperCase() : '';
    if (rawType && ['OBJECT', 'STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY'].includes(rawType)) {
        out.type = rawType;
    } else if (schema.properties) {
        out.type = 'OBJECT';
    } else if (schema.items) {
        out.type = 'ARRAY';
    } else {
        out.type = 'STRING';
    }

    if (typeof schema.description === 'string' && schema.description) {
        out.description = schema.description;
    }
    if (Array.isArray(schema.enum) && schema.enum.length > 0 && out.type === 'STRING') {
        out.enum = schema.enum.map((v: any) => String(v));
    }
    if (out.type === 'ARRAY' && schema.items) {
        out.items = sanitizeGeminiSchema(schema.items);
    }
    if (out.type === 'OBJECT' && schema.properties && typeof schema.properties === 'object') {
        const props: Record<string, any> = {};
        for (const [k, v] of Object.entries(schema.properties)) {
            props[k] = sanitizeGeminiSchema(v);
        }
        if (Object.keys(props).length > 0) {
            out.properties = props;
        }
    }
    if (Array.isArray(schema.required) && schema.required.length > 0) {
        out.required = schema.required.filter((r: any) => typeof r === 'string');
    }
    return out;
}

function buildGeminiNativePayload(params: {
    model: string;
    messages: any[];
    tools: any[];
    includeTools: boolean;
    effectiveEffort: 'low' | 'medium' | 'high';
    isDeepTurn: boolean;
}): Record<string, any> {
    const systemTexts: string[] = [];
    const contents: Array<{ role: 'user' | 'model'; parts: any[] }> = [];

    const pushTurn = (role: 'user' | 'model', parts: any[]) => {
        if (!parts || parts.length === 0) return;
        const last = contents[contents.length - 1];
        if (last && last.role === role) {
            last.parts.push(...parts);
        } else {
            contents.push({ role, parts: [...parts] });
        }
    };

    for (const msg of params.messages) {
        if (!msg) continue;
        if (msg.role === 'system') {
            if (typeof msg.content === 'string' && msg.content.trim()) {
                systemTexts.push(msg.content.trim());
            }
            continue;
        }

        if (msg.role === 'user') {
            const parts: any[] = [];
            if (typeof msg.content === 'string') {
                if (msg.content.trim()) parts.push({ text: msg.content });
            } else if (Array.isArray(msg.content)) {
                for (const p of msg.content) {
                    if (!p) continue;
                    if (p.type === 'text' && p.text) {
                        parts.push({ text: String(p.text) });
                    } else if (p.type === 'gemini_inline_pdf' && p.data) {
                        parts.push({
                            inline_data: {
                                mime_type: p.mime_type || 'application/pdf',
                                data: p.data
                            }
                        });
                    } else if (p.type === 'gemini_file_pdf' && p.file_uri) {
                        parts.push({
                            file_data: {
                                mime_type: p.mime_type || 'application/pdf',
                                file_uri: p.file_uri
                            }
                        });
                    } else if (p.type === 'image_url' && p.image_url?.url) {
                        const urlStr = String(p.image_url.url);
                        const dataMatch = urlStr.match(/^data:([^;]+);base64,(.+)$/s);
                        if (dataMatch) {
                            parts.push({
                                inline_data: {
                                    mime_type: dataMatch[1],
                                    data: dataMatch[2]
                                }
                            });
                        }
                    }
                }
            }
            pushTurn('user', parts);
            continue;
        }

        if (msg.role === 'assistant') {
            if (Array.isArray(msg._geminiParts) && msg._geminiParts.length > 0) {
                // Verbatim model parts preserve Gemini 3.5+/4 thoughtSignature + functionCall IDs!
                pushTurn('model', msg._geminiParts);
            } else {
                const parts: any[] = [];
                if (typeof msg.content === 'string' && msg.content.trim()) {
                    parts.push({ text: msg.content });
                }
                if (Array.isArray(msg.tool_calls)) {
                    for (const tc of msg.tool_calls) {
                        let parsedArgs: any = {};
                        try { parsedArgs = JSON.parse(tc.function?.arguments || '{}'); } catch { }
                        parts.push({
                            functionCall: {
                                name: tc.function?.name,
                                args: parsedArgs,
                                ...(tc.id ? { id: tc.id } : {})
                            }
                        });
                    }
                }
                pushTurn('model', parts);
            }
            continue;
        }

        if (msg.role === 'tool') {
            let parsedResp: any;
            try {
                const raw = JSON.parse(msg.content || '{}');
                parsedResp = (raw && typeof raw === 'object' && !Array.isArray(raw))
                    ? raw
                    : { result: raw };
            } catch {
                parsedResp = { result: String(msg.content || '') };
            }
            pushTurn('user', [{
                functionResponse: {
                    name: msg.name || 'tool',
                    ...(msg.tool_call_id ? { id: msg.tool_call_id } : {}),
                    response: parsedResp
                }
            }]);
        }
    }

    const generationConfig: Record<string, any> = {
        maxOutputTokens: params.isDeepTurn ? 8192 : 4096
    };
    if (supportsTemperatureParam(params.model)) {
        generationConfig.temperature = 0.3;
    }
    const isLite = isFlashLiteModel(params.model);
    if (supportsReasoningEffort(params.model) && !(isLite && params.effectiveEffort === 'low')) {
        generationConfig.thinkingConfig = {
            thinkingLevel: params.effectiveEffort.toUpperCase()
        };
    }

    const payload: Record<string, any> = {
        contents,
        generationConfig
    };
    if (systemTexts.length > 0) {
        payload.system_instruction = { parts: [{ text: systemTexts.join('\n\n') }] };
    }
    if (params.includeTools && params.tools.length > 0) {
        payload.tools = [{
            functionDeclarations: params.tools.map(t => ({
                name: t.function.name,
                description: t.function.description || '',
                parameters: sanitizeGeminiSchema(t.function.parameters)
            }))
        }];
    }
    return payload;
}

function parseGeminiNativeResponse(raw: any): { choices: Array<{ message: any }> } | null {
    const candidate = raw?.candidates?.[0];
    const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    if (parts.length === 0) return null;

    const textChunks: string[] = [];
    const toolCalls: any[] = [];

    for (let idx = 0; idx < parts.length; idx++) {
        const part = parts[idx];
        if (!part) continue;
        if (part.functionCall && part.functionCall.name) {
            toolCalls.push({
                id: part.functionCall.id || `call_gemini_${Date.now()}_${idx}`,
                type: 'function',
                function: {
                    name: part.functionCall.name,
                    arguments: JSON.stringify(part.functionCall.args || {})
                }
            });
        } else if (typeof part.text === 'string' && !part.thought) {
            textChunks.push(part.text);
        }
    }

    const message: any = {
        role: 'assistant',
        content: textChunks.join('').trim() || null,
        _geminiParts: parts
    };
    if (toolCalls.length > 0) {
        message.tool_calls = toolCalls;
    }
    return { choices: [{ message }] };
}

async function callLLMWithFailover(
    config: AIResolvedConfig,
    messages: any[],
    includeTools: boolean,
    log: (msg: string) => void,
    activeToolsOverride?: any[],
    callContext?: LLMCallContext
): Promise<{ data: any; usedModel: string }> {
    const useNativeGemini = config.provider === 'gemini' && Boolean(callContext?.useNativeGeminiRest);
    const headers: Record<string, string> = {
        'Content-Type': 'application/json'
    };
    if (!useNativeGemini) {
        headers['Authorization'] = `Bearer ${config.apiKey}`;
    }
    if (config.provider === 'openrouter') {
        headers['HTTP-Referer'] = 'https://butler.aiha.app';
        headers['X-Title'] = 'Butler AI App';
    }

    const tier: QueryComplexityTier = callContext?.tier || 'fast';
    const effectiveEffort: 'low' | 'medium' | 'high' =
        callContext?.effectiveEffort || (config.reasoningEffort === 'auto' ? 'low' : config.reasoningEffort);
    const hasVisionContent = Boolean(callContext?.hasVisionContent);
    const hasPdfContent = Boolean(callContext?.hasPdfContent);

    const activeTools = activeToolsOverride || ORCHESTRATOR_TOOLS;
    const baseCandidates = (callContext?.candidateModels && callContext.candidateModels.length > 0)
        ? callContext.candidateModels
        : config.fallbackModels;

    // Order healthy models FIRST; hard-degraded models (404/429/5xx/fast-timeout) move to the back temporarily!
    const healthy = baseCandidates.filter(m => !isModelDegraded(m));
    const degraded = baseCandidates.filter(m => isModelDegraded(m));
    const candidates = [...healthy, ...degraded];
    let lastError = 'Onbekende LLM API fout';

    for (let i = 0; i < candidates.length; i++) {
        const candidateModel = candidates[i];
        const isLastCandidate = i === candidates.length - 1;
        const isDeepTurn = tier === 'deep' || effectiveEffort === 'high' || isHeavyReasoningModel(candidateModel);

        let requestUrl = config.endpoint;
        let body: Record<string, any>;

        if (useNativeGemini) {
            requestUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
            body = buildGeminiNativePayload({
                model: candidateModel,
                messages,
                tools: activeTools,
                includeTools,
                effectiveEffort,
                isDeepTurn
            });
        } else {
            body = {
                model: candidateModel,
                messages,
                // Give deep/high reasoning models ample token headroom so hidden thinking tokens never starve visible output!
                max_tokens: isDeepTurn ? 8192 : 4096
            };

            if (includeTools && activeTools.length > 0) {
                body.tools = activeTools;
                body.tool_choice = 'auto';
            }

            // Gemini 3.5+/3.6+/3.8/4.x deprecate temperature and use reasoning_effort instead!
            if (supportsTemperatureParam(candidateModel)) {
                body.temperature = 0.3;
            }
            // Omit reasoning_effort on ultra-fast flash-lite in low mode -> cuts ~400ms latency!
            const isLite = isFlashLiteModel(candidateModel);
            if (supportsReasoningEffort(candidateModel) && !(isLite && effectiveEffort === 'low')) {
                body.reasoning_effort = effectiveEffort;
            }

            // On OpenRouter, also supply native fallback models array on the first attempt
            if (config.provider === 'openrouter' && i === 0 && candidates.length > 1) {
                body.models = candidates;
            }
        }

        // SOTA Adaptive Timeout: snappy 8s for fast Flash-Lite, 18-30s for smart/vision/Flash, 45-60s for deep/high/Hydrogen/PDF!
        const timeoutMs = getAdaptiveTimeoutMs({
            model: candidateModel,
            effort: effectiveEffort,
            tier,
            hasAttachments: hasVisionContent,
            hasPdf: hasPdfContent,
            isLastCandidate
        });

        try {
            const startedMs = Date.now();
            let httpStatus = 0;
            let data: any = null;
            let errText = '';

            if (Capacitor.isNativePlatform()) {
                // Native Android socket-level timeout (actually closes hung sockets unlike AbortController on CapacitorHttp!)
                const capRes = await CapacitorHttp.post({
                    url: requestUrl,
                    headers,
                    data: body,
                    connectTimeout: 8000,
                    readTimeout: timeoutMs
                });
                httpStatus = capRes.status;
                if (httpStatus >= 200 && httpStatus < 300) {
                    data = typeof capRes.data === 'string' ? JSON.parse(capRes.data) : capRes.data;
                } else {
                    errText = typeof capRes.data === 'string' ? capRes.data : JSON.stringify(capRes.data || '');
                }
            } else {
                const res = await fetchWithTimeout(requestUrl, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(body)
                }, timeoutMs);
                httpStatus = res.status;
                if (res.ok) {
                    data = await res.json();
                } else {
                    errText = await res.text().catch(() => '');
                }
            }

            if (httpStatus >= 200 && httpStatus < 300) {
                clearModelDegraded(candidateModel);
                const normalizedData = useNativeGemini ? parseGeminiNativeResponse(data) : data;
                if (normalizedData?.choices?.[0]?.message) {
                    log(`⚡ ${candidateModel}${useNativeGemini ? ' [native-PDF]' : ''} [${tier}/${effectiveEffort}] antwoordde in ${Date.now() - startedMs}ms`);
                    return { data: normalizedData, usedModel: candidateModel };
                }
                lastError = `Leeg of ongeldig API-antwoord van ${candidateModel}: ${JSON.stringify(data).slice(0, 200)}`;
            } else {
                lastError = `${config.provider.toUpperCase()} (${httpStatus}) op ${candidateModel}: ${errText.slice(0, 250)}`;
                log(`⚠️ Model ${candidateModel} fout (${httpStatus}), schakel direct over...`);

                if (httpStatus === 401 || httpStatus === 403) {
                    throw new Error(lastError);
                }
                if (httpStatus === 404) {
                    markModelDegraded(candidateModel, MODEL_404_COOLDOWN_MS);
                } else if (httpStatus === 429 || httpStatus >= 500) {
                    markModelDegraded(candidateModel, MODEL_COOLDOWN_MS);
                }
            }
        } catch (err: any) {
            const rawMsg = String(err?.message || err || '');
            const isTimeout = err?.name === 'AbortError' || /timeout|timed out/i.test(rawMsg);
            const isConnectTimeout = /connect\s*timed?\s*out|failed\s+to\s+connect|unable\s+to\s+resolve/i.test(rawMsg);
            const msg = isTimeout ? `Timeout (${Math.round(timeoutMs / 1000)}s) bij ${candidateModel}` : rawMsg;
            lastError = msg;
            if (msg.includes('(401)') || msg.includes('(403)')) {
                throw err;
            }
            // Context-aware circuit breaker: ONLY blacklist on connect failures or fast-interactive timeouts.
            // NEVER penalize a model for taking longer during legitimate deep/smart/medium/high/vision/PDF thinking!
            const isFastSimpleTurn =
                tier === 'fast' &&
                effectiveEffort === 'low' &&
                !hasVisionContent &&
                !hasPdfContent &&
                !isHeavyReasoningModel(candidateModel);

            if (isConnectTimeout || (isTimeout && isFastSimpleTurn)) {
                markModelDegraded(candidateModel, MODEL_COOLDOWN_MS);
                log(`⚠️ Failover + circuit breaker (5m) voor ${candidateModel}: ${msg}`);
            } else {
                log(`⚠️ Eenmalige failover zonder circuit breaker voor ${candidateModel}: ${msg}`);
            }
        }
    }

    throw new Error(lastError);
}

export async function runClientReActOrchestrator(
    options: ClientOrchestratorOptions
): Promise<LLMResponse> {
    const config = resolveAIConfig(options.apiKey, options.model, options.provider);
    if (!config.apiKey) {
        throw new Error('NO_API_KEY');
    }

    const actionsTaken: Action[] = [];
    const executionLogs: string[] = [];
    const log = (msg: string) => {
        executionLogs.push(msg);
        logger.info(`[ClientOrchestrator] ${msg}`);
    };

    const hasAttachments = Array.isArray(options.attachments) && options.attachments.length > 0;
    const hasPdfAttachment = hasAttachments && options.attachments!.some(a => a?.kind === 'pdf');
    const useNativeGeminiRest = config.provider === 'gemini' && hasPdfAttachment;

    const includeSettingsTools = shouldLoadSettingsTools(
        options.userMessage,
        options.recentHistory,
        Boolean(options.settingsAssistantMode)
    );

    // SOTA Zero-Latency Complexity Router: classifies query into fast / smart / deep (<1ms)
    const complexity = classifyQueryComplexity({
        userMessage: options.userMessage,
        recentHistory: options.recentHistory,
        hasAttachments,
        settingsAssistantMode: Boolean(options.settingsAssistantMode)
    });

    const effectiveEffort: 'low' | 'medium' | 'high' =
        config.reasoningEffort === 'auto'
            ? complexity.suggestedEffort
            : config.reasoningEffort;

    let activeTier: QueryComplexityTier =
        config.reasoningEffort === 'high'
            ? 'deep'
            : config.reasoningEffort === 'medium' && complexity.tier === 'fast'
                ? 'smart'
                : complexity.tier;

    let adaptiveCandidates = getAdaptiveModelChain(
        config.model,
        config.provider,
        activeTier,
        config.reasoningEffort
    );
    let hasVisionInConversation = hasAttachments;

    const activeTools = selectRelevantTools(options, includeSettingsTools, effectiveEffort);
    const systemPrompt = buildSystemPrompt(
        options,
        includeSettingsTools,
        activeTools.map((t: any) => t?.function?.name).filter(Boolean)
    );

    // Ensure alternating clean message history (no consecutive duplicate roles or empty messages)
    const messages: any[] = [{ role: 'system', content: systemPrompt }];
    for (const h of options.recentHistory) {
        if (!h.content || !h.content.trim()) continue;
        const role = h.role === 'assistant' ? 'assistant' : 'user';
        if (messages.length > 1 && messages[messages.length - 1].role === role) {
            messages[messages.length - 1].content += `\n${h.content}`;
        } else {
            messages.push({ role, content: h.content });
        }
    }
    if (hasAttachments) {
        const parts: any[] = [
            { type: 'text', text: options.userMessage || 'Analyseer deze bijlage en vertel kort wat je ziet.' }
        ];
        for (const att of options.attachments!) {
            if (!att) continue;
            if (att.kind === 'pdf') {
                if (useNativeGeminiRest) {
                    // SOTA Native Gemini PDF:
                    // - <= 15 MB inline base64 -> single-request `inline_data`
                    // - 15-50 MB -> Gemini Resumable File API `file_data` (0 MB WebView RAM on Android!)
                    if (att.fileUri) {
                        parts.push({
                            type: 'gemini_file_pdf',
                            mime_type: 'application/pdf',
                            file_uri: att.fileUri
                        });
                    } else if (att.nativeFilePath || att.rawFile || (att.sizeBytes && att.sizeBytes > 15 * 1024 * 1024)) {
                        log(`📤 Uploading large PDF "${att.fileName || 'document.pdf'}" to Gemini File API...`);
                        const uploaded = await uploadPdfAttachmentToGeminiFileApi(att, config.apiKey);
                        att.fileUri = uploaded.fileUri;
                        log(`✅ Gemini File API ready: ${uploaded.fileUri}`);
                        parts.push({
                            type: 'gemini_file_pdf',
                            mime_type: uploaded.mimeType || 'application/pdf',
                            file_uri: uploaded.fileUri
                        });
                    } else if (att.dataUrl) {
                        const rawB64 = att.dataUrl.includes('base64,') ? att.dataUrl.split('base64,')[1] : att.dataUrl;
                        parts.push({
                            type: 'gemini_inline_pdf',
                            mime_type: 'application/pdf',
                            data: rawB64
                        });
                    }
                } else {
                    // OpenRouter natively supports `{ type: 'file', file: { filename, file_data } }` for PDFs
                    if (att.dataUrl) {
                        parts.push({
                            type: 'file',
                            file: {
                                filename: att.fileName || 'document.pdf',
                                file_data: att.dataUrl
                            }
                        });
                    } else if (Array.isArray(att.pageDataUrls) && att.pageDataUrls.length > 0) {
                        for (const pageUrl of att.pageDataUrls) {
                            parts.push({ type: 'image_url', image_url: { url: pageUrl } });
                        }
                    } else {
                        throw new Error('PDF\'s groter dan 15 MB vereisen Google Gemini als directe AI-provider (voor de Gemini File API).');
                    }
                }
            } else if (att.dataUrl) {
                parts.push({
                    type: 'image_url',
                    image_url: { url: att.dataUrl }
                });
            }
        }
        messages.push({ role: 'user', content: parts });
    } else if (messages.length > 1 && messages[messages.length - 1].role === 'user') {
        messages[messages.length - 1].content += `\n${options.userMessage}`;
    } else {
        messages.push({ role: 'user', content: options.userMessage });
    }

    log(
        `🚀 ReAct v2 [${config.provider.toUpperCase()}${useNativeGeminiRest ? '/NATIVE-PDF' : ''}] Tier: ${activeTier.toUpperCase()} (${complexity.reason}) → ${adaptiveCandidates[0]} (effort: ${effectiveEffort}, tools: ${activeTools.length})`
    );

    const MAX_TURNS = 5;
    let turn = 0;
    let finalResponseText = '';
    let honestyRepairUsed = false;
    const failedToolsThisTurn: FailedToolRecord[] = [];
    const failedToolCounts = new Map<string, number>();

    while (turn < MAX_TURNS) {
        turn++;
        log(`🔄 Turn ${turn}/${MAX_TURNS}...`);

        const { data, usedModel } = await callLLMWithFailover(
            config,
            messages,
            true,
            log,
            activeTools,
            {
                tier: activeTier,
                effectiveEffort,
                candidateModels: adaptiveCandidates,
                hasVisionContent: hasVisionInConversation,
                hasPdfContent: hasPdfAttachment,
                useNativeGeminiRest
            }
        );
        if (turn === 1 && usedModel !== adaptiveCandidates[0]) {
            log(`🔁 Failover actief: gebruikt model ${usedModel}`);
        }

        const assistantMsg = data.choices[0].message;

        // Preserve Gemini thought_signature / reasoning_details intact while ensuring tool_call IDs exist
        if (Array.isArray(assistantMsg.tool_calls) && assistantMsg.tool_calls.length > 0) {
            assistantMsg.tool_calls.forEach((tc: any, idx: number) => {
                if (!tc.id || !tc.id.trim()) {
                    tc.id = `call_${Date.now()}_${idx}`;
                }
            });
            messages.push(assistantMsg);

            log(`🛠️ Executing ${assistantMsg.tool_calls.length} tool call(s) in parallel`);
            const pendingVisionImages: Array<{ entityId: string; dataUrl: string }> = [];

            // Execute all tool calls in this turn IN PARALLEL for minimal latency!
            const toolResults = await Promise.all(
                assistantMsg.tool_calls.map(async (toolCall: any) => {
                    const fnName = toolCall.function?.name || 'unknown';
                    const callId = toolCall.id;
                    let fnArgs: any = {};
                    try {
                        fnArgs = JSON.parse(toolCall.function?.arguments || '{}');
                    } catch (parseErr: any) {
                        return {
                            callId,
                            fnName,
                            result: { error: `Ongeldige JSON in tool-argumenten: ${parseErr?.message}` }
                        };
                    }

                    log(`⚙️ Tool: ${fnName}(${JSON.stringify(fnArgs).slice(0, 150)})`);
                    let toolResult: any;

                    try {
                        if (fnName === 'get_weather') {
                            toolResult = await executeWeatherTool(fnArgs, options.location);
                            actionsTaken.push({
                                type: 'weather',
                                entity_id: 'weather.open_meteo',
                                service: 'weather.get_forecast',
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'google_search') {
                            toolResult = await executeGoogleSearchTool(
                                fnArgs,
                                config,
                                options.language || 'nl-BE',
                                log
                            );
                            actionsTaken.push({
                                type: 'search',
                                entity_id: 'google_search',
                                service: 'google.search',
                                data: {
                                    query: fnArgs.query,
                                    engine: toolResult?.engine,
                                    sources: toolResult?.sources || []
                                },
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'get_energy_prices') {
                            toolResult = await executeEnergyPricesTool(fnArgs, {
                                devices: options.devices,
                                haUrl: options.haUrl,
                                haToken: options.haToken
                            });
                            actionsTaken.push({
                                type: 'energy',
                                entity_id: toolResult?.entity_id || 'sensor.energy_prices',
                                service: 'energy.get_prices',
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'get_entity_state') {
                            toolResult = await executeGetEntityStateTool(fnArgs, {
                                devices: options.devices,
                                haUrl: options.haUrl,
                                haToken: options.haToken
                            });
                        } else if (fnName === 'search_home_entities') {
                            toolResult = await executeSearchEntitiesTool(fnArgs, {
                                devices: options.devices,
                                haUrl: options.haUrl,
                                haToken: options.haToken,
                                connectionId: options.connectionId
                            });
                        } else if (fnName === 'control_home_device') {
                            const devRes = await executeDeviceControl(fnArgs, {
                                haWebSocket: options.haWebSocket,
                                haUrl: options.haUrl,
                                haToken: options.haToken
                            });
                            toolResult = { success: devRes.success, message: devRes.message };
                            actionsTaken.push(devRes.action);
                        } else if (fnName === 'manage_core_memory') {
                            toolResult = await executeCoreMemoryTool(fnArgs, options.connectionId);
                        } else if (fnName === 'get_navigation_eta') {
                            toolResult = await executeNavigationTool(fnArgs, options.location);
                            actionsTaken.push({
                                type: 'navigation',
                                entity_id: 'device.navigation',
                                service: 'navigation.eta',
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'get_ha_history_and_statistics') {
                            if (!options.haUrl || !options.haToken) {
                                toolResult = { error: 'Geen actieve Home Assistant verbinding.' };
                            } else {
                                toolResult = await fetchHAHistory(options.haUrl, options.haToken, fnArgs.entity_id, fnArgs.hours_ago || 24);
                            }
                            actionsTaken.push({
                                type: 'history',
                                entity_id: fnArgs.entity_id,
                                service: 'history.period',
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'get_ha_logbook') {
                            if (!options.haUrl || !options.haToken) {
                                toolResult = { error: 'Geen actieve Home Assistant verbinding.' };
                            } else {
                                toolResult = await fetchHALogbook(options.haUrl, options.haToken, fnArgs.entity_id, fnArgs.hours_ago || 24);
                            }
                            actionsTaken.push({
                                type: 'logbook',
                                entity_id: fnArgs.entity_id || 'logbook',
                                service: 'logbook.get_events',
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'capture_camera_snapshot') {
                            if (!options.haUrl || !options.haToken) {
                                toolResult = { error: 'Geen actieve Home Assistant verbinding.' };
                            } else {
                                const camId = fnArgs.camera_entity_id;
                                const isBaby = /babyfoon|baby|bcare|b-care|meari|babykamer/i.test(camId);
                                const backupCam = isBaby
                                    ? options.devices.find(d => d.entity_id.startsWith('camera.') && d.entity_id !== camId && /babyfoon|baby|bcare|b-care|meari/i.test(`${d.entity_id} ${d.attributes?.friendly_name || ''}`))
                                    : undefined;
                                const tempSens = isBaby
                                    ? options.devices.find(d => d.entity_id.startsWith('sensor.') && /babykamer|babyfoon|bcare|meari/i.test(`${d.entity_id} ${d.attributes?.friendly_name || ''}`) && (d.attributes?.device_class === 'temperature' || /temp/i.test(d.entity_id)))
                                    : undefined;
                                const humSens = isBaby
                                    ? options.devices.find(d => d.entity_id.startsWith('sensor.') && /babykamer|babyfoon|bcare|meari/i.test(`${d.entity_id} ${d.attributes?.friendly_name || ''}`) && (d.attributes?.device_class === 'humidity' || /humid|vocht/i.test(d.entity_id)))
                                    : undefined;

                                const snap = await fetchHACameraSnapshot(options.haUrl, options.haToken, camId);
                                // Queue real multimodal image block for Gemini vision (NEVER dump base64 into tool JSON!)
                                pendingVisionImages.push({ entityId: snap.entity_id, dataUrl: snap.dataUrl });
                                toolResult = {
                                    success: true,
                                    entity_id: snap.entity_id,
                                    message: `Live snapshot van ${snap.entity_id} opgehaald. Het beeld wordt direct meegestuurd voor visuele analyse.`
                                };
                                actionsTaken.push({
                                    type: 'camera',
                                    entity_id: snap.entity_id,
                                    service: 'camera.snapshot',
                                    data: {
                                        entity_id: snap.entity_id,
                                        backup_entity_id: backupCam?.entity_id,
                                        temp_entity_id: tempSens?.entity_id,
                                        humidity_entity_id: humSens?.entity_id,
                                        snapshot_data_url: snap.dataUrl,
                                        has_image: true
                                    },
                                    result: 'success',
                                    executedLocally: true
                                });
                            }
                        } else if (fnName === 'open_camera_stream') {
                            if (!options.haUrl || !options.haToken) {
                                toolResult = { error: 'Geen actieve Home Assistant verbinding.' };
                            } else {
                                let primaryCamId = String(fnArgs.camera_entity_id || '').trim();
                                const allCams = options.devices.filter(d => d.entity_id.startsWith('camera.'));
                                const isBabyReq = /babyfoon|baby|bcare|b-care|meari|babykamer/i.test(`${primaryCamId} ${fnArgs.title || ''}`);
                                if (isBabyReq) {
                                    // Always prefer 100% local ONVIF/go2rtc camera (e.g. camera.babyfoon_lokaal) as primary for ultra-low latency!
                                    const localBaby = allCams.find(d => /lokaal|local|onvif|rtsp/i.test(`${d.entity_id} ${d.attributes?.friendly_name || ''}`) && /baby|bcare|meari/i.test(`${d.entity_id} ${d.attributes?.friendly_name || ''}`));
                                    if (localBaby) primaryCamId = localBaby.entity_id;
                                }
                                let backupCamId = String(fnArgs.backup_camera_entity_id || '').trim() || undefined;
                                if (!backupCamId && isBabyReq) {
                                    const backup = allCams.find(d => d.entity_id !== primaryCamId && /baby|bcare|b-care|meari/i.test(`${d.entity_id} ${d.attributes?.friendly_name || ''}`));
                                    backupCamId = backup?.entity_id;
                                }
                                const tempSens = isBabyReq
                                    ? options.devices.find(d => d.entity_id.startsWith('sensor.') && /babykamer|babyfoon|bcare|meari/i.test(`${d.entity_id} ${d.attributes?.friendly_name || ''}`) && (d.attributes?.device_class === 'temperature' || /temp/i.test(d.entity_id)))
                                    : undefined;
                                const humSens = isBabyReq
                                    ? options.devices.find(d => d.entity_id.startsWith('sensor.') && /babykamer|babyfoon|bcare|meari/i.test(`${d.entity_id} ${d.attributes?.friendly_name || ''}`) && (d.attributes?.device_class === 'humidity' || /humid|vocht/i.test(d.entity_id)))
                                    : undefined;

                                const matchedDev = allCams.find(d => d.entity_id === primaryCamId);
                                const streamTitle = fnArgs.title || matchedDev?.attributes?.friendly_name || (isBabyReq ? 'Babyfoon Live' : primaryCamId);

                                toolResult = {
                                    success: true,
                                    entity_id: primaryCamId,
                                    backup_entity_id: backupCamId,
                                    title: streamTitle,
                                    temp_entity_id: tempSens?.entity_id,
                                    humidity_entity_id: humSens?.entity_id,
                                    temperature: tempSens ? `${tempSens.state}${tempSens.attributes?.unit_of_measurement || '°C'}` : undefined,
                                    message: `Live WebRTC video- en audiofeed voor ${streamTitle} (${primaryCamId}) gestart.`
                                };
                                actionsTaken.push({
                                    type: 'camera_live',
                                    entity_id: primaryCamId,
                                    service: 'camera.webrtc_stream',
                                    data: toolResult,
                                    result: 'success',
                                    executedLocally: true
                                });
                            }
                        } else if (fnName === 'manage_todo_list') {
                            const source: 'auto' | 'ha' | 'google' = fnArgs.source || 'auto';
                            const hasHATodo = Boolean(
                                options.haUrl &&
                                options.haToken &&
                                (fnArgs.list_entity_id || options.devices.some(d => d.entity_id.startsWith('todo.')))
                            );
                            const useGoogle = source === 'google' || fnArgs.action === 'list_lists' || (source === 'auto' && !hasHATodo);

                            if (useGoogle) {
                                toolResult = await manageGoogleTasks({
                                    action: fnArgs.action,
                                    list_id: fnArgs.list_id,
                                    item: fnArgs.item,
                                    items: fnArgs.items,
                                    due_date: fnArgs.due_date
                                });
                                // Normalize pending_items for Todo UI widget compatibility
                                if (Array.isArray(toolResult?.tasks)) {
                                    toolResult.pending_items = toolResult.tasks.map((t: any) => ({ summary: t.title, id: t.id }));
                                    toolResult.list_entity_id = 'Google Tasks';
                                } else if (Array.isArray(toolResult?.items)) {
                                    toolResult.pending_items = toolResult.items.map((title: string) => ({ summary: title }));
                                    toolResult.list_entity_id = 'Google Tasks';
                                }
                            } else if (!options.haUrl || !options.haToken) {
                                toolResult = { error: 'Geen actieve Home Assistant verbinding en Google Tasks niet geselecteerd.' };
                            } else if (fnArgs.action === 'list') {
                                const haRes: any = await fetchHATodoItems(options.haUrl, options.haToken, fnArgs.list_entity_id);
                                if (source === 'auto') {
                                    const gRes: any = await manageGoogleTasks({ action: 'list', list_id: fnArgs.list_id }).catch(() => null);
                                    if (gRes && Array.isArray(gRes.tasks) && gRes.tasks.length > 0) {
                                        toolResult = {
                                            ...haRes,
                                            google_tasks: gRes.tasks
                                        };
                                    } else {
                                        toolResult = haRes;
                                    }
                                } else {
                                    toolResult = haRes;
                                }
                            } else if (fnArgs.action === 'add_many') {
                                if (!Array.isArray(fnArgs.items) || fnArgs.items.length === 0) {
                                    toolResult = { error: 'Geef minstens één item mee in items om toe te voegen.' };
                                } else {
                                    let targetList = fnArgs.list_entity_id;
                                    if (!targetList) {
                                        const discovered = await fetchHATodoItems(options.haUrl, options.haToken);
                                        targetList = (discovered as any)?.list_entity_id || 'todo.shopping_list';
                                    }
                                    const addedItems: string[] = [];
                                    for (const rawItem of fnArgs.items.slice(0, 30)) {
                                        const clean = String(rawItem || '').trim();
                                        if (!clean) continue;
                                        await manageHATodoItem(options.haUrl, options.haToken, 'add', {
                                            listEntityId: targetList,
                                            item: clean
                                        });
                                        addedItems.push(clean);
                                    }
                                    toolResult = {
                                        success: true,
                                        action: 'add_many',
                                        list_entity_id: targetList,
                                        added_count: addedItems.length,
                                        pending_items: addedItems.map(summary => ({ summary }))
                                    };
                                }
                            } else {
                                if (!fnArgs.item || !String(fnArgs.item).trim()) {
                                    toolResult = { error: `Geef een item-naam mee voor actie "${fnArgs.action}".` };
                                } else {
                                    let targetList = fnArgs.list_entity_id;
                                    if (!targetList) {
                                        const discovered = await fetchHATodoItems(options.haUrl, options.haToken);
                                        targetList = (discovered as any)?.list_entity_id || 'todo.shopping_list';
                                    }
                                    toolResult = await manageHATodoItem(options.haUrl, options.haToken, fnArgs.action, {
                                        listEntityId: targetList,
                                        item: fnArgs.item
                                    });
                                }
                            }
                            actionsTaken.push({
                                type: 'todo',
                                entity_id: toolResult?.list_entity_id || fnArgs.list_entity_id || (useGoogle ? 'Google Tasks' : 'todo.shopping_list'),
                                service: `todo.${fnArgs.action}`,
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'manage_calendar' || fnName === 'get_calendar_events') {
                            const calAction = fnName === 'get_calendar_events' ? 'list' : (fnArgs.action || 'list');
                            if (calAction === 'list') {
                                const days = fnArgs.days_ahead || 7;
                                const [haRes, gRes] = await Promise.all([
                                    options.haUrl && options.haToken
                                        ? fetchHACalendarEvents(options.haUrl, options.haToken, fnArgs.calendar_entity_id, days).catch((e: any) => ({ error: e?.message, events: [] }))
                                        : Promise.resolve({ events: [] } as any),
                                    fnArgs.calendar_entity_id
                                        ? Promise.resolve({ events: [] } as any)
                                        : listGoogleCalendarEvents(days, 25).catch((e: any) => ({ error: e?.message, events: [] }))
                                ]);
                                const haEvents = Array.isArray(haRes?.events) ? haRes.events : [];
                                const gEvents = Array.isArray(gRes?.events) ? gRes.events : [];
                                const merged = [...gEvents, ...haEvents].sort((a: any, b: any) => {
                                    const ta = new Date(a?.start || 0).getTime() || 0;
                                    const tb = new Date(b?.start || 0).getTime() || 0;
                                    return ta - tb;
                                });
                                const sources: string[] = [];
                                if (gEvents.length > 0 || (!gRes?.error && !fnArgs.calendar_entity_id)) sources.push('Google Calendar');
                                if (haEvents.length > 0 || (options.haUrl && options.haToken && !haRes?.error)) sources.push('Home Assistant');

                                if (merged.length === 0 && gRes?.needs_oauth && (!options.haUrl || !options.haToken)) {
                                    toolResult = { error: gRes.error, needs_oauth: true, events: [] };
                                } else {
                                    toolResult = {
                                        sources,
                                        days_ahead: days,
                                        total_events: merged.length,
                                        events: merged.slice(0, 30),
                                        google_calendar_note: gRes?.needs_oauth ? gRes.error : undefined
                                    };
                                }
                            } else if (calAction === 'create') {
                                toolResult = await createGoogleCalendarEvent({
                                    summary: fnArgs.summary || 'Afspraak',
                                    start_time: fnArgs.start_time,
                                    duration_minutes: fnArgs.duration_minutes,
                                    all_day: fnArgs.all_day === true,
                                    end_date: fnArgs.end_date,
                                    location: fnArgs.location,
                                    description: fnArgs.description
                                });
                            } else if (calAction === 'update') {
                                toolResult = await updateGoogleCalendarEvent({
                                    event_id: fnArgs.event_id,
                                    summary: fnArgs.summary,
                                    start_time: fnArgs.start_time,
                                    duration_minutes: fnArgs.duration_minutes,
                                    all_day: fnArgs.all_day,
                                    end_date: fnArgs.end_date,
                                    location: fnArgs.location,
                                    description: fnArgs.description
                                });
                            } else if (calAction === 'delete') {
                                toolResult = await deleteGoogleCalendarEvent(fnArgs.event_id);
                            } else {
                                toolResult = { error: `Onbekende agenda-actie: ${calAction}` };
                            }
                            actionsTaken.push({
                                type: 'calendar',
                                entity_id: fnArgs.calendar_entity_id || 'calendar.unified',
                                service: `calendar.${calAction}`,
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'control_phone') {
                            const act = fnArgs.action;
                            if (act === 'flashlight') {
                                toolResult = await setPhoneFlashlight(fnArgs.flashlight_mode || 'toggle');
                            } else if (act === 'volume') {
                                toolResult = await setPhoneVolume({
                                    stream: fnArgs.volume_stream || 'media',
                                    percent: fnArgs.volume_percent,
                                    direction: fnArgs.volume_direction
                                });
                            } else if (act === 'ringer_mode') {
                                toolResult = await setPhoneRingerMode(fnArgs.ringer_mode || 'vibrate');
                            } else if (act === 'do_not_disturb') {
                                const dndRes: any = await setPhoneDoNotDisturb(fnArgs.dnd_mode || 'on');
                                toolResult = dndRes;
                                if (dndRes?.permissionRequired === 'dnd') {
                                    actionsTaken.push({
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
                                    });
                                }
                            } else if (act === 'brightness') {
                                const brRes: any = await setPhoneScreenBrightness({
                                    percent: fnArgs.brightness_percent,
                                    auto: fnArgs.brightness_auto
                                });
                                toolResult = brRes;
                                if (brRes?.permissionRequired === 'write_settings') {
                                    actionsTaken.push({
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
                                    });
                                }
                            } else if (act === 'media_control') {
                                toolResult = await controlLocalMediaPlayback(fnArgs.media_command || 'play_pause');
                            } else if (act === 'now_playing') {
                                toolResult = await getLocalNowPlaying();
                            } else if (act === 'read_clipboard') {
                                toolResult = await readPhoneClipboard();
                            } else if (act === 'write_clipboard') {
                                toolResult = await writePhoneClipboard(fnArgs.clipboard_text || '');
                            } else if (act === 'open_system_panel') {
                                toolResult = await openPhoneSystemPanel(fnArgs.panel || 'internet');
                            } else if (act === 'battery') {
                                toolResult = await getPhoneBatteryStatus();
                            } else if (act === 'device_context') {
                                toolResult = (await getPhoneDeviceContext()) || { error: 'Toestelcontext alleen beschikbaar op Android.' };
                            } else if (act === 'list_installed_apps') {
                                toolResult = await listPhoneInstalledApps(fnArgs.query);
                            } else if (act === 'clock_manage') {
                                toolResult = await manageNativeClock(fnArgs.clock_action || 'show_alarms', fnArgs.alarm_label);
                            } else if (act === 'open_app') {
                                const targetApp = (fnArgs.app_name || '').trim();
                                if (targetApp.toLowerCase() === 'youtube' && fnArgs.query) {
                                    const ytSearch = await searchYouTubeVideos(fnArgs.query, 3).catch(() => null);
                                    const topVid = ytSearch?.videos?.[0];
                                    const appRes = await openPhoneApp('youtube', fnArgs.query, topVid?.video_id);
                                    toolResult = {
                                        ...appRes,
                                        title: topVid?.title,
                                        channel: topVid?.channel,
                                        video_id: topVid?.video_id,
                                        url: topVid?.url || `https://www.youtube.com/results?search_query=${encodeURIComponent(fnArgs.query)}`
                                    };
                                } else {
                                    toolResult = await openPhoneApp(targetApp, fnArgs.query);
                                }
                            } else if (act === 'open_url') {
                                toolResult = await openExternalUrl(fnArgs.url || '');
                            } else {
                                toolResult = { error: `Onbekende telefoonactie: ${act}` };
                            }
                            actionsTaken.push({
                                type: 'phone_control',
                                entity_id: `phone.${act || 'control'}`,
                                service: `phone.${act || 'control'}`,
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'manage_phone_notifications') {
                            const act = fnArgs.action;
                            if (act === 'list') {
                                const notifRes = await getActivePhoneNotifications({
                                    limit: fnArgs.limit || 25,
                                    appFilter: fnArgs.app_filter
                                });
                                toolResult = notifRes;
                                if (notifRes.accessRequired) {
                                    actionsTaken.push({
                                        type: 'phone_permission_card',
                                        entity_id: 'permission.notifications',
                                        service: 'permission.notifications',
                                        data: {
                                            permission: 'notifications',
                                            title: 'Notificatie-toegang inschakelen',
                                            description: 'Geef Butler eenmalig Notificatie-toegang zodat hij meldingen kan samenvatten, direct kan antwoorden op berichten en actuele muziek kan lezen (0% batterij-impact).',
                                            button_label: '🔔 Open Notificatie-toegang'
                                        },
                                        result: 'pending',
                                        executedLocally: true
                                    });
                                }
                            } else if (act === 'propose_reply') {
                                if (!fnArgs.notification_key || !fnArgs.reply_message) {
                                    toolResult = { error: 'notification_key en reply_message zijn verplicht. Roep eerst action="list" aan om de key op te halen.' };
                                } else {
                                    const proposalData = {
                                        proposal_id: `reply_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                                        key: String(fnArgs.notification_key),
                                        recipient_name: String(fnArgs.recipient_name || 'Contact'),
                                        app_name: String(fnArgs.app_name || 'Bericht'),
                                        reply_message: String(fnArgs.reply_message)
                                    };
                                    actionsTaken.push({
                                        type: 'notification_reply_proposal',
                                        entity_id: proposalData.proposal_id,
                                        service: 'notifications.propose_reply',
                                        data: proposalData,
                                        result: 'pending',
                                        executedLocally: true
                                    });
                                    toolResult = {
                                        proposed: true,
                                        ...proposalData,
                                        instruction: 'De bevestigingskaart om direct te antwoorden staat nu klaar. Vraag de gebruiker om op Verstuur te tikken.'
                                    };
                                }
                            } else if (act === 'dismiss') {
                                const dismRes = await dismissPhoneNotifications({
                                    keys: Array.isArray(fnArgs.notification_keys) ? fnArgs.notification_keys : [],
                                    promoOnly: Boolean(fnArgs.promo_only)
                                });
                                toolResult = dismRes;
                                actionsTaken.push({
                                    type: 'phone_control',
                                    entity_id: 'phone.dismiss_notifications',
                                    service: 'phone.dismiss_notifications',
                                    data: dismRes,
                                    result: dismRes.success ? 'success' : 'error',
                                    executedLocally: true
                                });
                            } else {
                                toolResult = { error: `Onbekende notificatie-actie: ${act}` };
                            }
                        } else if (fnName === 'lookup_phone_contact') {
                            if (fnArgs.action === 'upcoming_birthdays') {
                                const list = await findUpcomingBirthdays(Number(fnArgs.within_days) || 30);
                                toolResult = { count: list.length, upcoming_birthdays: list };
                            } else {
                                const contact = await findContactDetails(String(fnArgs.name || ''), false);
                                toolResult = contact
                                    ? { found: true, contact }
                                    : { found: false, message: `Geen contact gevonden voor "${fnArgs.name || ''}".` };
                            }
                        } else if (fnName === 'cooking_assistant') {
                            toolResult = executeCookingAssistant(fnArgs);
                            actionsTaken.push({
                                type: 'cooking',
                                entity_id: toolResult?.recipe_id || 'cooking.session',
                                service: `cooking.${fnArgs.action}`,
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'manage_google_docs') {
                            toolResult = await manageGoogleDocs(fnArgs);
                            actionsTaken.push({
                                type: 'google_docs',
                                entity_id: toolResult?.id || 'google.docs',
                                service: `docs.${fnArgs.action}`,
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'manage_google_sheets') {
                            toolResult = await manageGoogleSheets(fnArgs);
                            actionsTaken.push({
                                type: 'google_sheets',
                                entity_id: toolResult?.id || 'google.sheets',
                                service: `sheets.${fnArgs.action}`,
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'manage_email') {
                            toolResult = await manageGmail(fnArgs);
                            actionsTaken.push({
                                type: 'gmail',
                                entity_id: toolResult?.id || 'gmail',
                                service: `gmail.${fnArgs.action}`,
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'control_media_services') {
                            if (fnArgs.service === 'spotify') {
                                const cmd = (['status', 'play', 'pause', 'next', 'previous', 'volume'].includes(fnArgs.command)
                                    ? fnArgs.command
                                    : 'play') as 'status' | 'play' | 'pause' | 'next' | 'previous' | 'volume';
                                if (fnArgs.open_directly) {
                                    toolResult = await openPhoneApp('spotify', fnArgs.query);
                                } else {
                                    toolResult = await controlSpotify({
                                        command: cmd,
                                        query: fnArgs.query,
                                        volume_percent: fnArgs.volume_percent
                                    });
                                    // SOTA Spotify Free & Offline fallback:
                                    // - For `play` with query on ANY Spotify API error (403 Premium required, no_active_device, needs_oauth): launch Spotify directly via Android MEDIA_PLAY_FROM_SEARCH!
                                    // - For `pause`/`next`/`previous`/`play` (no query) on ANY Spotify API error: dispatch universal Android hardware media keys!
                                    const spotifyFailed = Boolean(toolResult?.error || toolResult?.no_active_device || toolResult?.needs_oauth);
                                    if (spotifyFailed && cmd === 'play' && fnArgs.query) {
                                        const appRes = await openPhoneApp('spotify', fnArgs.query);
                                        if (appRes.success) {
                                            toolResult = {
                                                success: true,
                                                opened_app_fallback: true,
                                                playing: Boolean(appRes.playing),
                                                query: fnArgs.query,
                                                message: `Spotify direct geopend en afspelen gestart voor "${fnArgs.query}".`
                                            };
                                        }
                                    } else if (spotifyFailed && (cmd === 'pause' || cmd === 'next' || cmd === 'previous' || (cmd === 'play' && !fnArgs.query))) {
                                        const localMediaRes: any = await controlLocalMediaPlayback(cmd);
                                        if (localMediaRes && !localMediaRes.error) {
                                            toolResult = {
                                                success: true,
                                                local_media_fallback: true,
                                                command: cmd,
                                                message: `Mediabediening (${cmd}) lokaal op je telefoon uitgevoerd.`
                                            };
                                        }
                                    }
                                }
                            } else {
                                // YouTube: resolve top video first, then immediately start playing it in the YouTube app!
                                const shouldAutoPlay = fnArgs.command === 'play' || fnArgs.command === 'open' || Boolean(fnArgs.open_directly);
                                if (shouldAutoPlay) {
                                    const searchRes = fnArgs.query ? await searchYouTubeVideos(fnArgs.query, 3).catch(() => null) : null;
                                    const topVideo = searchRes?.videos?.[0];
                                    const appRes = await openPhoneApp('youtube', fnArgs.query, topVideo?.video_id);
                                    toolResult = {
                                        ...appRes,
                                        ...(searchRes || {}),
                                        playing: Boolean(appRes?.playing || topVideo?.video_id),
                                        title: topVideo?.title || fnArgs.query,
                                        channel: topVideo?.channel,
                                        video_id: topVideo?.video_id,
                                        url: topVideo?.url || `https://www.youtube.com/results?search_query=${encodeURIComponent(fnArgs.query || '')}`
                                    };
                                } else {
                                    toolResult = await searchYouTubeVideos(fnArgs.query || '', 5);
                                }
                            }
                            actionsTaken.push({
                                type: fnArgs.service === 'spotify' ? 'spotify' : 'youtube',
                                entity_id: `media.${fnArgs.service}`,
                                service: `${fnArgs.service}.${fnArgs.command}`,
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'communicate_with_contact') {
                            toolResult = await communicateWithContact({
                                channel: fnArgs.channel || 'whatsapp',
                                contact_name: fnArgs.contact_name,
                                phone: fnArgs.phone,
                                message: fnArgs.message
                            });
                            actionsTaken.push({
                                type: 'communicate',
                                entity_id: `contact.${fnArgs.channel || 'whatsapp'}`,
                                service: `communicate.${fnArgs.channel || 'whatsapp'}`,
                                data: toolResult,
                                result: toolResult?.error ? 'error' : 'success',
                                executedLocally: true
                            });
                        } else if (fnName === 'create_home_assistant_automation') {
                            const validation = normalizeAndValidateHAAutomation(fnArgs, options.devices);
                            if (!validation.valid || !validation.config) {
                                logger.warn('⚠️ Automation validation failed before HA POST:', validation.errors);
                                toolResult = {
                                    success: false,
                                    saved: false,
                                    verified_in_ha: false,
                                    error: `Automatisering ongeldig: ${validation.errors.join(' | ')}`,
                                    validation_errors: validation.errors,
                                    instruction: 'Corrigeer alle bovenstaande validatiefouten en roep create_home_assistant_automation opnieuw aan. Beweer NIET dat de automatisering actief is.'
                                };
                            } else {
                                const cleanConfig = { ...validation.config, trigger: [...validation.config.trigger] };

                                // 1. Deduplicate: if a Butler automation with the exact same alias already exists, update it in-place instead of creating _2/_3 duplicates
                                const existingSameAlias = options.devices.find(
                                    (d) =>
                                        d.entity_id.startsWith('automation.') &&
                                        String(d.attributes?.friendly_name || '').trim().toLowerCase() === cleanConfig.alias.trim().toLowerCase() &&
                                        typeof d.attributes?.id === 'string' &&
                                        d.attributes.id.startsWith('butler_auto_')
                                );
                                if (existingSameAlias?.attributes?.id) {
                                    cleanConfig.id = existingSameAlias.attributes.id;
                                }

                                // 2. SOTA Presence Intelligence: auto co-trigger with `device_tracker.butler_phone` + detect stale trackers!
                                const butlerTracker = options.devices.find(
                                    (d) => d.entity_id === 'device_tracker.butler_phone' || d.entity_id.startsWith('device_tracker.butler_')
                                );
                                const presenceTriggers = cleanConfig.trigger.filter(
                                    (t: any) =>
                                        t.platform === 'state' &&
                                        typeof t.entity_id === 'string' &&
                                        (t.entity_id.startsWith('person.') || t.entity_id.startsWith('device_tracker.'))
                                );

                                let addedButlerCoTrigger = false;
                                if (butlerTracker && presenceTriggers.length > 0) {
                                    const alreadyTargetsButler = cleanConfig.trigger.some(
                                        (t: any) => t.entity_id === butlerTracker.entity_id
                                    );
                                    if (!alreadyTargetsButler) {
                                        const refTrig = presenceTriggers[0];
                                        cleanConfig.trigger.push({
                                            platform: 'state',
                                            entity_id: butlerTracker.entity_id,
                                            ...(refTrig.to !== undefined ? { to: refTrig.to } : {}),
                                            ...(refTrig.from !== undefined ? { from: refTrig.from } : (refTrig.to === 'home' ? { from: 'not_home' } : {}))
                                        });
                                        addedButlerCoTrigger = true;
                                    }
                                }

                                const staleWarnings: string[] = [];
                                const nowMs = Date.now();
                                for (const pt of presenceTriggers) {
                                    const dev = options.devices.find((d) => d.entity_id === pt.entity_id);
                                    if (!dev) continue;
                                    const sourceTrackerId = typeof dev.attributes?.source === 'string' ? dev.attributes.source : null;
                                    const sourceDev = sourceTrackerId ? options.devices.find((d) => d.entity_id === sourceTrackerId) : null;
                                    const refUpdatedStr = (sourceDev as any)?.last_updated || (dev as any).last_updated || (dev as any).last_changed;
                                    const updatedMs = refUpdatedStr ? Date.parse(refUpdatedStr) : NaN;
                                    const ageHours = Number.isFinite(updatedMs) ? Math.round((nowMs - updatedMs) / 3600000) : null;

                                    if (ageHours !== null && ageHours >= 12) {
                                        staleWarnings.push(
                                            `${pt.entity_id}${sourceTrackerId ? ` (bron: ${sourceTrackerId})` : ''} heeft al ${ageHours >= 48 ? `${Math.round(ageHours / 24)} dagen` : `${ageHours} uur`} geen locatie-update meer ontvangen en staat momenteel op "${dev.state}".`
                                        );
                                    } else if (pt.to === 'home' && dev.state === 'home' && !butlerTracker) {
                                        staleWarnings.push(
                                            `${pt.entity_id} staat momenteel al op "home" — de trigger gaat pas af nadat je eerst buiten de thuiszone ("not_home") geregistreerd bent.`
                                        );
                                    }
                                }

                                const presenceHealthWarning = (presenceTriggers.length > 0 && (staleWarnings.length > 0 || !butlerTracker))
                                    ? {
                                        butler_sota_presence_active: Boolean(butlerTracker),
                                        co_triggered_with: addedButlerCoTrigger && butlerTracker ? butlerTracker.entity_id : null,
                                        warnings: staleWarnings,
                                        recommendation: !butlerTracker
                                            ? 'Schakel Butler SOTA Aanwezigheidsdetectie (Geofence + Thuis-Wi-Fi) in bij Instellingen zodat thuiskomst binnen 1–2 seconden werkt zonder afhankelijkheid van de HA Companion App.'
                                            : 'Butler SOTA Aanwezigheidsdetectie is automatisch als extra trigger toegevoegd.'
                                    }
                                    : null;

                                const shouldSaveNow = fnArgs.save_immediately !== false && Boolean(options.haUrl && options.haToken);

                                if (shouldSaveNow) {
                                    try {
                                        const saved = await saveHAAutomation(options.haUrl!, options.haToken!, cleanConfig);
                                        const cardData = {
                                            ...saved.config,
                                            verified_in_ha: true,
                                            saved_in_ha: true,
                                            repairs: saved.repairs
                                        };
                                        toolResult = {
                                            success: true,
                                            saved: true,
                                            verified_in_ha: true,
                                            automation_id: saved.automation_id,
                                            alias: saved.alias,
                                            config: saved.config,
                                            repairs: saved.repairs,
                                            ...(presenceHealthWarning ? { presence_health_warning: presenceHealthWarning } : {}),
                                            message: saved.message
                                        };
                                        actionsTaken.push({
                                            type: 'automation',
                                            entity_id: saved.automation_id,
                                            service: 'automation.create',
                                            data: cardData,
                                            result: 'success',
                                            executedLocally: true
                                        });
                                        // If a presence tracker is stale and Butler SOTA Presence isn't active yet, surface a 1-tap setup card right below!
                                        if (presenceHealthWarning && !butlerTracker && staleWarnings.length > 0) {
                                            const setupDef = SECURE_SETUP_TARGETS.presence_setup;
                                            actionsTaken.push({
                                                type: 'secure_setup',
                                                entity_id: 'settings.presence_setup',
                                                service: 'settings.open_secure_setup',
                                                data: {
                                                    target: 'presence_setup',
                                                    icon: setupDef.icon,
                                                    title: setupDef.title,
                                                    button_label: setupDef.buttonLabel,
                                                    explanation: staleWarnings[0] + ' ' + setupDef.plainExplanation,
                                                    security_note: setupDef.securityNote
                                                },
                                                result: 'pending',
                                                executedLocally: true
                                            });
                                        }
                                    } catch (haErr: any) {
                                        const errMsg = haErr?.message || String(haErr);
                                        logger.error('❌ Live saveHAAutomation rejected by HA:', errMsg);
                                        toolResult = {
                                            success: false,
                                            saved: false,
                                            verified_in_ha: false,
                                            error: errMsg,
                                            attempted_config: cleanConfig,
                                            instruction: 'Home Assistant weigerde deze configuratie. Lees de exacte foutmelding hierboven, corrigeer de structuur/entity_id/action en roep create_home_assistant_automation opnieuw aan. Beweer NOOIT dat het gelukt is zolang verified_in_ha niet true is!'
                                        };
                                    }
                                } else {
                                    const draftData = {
                                        ...cleanConfig,
                                        verified_in_ha: false,
                                        saved_in_ha: false,
                                        ready_for_user_review: true
                                    };
                                    toolResult = {
                                        ...draftData,
                                        saved: false,
                                        message: 'Concept-automatisering gevalideerd en klaargezet voor activatie door de gebruiker (nog NIET actief in Home Assistant totdat de gebruiker op Activeer klikt).'
                                    };
                                    actionsTaken.push({
                                        type: 'automation',
                                        entity_id: cleanConfig.id,
                                        service: 'automation.create',
                                        data: draftData,
                                        result: 'pending',
                                        executedLocally: true
                                    });
                                }
                            }
                        } else if (fnName === 'set_timer_or_alarm') {
                            if (fnArgs.kind === 'timer') {
                                const secs = Math.max(1, Number(fnArgs.duration_seconds) || 60);
                                actionsTaken.push({
                                    type: 'set_timer',
                                    entity_id: 'device.timer',
                                    service: 'timer.start',
                                    data: { duration: secs, message: fnArgs.label || 'Butler Timer' },
                                    result: 'success',
                                    executedLocally: false
                                });
                                toolResult = { success: true, kind: 'timer', duration_seconds: secs, label: fnArgs.label || 'Butler Timer' };
                            } else {
                                const hour = Number(fnArgs.hour);
                                const minute = Number(fnArgs.minute) || 0;
                                if (!Number.isFinite(hour) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
                                    toolResult = { error: 'Ongeldige wekkertijd (uur 0-23, minuut 0-59).' };
                                } else {
                                    // Normalize optional repeating alarm days to Android Calendar.DAY_OF_WEEK (1=Sun..7=Sat)
                                    const rawDays: any[] = Array.isArray(fnArgs.days) ? fnArgs.days : [];
                                    const dayMap: Record<string, number[]> = {
                                        '1': [1], zo: [1], zondag: [1], sun: [1], sunday: [1],
                                        '2': [2], ma: [2], maandag: [2], mon: [2], monday: [2],
                                        '3': [3], di: [3], dinsdag: [3], tue: [3], tuesday: [3],
                                        '4': [4], wo: [4], woensdag: [4], wed: [4], wednesday: [4],
                                        '5': [5], do: [5], donderdag: [5], thu: [5], thursday: [5],
                                        '6': [6], vr: [6], vrijdag: [6], fri: [6], friday: [6],
                                        '7': [7], za: [7], zaterdag: [7], sat: [7], saturday: [7],
                                        werkdagen: [2, 3, 4, 5, 6], weekdays: [2, 3, 4, 5, 6],
                                        weekend: [1, 7], elke_dag: [1, 2, 3, 4, 5, 6, 7], daily: [1, 2, 3, 4, 5, 6, 7]
                                    };
                                    const normalizedDays = Array.from(new Set(
                                        rawDays.flatMap((d: any) => {
                                            const k = String(d || '').trim().toLowerCase().replace(/\s+/g, '_');
                                            return dayMap[k] || [];
                                        })
                                    )).sort((a, b) => a - b);

                                    actionsTaken.push({
                                        type: 'set_alarm',
                                        entity_id: 'device.alarm',
                                        service: 'alarm.set',
                                        data: {
                                            hour,
                                            minute,
                                            message: fnArgs.label || 'Butler Wekker',
                                            ...(normalizedDays.length > 0 ? { days: normalizedDays } : {})
                                        },
                                        result: 'success',
                                        executedLocally: false
                                    });
                                    toolResult = {
                                        success: true,
                                        kind: 'alarm',
                                        hour,
                                        minute,
                                        ...(normalizedDays.length > 0 ? { days: normalizedDays } : {}),
                                        label: fnArgs.label || 'Butler Wekker'
                                    };
                                }
                            }
                        } else if (fnName === 'create_graph') {
                            const chartType: UniversalChartType = normalizeChartType(fnArgs.chart_type);
                            const SNAPSHOT_DEFAULT_TYPES = new Set<UniversalChartType>(['pie', 'donut', 'polarArea', 'radialBar', 'treemap', 'horizontal_bar']);

                            const rawSeriesInput: any[] = Array.isArray(fnArgs.series) && fnArgs.series.length > 0
                                ? fnArgs.series
                                : (Array.isArray(fnArgs.entity_ids)
                                    ? fnArgs.entity_ids.map((id: any) => ({
                                        entity_id: String(id || '').trim(),
                                        ...(SNAPSHOT_DEFAULT_TYPES.has(chartType) ? { source: 'snapshot' } : {}),
                                        ...(chartType === 'rangeBar' ? { source: 'state_timeline' } : {})
                                    }))
                                    : []);

                            const cleanedInputs = rawSeriesInput
                                .filter((s: any) => s && (
                                    (typeof s.entity_id === 'string' && s.entity_id.trim().length > 0) ||
                                    s.source === 'weather' ||
                                    s.source === 'static' ||
                                    (typeof s.weather_metric === 'string' && s.weather_metric.trim().length > 0) ||
                                    (Array.isArray(s.values) && s.values.length > 0) ||
                                    (Array.isArray(s.points) && s.points.length > 0)
                                ))
                                .map((s: any) => ({
                                    ...s,
                                    entity_id: typeof s.entity_id === 'string' ? s.entity_id.trim() : ''
                                }));

                            const period = fnArgs.period || (chartType === 'gauge' ? '15m' : chartType === 'heatmap' ? '7d' : '24h');
                            const hasStaticOnly = cleanedInputs.length > 0 && cleanedInputs.every((s: any) =>
                                s.source === 'static' || Array.isArray(s.values) || Array.isArray(s.points)
                            );
                            const hasSnapshotOnly = cleanedInputs.length > 0 && cleanedInputs.every((s: any) => s.source === 'snapshot');
                            const highResolution = !hasStaticOnly && !hasSnapshotOnly && (
                                chartType === 'gauge' || fnArgs.high_resolution === true || resolvePeriodMs(period) <= 30 * 60 * 1000
                            );
                            const gaugeMin = typeof fnArgs.gauge_min === 'number' && Number.isFinite(fnArgs.gauge_min) ? fnArgs.gauge_min : undefined;
                            const gaugeMax = typeof fnArgs.gauge_max === 'number' && Number.isFinite(fnArgs.gauge_max) ? fnArgs.gauge_max : undefined;
                            const categories: string[] | undefined = Array.isArray(fnArgs.categories) && fnArgs.categories.length > 0
                                ? fnArgs.categories.map((c: any) => String(c))
                                : undefined;

                            if (cleanedInputs.length === 0) {
                                toolResult = { error: 'Geef minstens één geldige reeks op via "series" (HA-sensor, source="weather", source="snapshot", source="statistics", source="state_timeline", of vrije data met source="static" + values/points) of "entity_ids".' };
                            } else {
                                const hasKnownDevices = Array.isArray(options.devices) && options.devices.length > 0;
                                const deviceByLower = new Map<string, HADevice>();
                                if (hasKnownDevices) {
                                    for (const d of options.devices) {
                                        if (d?.entity_id) deviceByLower.set(d.entity_id.toLowerCase(), d);
                                    }
                                }

                                const defaultCoords = resolveHomeOrUserCoordinates(options.devices, options.location);
                                const geocodedLocationCache = new Map<string, { lat: number; lon: number; name: string } | null>();

                                const invalidIds: string[] = [];
                                const formulaErrors: string[] = [];
                                const unitErrors: string[] = [];
                                const fabricationErrors: string[] = [];
                                const unitConversions: string[] = [];
                                const attributeErrors: any[] = [];
                                const validatedSeries: any[] = [];
                                const previewStats: any[] = [];
                                let verifiedFuturePoints = false;
                                let furthestFutureIso: string | null = null;

                                const userAskedLiveOrForecastDomain = /\b(belpex|epex|frank\s*energie|dynamisch|energieprijs|energieprijzen|stroomprijs|stroomprijzen|p1[\s-]*meter|watt|kilowatt|kw\b|kwh|voorspel|forecast|vooruit|sensor|meter|home\s*assistant)\b/i.test(options.userMessage || '');
                                const userAskedFutureForecast = /\b(vooruit|morgen|overmorgen|voorspel|voorspelling|forecast|toekomst|komende\s+\d+\s*(?:u|uur|dagen)|48\s*u|72\s*u|3[\s-]*daags)\b/i.test(options.userMessage || '');
                                const hasExternalDataReceipt = hasAttachments || messages.some((m: any) =>
                                    m?.role === 'tool' && ['google_search', 'get_energy_prices', 'query_ha_data_batch', 'manage_google_sheets', 'get_ha_history_and_statistics', 'get_weather'].includes(m?.name)
                                );
                                const userNumericMatches = (options.userMessage || '').match(/\b\d+(?:[.,]\d+)?\b/g) || [];
                                const userSuppliedDataset = userNumericMatches.length >= 4;

                                // Validate optional correlation_x
                                let validatedCorrelationX: any = undefined;
                                if (fnArgs.correlation_x && typeof fnArgs.correlation_x === 'object') {
                                    const cx = fnArgs.correlation_x;
                                    if (cx.source === 'weather' || cx.weather_metric) {
                                        const cm = normalizeWeatherMetric(cx.weather_metric || cx.label);
                                        if (cm) {
                                            validatedCorrelationX = {
                                                source: 'weather',
                                                weather_metric: cm,
                                                label: cx.label || WEATHER_GRAPH_METRICS[cm].defaultLabel,
                                                unit: cx.unit || WEATHER_GRAPH_METRICS[cm].unit
                                            };
                                        }
                                    } else if (typeof cx.entity_id === 'string' && cx.entity_id.trim()) {
                                        const m = hasKnownDevices ? deviceByLower.get(cx.entity_id.trim().toLowerCase()) : undefined;
                                        if (hasKnownDevices && !m) {
                                            invalidIds.push(cx.entity_id.trim());
                                        } else {
                                            validatedCorrelationX = {
                                                source: 'history',
                                                entity_id: m ? m.entity_id : cx.entity_id.trim(),
                                                label: cx.label || m?.attributes?.friendly_name || cx.entity_id.trim(),
                                                unit: cx.unit || m?.attributes?.unit_of_measurement || ''
                                            };
                                        }
                                    }
                                }

                                for (const item of cleanedInputs) {
                                    let formula = typeof item.formula === 'string' && item.formula.trim() ? item.formula.trim() : undefined;
                                    if (formula) {
                                        const check = validateFormula(formula);
                                        if (!check.valid) {
                                            formulaErrors.push(`${item.label || item.entity_id || item.weather_metric || 'Reeks'}: ${check.error}`);
                                            continue;
                                        }
                                    }

                                    // 1. Static / Arbitrary Dataset (no HA entity required — but NEVER allowed to fabricate HA/energy/forecast numbers!)
                                    const isStaticItem = item.source === 'static' ||
                                        (!item.entity_id && !item.weather_metric && (Array.isArray(item.values) || Array.isArray(item.points)));
                                    if (isStaticItem) {
                                        if (userAskedLiveOrForecastDomain && !hasExternalDataReceipt && !userSuppliedDataset) {
                                            fabricationErrors.push(
                                                `Geweigerd: source="static" is NIET toegestaan voor live sensoren, stroomprijzen of voorspellingen zonder echte tool-data. Gebruik echte HA entity_ids (via search_home_entities), Open-Meteo (source="weather"), of meld eerlijk met report_capability_gap wat ontbreekt.`
                                            );
                                            continue;
                                        }
                                        const valuesArr = Array.isArray(item.values)
                                            ? item.values.map((v: any) => Number(v)).filter((n: number) => Number.isFinite(n))
                                            : undefined;
                                        const pointsArr = Array.isArray(item.points) && item.points.length > 0
                                            ? item.points
                                            : undefined;
                                        validatedSeries.push({
                                            label: (typeof item.label === 'string' && item.label.trim()) ? item.label.trim() : (fnArgs.title || 'Dataset'),
                                            source: 'static',
                                            ...(valuesArr && valuesArr.length > 0 ? { values: valuesArr } : {}),
                                            ...(pointsArr ? { points: pointsArr } : {}),
                                            ...(typeof item.series_type === 'string' ? { series_type: item.series_type } : {}),
                                            ...(typeof item.unit === 'string' && item.unit.trim() ? { unit: item.unit.trim() } : {}),
                                            ...(typeof item.decimals === 'number' && Number.isFinite(item.decimals) ? { decimals: item.decimals } : {}),
                                            ...(typeof item.color === 'string' && item.color.trim() ? { color: item.color.trim() } : {}),
                                            ...(item.yAxis === 'left' || item.yAxis === 'right' ? { yAxis: item.yAxis } : {})
                                        });
                                        continue;
                                    }

                                    // 2. Open-Meteo Live Weather Series
                                    const matched = item.entity_id && hasKnownDevices ? deviceByLower.get(item.entity_id.toLowerCase()) : undefined;
                                    let inferredWeatherMetric: WeatherGraphMetric | null =
                                        item.source === 'weather' || item.weather_metric
                                            ? normalizeWeatherMetric(item.weather_metric || item.entity_id.split('.').pop() || item.label)
                                            : null;

                                    if (!inferredWeatherMetric && !matched && item.entity_id && /openweather|open_?meteo|local_?weather|outdoor_?(temp|hum)|buiten/i.test(`${item.entity_id} ${item.label || ''}`)) {
                                        const hint = `${item.entity_id} ${item.label || ''}`.toLowerCase();
                                        if (/vocht|hum/.test(hint)) inferredWeatherMetric = 'relative_humidity_2m';
                                        else if (/dauwpunt|dew/.test(hint)) inferredWeatherMetric = 'dew_point_2m';
                                        else if (/regen|neerslag|precip/.test(hint)) inferredWeatherMetric = 'precipitation';
                                        else if (/wind/.test(hint)) inferredWeatherMetric = 'wind_speed_10m';
                                        else if (/druk|press/.test(hint)) inferredWeatherMetric = 'surface_pressure';
                                        else inferredWeatherMetric = 'temperature_2m';
                                    }

                                    if (item.source === 'weather' || inferredWeatherMetric) {
                                        const metric: WeatherGraphMetric = inferredWeatherMetric || 'temperature_2m';
                                        const meta = WEATHER_GRAPH_METRICS[metric];
                                        let lat = typeof item.latitude === 'number' && Number.isFinite(item.latitude) ? item.latitude : defaultCoords.lat;
                                        let lon = typeof item.longitude === 'number' && Number.isFinite(item.longitude) ? item.longitude : defaultCoords.lon;
                                        let locName = typeof item.location_name === 'string' && item.location_name.trim() ? item.location_name.trim() : undefined;

                                        if (locName && (typeof item.latitude !== 'number' || typeof item.longitude !== 'number')) {
                                            const cacheKey = locName.toLowerCase();
                                            if (!geocodedLocationCache.has(cacheKey)) {
                                                const geo = await geocodePlace(locName);
                                                geocodedLocationCache.set(cacheKey, geo ? { lat: geo.lat, lon: geo.lon, name: geo.displayName.split(',')[0] } : null);
                                            }
                                            const resolved = geocodedLocationCache.get(cacheKey);
                                            if (resolved) {
                                                lat = resolved.lat;
                                                lon = resolved.lon;
                                                locName = resolved.name;
                                            }
                                        }

                                        const weatherIncludesForecast = item.include_forecast === true || userAskedFutureForecast;
                                        if (weatherIncludesForecast) {
                                            verifiedFuturePoints = true;
                                        }

                                        validatedSeries.push({
                                            entity_id: `weather.open_meteo.${metric}`,
                                            label: (typeof item.label === 'string' && item.label.trim())
                                                ? item.label.trim()
                                                : (locName ? `${meta.defaultLabel} (${locName})` : meta.defaultLabel),
                                            source: 'weather',
                                            weather_metric: metric,
                                            latitude: Number(lat.toFixed(4)),
                                            longitude: Number(lon.toFixed(4)),
                                            ...(locName ? { location_name: locName } : {}),
                                            ...(weatherIncludesForecast ? { include_forecast: true } : {}),
                                            ...(typeof item.series_type === 'string' ? { series_type: item.series_type } : {}),
                                            ...(formula ? { formula } : {}),
                                            ...(typeof item.moving_average === 'number' && item.moving_average >= 2 ? { moving_average: item.moving_average } : {}),
                                            ...(item.cumulative === true ? { cumulative: true } : {}),
                                            unit: (typeof item.unit === 'string' && item.unit.trim()) ? item.unit.trim() : meta.unit,
                                            decimals: typeof item.decimals === 'number' && Number.isFinite(item.decimals) ? item.decimals : meta.decimals,
                                            color: (typeof item.color === 'string' && item.color.trim()) ? item.color.trim() : meta.defaultColor,
                                            ...(item.yAxis === 'left' || item.yAxis === 'right' ? { yAxis: item.yAxis } : {})
                                        });
                                        continue;
                                    }

                                    // 3. Home Assistant Entity Series (history, statistics, attribute, snapshot, state_timeline)
                                    if (hasKnownDevices && !matched) {
                                        if (!invalidIds.includes(item.entity_id)) invalidIds.push(item.entity_id);
                                        continue;
                                    }

                                    const canonicalId = matched ? matched.entity_id : item.entity_id;
                                    const validSources = new Set(['history', 'statistics', 'attribute', 'snapshot', 'state_timeline']);
                                    let source: any = validSources.has(item.source) ? item.source : 'history';
                                    if (!item.source) {
                                        if (SNAPSHOT_DEFAULT_TYPES.has(chartType) && cleanedInputs.length >= 2) source = 'snapshot';
                                        else if (chartType === 'rangeBar') source = 'state_timeline';
                                    }

                                    // Deterministic Unit Compatibility & Auto-Conversion Guard (prevents "462.00 kW" when sensor is in W!)
                                    const haNativeUnit = matched?.attributes?.unit_of_measurement || null;
                                    const requestedUnit = typeof item.unit === 'string' && item.unit.trim() ? item.unit.trim() : null;
                                    const unitCheck = guardAndNormalizeSeriesUnit({
                                        haUnit: haNativeUnit,
                                        requestedUnit,
                                        formula,
                                        entityId: canonicalId
                                    });
                                    if (!unitCheck.ok) {
                                        unitErrors.push(unitCheck.error || `Ongeldige eenheid voor ${canonicalId}.`);
                                        continue;
                                    }
                                    formula = unitCheck.effectiveFormula;
                                    const effectiveUnit = unitCheck.effectiveUnit;
                                    if (unitCheck.autoConvertedNote) {
                                        unitConversions.push(`${canonicalId}: ${unitCheck.autoConvertedNote}`);
                                    }

                                    // Auto-upgrade `history` -> `attribute` if user asked for future forecast and sensor actually has future attribute points!
                                    if (source === 'history' && userAskedFutureForecast && matched) {
                                        const probe = extractAttributeTimeSeries(matched.attributes, { extendLastStep: false });
                                        if (probe.points.length > 0 && probe.hasFuturePoints) {
                                            source = 'attribute';
                                        }
                                    }

                                    let resolvedAttrPaths: string[] | undefined = Array.isArray(item.attribute_paths)
                                        ? item.attribute_paths.map((p: any) => String(p || '').trim()).filter(Boolean)
                                        : undefined;

                                    if (source === 'attribute' && matched) {
                                        const extracted = extractAttributeTimeSeries(matched.attributes, {
                                            attributePaths: resolvedAttrPaths,
                                            timeKey: typeof item.time_key === 'string' ? item.time_key.trim() : undefined,
                                            valueKey: typeof item.value_key === 'string' ? item.value_key.trim() : undefined,
                                            extendLastStep: false
                                        });
                                        if (extracted.points.length === 0) {
                                            const detectedKeys = listTimeSeriesAttributeKeys(matched.attributes);
                                            const matchedDeviceId = (matched as any).device_id;
                                            const siblingTimeSeries = options.devices
                                                .filter(d => d.entity_id !== matched.entity_id && (
                                                    (matchedDeviceId && (d as any).device_id === matchedDeviceId) ||
                                                    d.entity_id.split('_')[0] === matched.entity_id.split('_')[0]
                                                ))
                                                .map(d => ({
                                                    entity_id: d.entity_id,
                                                    friendly_name: d.attributes?.friendly_name || d.entity_id,
                                                    time_series_attributes: listTimeSeriesAttributeKeys(d.attributes)
                                                }))
                                                .filter(s => s.time_series_attributes.length > 0)
                                                .slice(0, 8);

                                            attributeErrors.push({
                                                entity_id: canonicalId,
                                                requested_attribute_paths: resolvedAttrPaths || [],
                                                detected_time_series_attributes: detectedKeys,
                                                all_attribute_keys: Object.keys(matched.attributes || {}).slice(0, 30),
                                                other_sensors_with_time_series: siblingTimeSeries
                                            });
                                            continue;
                                        }

                                        if ((!resolvedAttrPaths || resolvedAttrPaths.length === 0) && extracted.usedPaths.length > 0) {
                                            resolvedAttrPaths = extracted.usedPaths;
                                        }

                                        const computed = applyFormulaToPoints(
                                            extracted.points,
                                            formula,
                                            typeof item.decimals === 'number' ? item.decimals : undefined
                                        );
                                        if (computed.length > 0) {
                                            const vals = computed.map(p => p.y);
                                            const lastPointTs = computed[computed.length - 1].x;
                                            const lastIso = new Date(lastPointTs).toISOString();
                                            if (extracted.hasFuturePoints) {
                                                verifiedFuturePoints = true;
                                                if (!furthestFutureIso || lastPointTs > Date.parse(furthestFutureIso)) {
                                                    furthestFutureIso = lastIso;
                                                }
                                            }
                                            previewStats.push({
                                                label: item.label || matched.attributes?.friendly_name || canonicalId,
                                                entity_id: canonicalId,
                                                attribute_paths: resolvedAttrPaths,
                                                points_count: computed.length,
                                                from: new Date(computed[0].x).toISOString(),
                                                until: lastIso,
                                                includes_future: extracted.hasFuturePoints,
                                                future_hours_ahead: extracted.hasFuturePoints ? Math.max(0, Math.round((lastPointTs - Date.now()) / 3600000)) : 0,
                                                min: Math.min(...vals),
                                                max: Math.max(...vals)
                                            });
                                        }
                                    }

                                    validatedSeries.push({
                                        entity_id: canonicalId,
                                        label: (typeof item.label === 'string' && item.label.trim())
                                            ? item.label.trim()
                                            : (matched?.attributes?.friendly_name || canonicalId),
                                        source,
                                        ...(typeof item.series_type === 'string' ? { series_type: item.series_type } : {}),
                                        ...(typeof item.stat_period === 'string' ? { stat_period: item.stat_period } : {}),
                                        ...(typeof item.stat_type === 'string' ? { stat_type: item.stat_type } : {}),
                                        ...(Array.isArray(item.active_states) ? { active_states: item.active_states } : {}),
                                        ...(resolvedAttrPaths && resolvedAttrPaths.length > 0 ? { attribute_paths: resolvedAttrPaths } : {}),
                                        ...(typeof item.time_key === 'string' && item.time_key.trim() ? { time_key: item.time_key.trim() } : {}),
                                        ...(typeof item.value_key === 'string' && item.value_key.trim() ? { value_key: item.value_key.trim() } : {}),
                                        ...(formula ? { formula } : {}),
                                        ...(typeof item.moving_average === 'number' && item.moving_average >= 2 ? { moving_average: item.moving_average } : {}),
                                        ...(item.cumulative === true ? { cumulative: true } : {}),
                                        ...(effectiveUnit ? { unit: effectiveUnit } : {}),
                                        ...(typeof item.decimals === 'number' && Number.isFinite(item.decimals) ? { decimals: item.decimals } : {}),
                                        ...(typeof item.color === 'string' && item.color.trim() ? { color: item.color.trim() } : {}),
                                        ...(item.yAxis === 'left' || item.yAxis === 'right' ? { yAxis: item.yAxis } : {})
                                    });
                                }

                                // Auto-assign Dual Y-Axes on multi-unit time-series/mixed charts
                                const supportsDualAxis = ['line', 'area', 'stepline', 'bar', 'mixed'].includes(chartType);
                                const anyExplicitAxis = validatedSeries.some(s => s.yAxis === 'left' || s.yAxis === 'right');
                                if (supportsDualAxis && !anyExplicitAxis && validatedSeries.length >= 2) {
                                    const normalizeUnitKey = (u?: string) => (u || '').trim().toLowerCase().replace(/\s+/g, '');
                                    const distinctUnits = Array.from(new Set(validatedSeries.map(s => normalizeUnitKey(s.unit)).filter(Boolean)));
                                    if (distinctUnits.length >= 2) {
                                        const leftUnitKey = distinctUnits.find(u => u.includes('°c') || u.includes('°f')) || distinctUnits[0];
                                        for (const s of validatedSeries) {
                                            const uKey = normalizeUnitKey(s.unit);
                                            s.yAxis = (uKey && uKey !== leftUnitKey) ? 'right' : 'left';
                                        }
                                    }
                                }

                                const smartPalette = ['#6366f1', '#10b981', '#f59e0b', '#06b6d4', '#ef4444', '#a78bfa', '#ec4899', '#84cc16', '#14b8a6', '#f97316'];
                                const usedColors = new Set<string>();
                                validatedSeries.forEach((s, idx) => {
                                    if (!s.color || usedColors.has(s.color.toLowerCase())) {
                                        const nextColor = smartPalette.find(c => !usedColors.has(c)) || smartPalette[idx % smartPalette.length];
                                        s.color = nextColor;
                                    }
                                    usedColors.add(s.color.toLowerCase());
                                });

                                if (invalidIds.length > 0) {
                                    const stopWords = new Set(['sensor', 'binary_sensor', 'current', 'value', 'state', 'price', 'prices', 'the', 'van', 'de', 'het']);
                                    const tokens = Array.from(new Set(
                                        invalidIds
                                            .flatMap((id: string) => id.toLowerCase().split(/[._\s-]+/))
                                            .filter((t: string) => t.length >= 3 && !stopWords.has(t))
                                    ));
                                    const suggestions = options.devices
                                        .map(d => {
                                            const hay = buildDeviceSearchHaystack(d);
                                            const score = tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
                                            return { d, score };
                                        })
                                        .filter(item => item.score > 0)
                                        .sort((a, b) => b.score - a.score)
                                        .slice(0, 10)
                                        .map(({ d }) => ({
                                            entity_id: d.entity_id,
                                            friendly_name: d.attributes?.friendly_name || d.entity_id,
                                            state: d.state,
                                            unit: d.attributes?.unit_of_measurement || null,
                                            time_series_attributes: listTimeSeriesAttributeKeys(d.attributes)
                                        }));

                                    toolResult = {
                                        error: `Volgende entity_id(s) bestaan NIET in Home Assistant: ${invalidIds.join(', ')}. Gebruik bestaande entity_ids (via search_home_entities of query_ha_data_batch), OF gebruik source="static" met values/points voor vrije niet-HA data!`,
                                        invalid_entity_ids: invalidIds,
                                        suggested_existing_sensors: suggestions
                                    };
                                } else if (fabricationErrors.length > 0) {
                                    toolResult = {
                                        success: false,
                                        error: fabricationErrors.join(' | ')
                                    };
                                } else if (unitErrors.length > 0) {
                                    toolResult = {
                                        success: false,
                                        error: `Eenheid-mismatch in create_graph: ${unitErrors.join(' | ')}`
                                    };
                                } else if (formulaErrors.length > 0) {
                                    toolResult = {
                                        success: false,
                                        error: `Ongeldige formule in create_graph: ${formulaErrors.join('; ')}. Corrigeer de formule-syntaxis en probeer opnieuw.`
                                    };
                                } else if (attributeErrors.length > 0) {
                                    toolResult = {
                                        success: false,
                                        error: 'Geen geldige tijdreeks gevonden in de opgegeven sensor-attributen. Controleer "detected_time_series_attributes" of gebruik source="history" voor historische data.',
                                        attribute_diagnostics: attributeErrors
                                    };
                                } else {
                                    const graphPayload: any = {
                                        title: fnArgs.title || 'Grafiek',
                                        ...(typeof fnArgs.subtitle === 'string' && fnArgs.subtitle.trim() ? { subtitle: fnArgs.subtitle.trim() } : {}),
                                        period,
                                        highResolution,
                                        chartType,
                                        ...(categories ? { categories } : {}),
                                        ...(typeof fnArgs.aggregate === 'string' && fnArgs.aggregate !== 'none' ? { aggregate: fnArgs.aggregate } : {}),
                                        ...(typeof fnArgs.agg_fn === 'string' ? { aggFn: fnArgs.agg_fn } : {}),
                                        ...(typeof fnArgs.sort === 'string' && fnArgs.sort !== 'none' ? { sort: fnArgs.sort } : {}),
                                        ...(typeof fnArgs.top_n === 'number' && Number.isFinite(fnArgs.top_n) ? { topN: fnArgs.top_n } : {}),
                                        ...(fnArgs.show_trendline === true ? { showTrendline: true } : {}),
                                        ...(validatedCorrelationX ? { correlationX: validatedCorrelationX } : {}),
                                        ...(fnArgs.annotations && typeof fnArgs.annotations === 'object' ? { annotations: fnArgs.annotations } : {}),
                                        ...(typeof fnArgs.x_label === 'string' && fnArgs.x_label.trim() ? { xLabel: fnArgs.x_label.trim() } : {}),
                                        ...(typeof fnArgs.y_label === 'string' && fnArgs.y_label.trim() ? { yLabel: fnArgs.y_label.trim() } : {}),
                                        ...(fnArgs.stacked === true ? { stacked: true } : {}),
                                        ...(fnArgs.show_data_labels === true ? { showDataLabels: true } : {}),
                                        ...(gaugeMin !== undefined ? { gaugeMin } : {}),
                                        ...(gaugeMax !== undefined ? { gaugeMax } : {}),
                                        series: validatedSeries
                                    };

                                    // Synchronous write to graphStore (zero race condition with manage_graphs in same turn!)
                                    const savedGraph = appendGraphSync(graphPayload, { openPage: true });
                                    actionsTaken.push({
                                        type: 'create_graph',
                                        entity_id: validatedSeries[0]?.entity_id || `graph.${chartType}`,
                                        service: 'graph.create',
                                        data: {
                                            ...savedGraph,
                                            verified_future_points: verifiedFuturePoints,
                                            ...(furthestFutureIso ? { furthest_future_iso: furthestFutureIso } : {})
                                        },
                                        result: 'success',
                                        executedLocally: true
                                    });
                                    toolResult = {
                                        success: true,
                                        graph_id: savedGraph.id,
                                        title: savedGraph.title,
                                        chart_type: chartType,
                                        period,
                                        series_count: validatedSeries.length,
                                        total_graphs_now: loadStoredGraphs().length,
                                        verified_future_points: verifiedFuturePoints,
                                        ...(furthestFutureIso ? { furthest_future_iso: furthestFutureIso } : {}),
                                        ...(unitConversions.length > 0 ? { unit_conversions_applied: unitConversions } : {}),
                                        ...(userAskedFutureForecast && !verifiedFuturePoints ? {
                                            forecast_warning: 'LET OP: Deze grafiek bevat GEEN geverifieerde toekomstige voorspellingspunten (alleen historie tot nu). Beweer NIET dat de grafiek 48u/72u vooruit kijkt of een ML-voorspelling bevat!'
                                        } : {}),
                                        ...(previewStats.length > 0 ? { live_preview: previewStats } : {})
                                    };
                                }
                            }
                        } else if (fnName === 'create_live_widget') {
                            const rawIds: string[] = Array.isArray(fnArgs.entity_ids)
                                ? fnArgs.entity_ids.map((id: any) => String(id || '').trim()).filter(Boolean)
                                : [];
                            const html = typeof fnArgs.html === 'string' ? fnArgs.html.trim() : '';
                            const height = typeof fnArgs.height === 'number' && Number.isFinite(fnArgs.height)
                                ? Math.max(180, Math.min(640, Math.round(fnArgs.height)))
                                : 320;
                            const htmlCheck = validateLiveWidgetHtml(html);

                            if (!htmlCheck.valid) {
                                toolResult = { error: htmlCheck.error || 'Ongeldige widget HTML.' };
                            } else {
                                const hasKnownDevices = Array.isArray(options.devices) && options.devices.length > 0;
                                const deviceByLower = new Map<string, HADevice>();
                                if (hasKnownDevices) {
                                    for (const d of options.devices) {
                                        if (d?.entity_id) deviceByLower.set(d.entity_id.toLowerCase(), d);
                                    }
                                }
                                const invalidIds: string[] = [];
                                const validatedSeries: any[] = [];
                                for (const eid of rawIds) {
                                    const matched = hasKnownDevices ? deviceByLower.get(eid.toLowerCase()) : undefined;
                                    if (hasKnownDevices && !matched) {
                                        invalidIds.push(eid);
                                        continue;
                                    }
                                    validatedSeries.push({
                                        entity_id: matched ? matched.entity_id : eid,
                                        label: matched?.attributes?.friendly_name || eid,
                                        source: 'history',
                                        ...(matched?.attributes?.unit_of_measurement ? { unit: matched.attributes.unit_of_measurement } : {})
                                    });
                                }

                                if (invalidIds.length > 0) {
                                    toolResult = {
                                        error: `Volgende entity_id(s) bestaan NIET in Home Assistant: ${invalidIds.join(', ')}. Zoek eerst de exacte entity_ids op met search_home_entities (of laat entity_ids weg voor een statische visualisatie met dataset).`
                                    };
                                } else {
                                    const savedWidget = appendGraphSync({
                                        title: fnArgs.title || 'Custom Visualisatie',
                                        period: '15m',
                                        highResolution: validatedSeries.length > 0,
                                        chartType: 'widget',
                                        widgetHtml: html,
                                        widgetHeight: height,
                                        ...(fnArgs.dataset !== undefined ? { widgetData: fnArgs.dataset } : {}),
                                        series: validatedSeries
                                    }, { openPage: true });
                                    actionsTaken.push({
                                        type: 'create_graph',
                                        entity_id: validatedSeries[0]?.entity_id || 'widget.custom',
                                        service: 'graph.create',
                                        data: savedWidget,
                                        result: 'success',
                                        executedLocally: true
                                    });
                                    toolResult = {
                                        success: true,
                                        rendered_in_app: true,
                                        graph_id: savedWidget.id,
                                        title: savedWidget.title,
                                        entity_ids: validatedSeries.map((s) => s.entity_id),
                                        has_dataset: fnArgs.dataset !== undefined,
                                        height,
                                        total_graphs_now: loadStoredGraphs().length,
                                        message: `Maatwerk-visualisatie "${savedWidget.title}" aangemaakt en direct geopend op de Grafieken-pagina!`
                                    };
                                }
                            }
                        } else if (fnName === 'manage_graphs') {
                            const action = String(fnArgs.action || 'list').trim().toLowerCase();
                            const existing = loadStoredGraphs();

                            if (action === 'list') {
                                const historyCount = loadGraphHistory().length;
                                toolResult = {
                                    success: true,
                                    count: existing.length,
                                    undo_snapshots_available: historyCount,
                                    graphs: existing.map((g: any, idx: number) => ({
                                        index: idx + 1,
                                        id: g.id,
                                        title: g.title,
                                        chart_type: g.chartType || 'line',
                                        period: g.period,
                                        aggregate: g.aggregate || 'none',
                                        series: (g.series || []).map((s: any) => ({
                                            label: s.label,
                                            source: s.source || 'history',
                                            entity_id: s.entity_id || null,
                                            unit: s.unit || null,
                                            formula: s.formula || null
                                        }))
                                    }))
                                };
                            } else if (action === 'undo') {
                                const undoRes = undoLastGraphChange();
                                if (!undoRes.restored) {
                                    toolResult = {
                                        success: false,
                                        restored: false,
                                        error: 'Er is geen eerdere grafieken-snapshot meer beschikbaar om te herstellen.'
                                    };
                                } else {
                                    actionsTaken.push({
                                        type: 'manage_graphs',
                                        entity_id: 'graphs.undo',
                                        service: 'graph.manage',
                                        data: {
                                            action: 'undo',
                                            restored: true,
                                            restored_count: undoRes.graphs.length,
                                            reason: undoRes.reason,
                                            titles: undoRes.graphs.map(g => g.title)
                                        },
                                        result: 'success',
                                        executedLocally: true
                                    });
                                    toolResult = {
                                        success: true,
                                        restored: true,
                                        restored_count: undoRes.graphs.length,
                                        reason: undoRes.reason,
                                        remaining_snapshots: undoRes.remainingSnapshots,
                                        restored_titles: undoRes.graphs.map(g => g.title),
                                        message: `Vorige staat hersteld (${undoRes.graphs.length} grafieken teruggezet).`
                                    };
                                }
                            } else if (action === 'propose_clear_all' || action === 'clear_all') {
                                // HARD SAFETY GUARD: Butler NEVER wipes all graphs autonomously!
                                // Always emit a human-in-the-loop confirmation card instead.
                                if (existing.length === 0) {
                                    toolResult = {
                                        success: true,
                                        cleared: false,
                                        current_count: 0,
                                        message: 'Er staan momenteel al 0 grafieken op de Grafieken-pagina.'
                                    };
                                } else {
                                    const proposalId = `gclear_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                                    const titles = existing.map(g => g.title || 'Grafiek');
                                    actionsTaken.push({
                                        type: 'graph_clear_proposal',
                                        entity_id: 'graphs.clear_proposal',
                                        service: 'graph.propose_clear_all',
                                        data: {
                                            proposal_id: proposalId,
                                            count: existing.length,
                                            titles
                                        },
                                        result: 'pending',
                                        executedLocally: true
                                    });
                                    toolResult = {
                                        success: true,
                                        requires_user_confirmation: true,
                                        cleared: false,
                                        current_count: existing.length,
                                        titles,
                                        message: `Ik heb een veilige bevestigingskaart klaargezet om alle ${existing.length} grafieken te wissen. Er is nog NIETS verwijderd totdat de gebruiker op Bevestigen tikt.`
                                    };
                                }
                            } else {
                                const targetId = typeof fnArgs.graph_id === 'string' ? fnArgs.graph_id.trim() : '';
                                const titleMatch = typeof fnArgs.title_match === 'string' ? fnArgs.title_match.trim().toLowerCase() : '';
                                const idx = existing.findIndex((g: any) =>
                                    (targetId && g.id === targetId) ||
                                    (!targetId && titleMatch && String(g.title || '').toLowerCase().includes(titleMatch))
                                );

                                // For delete, NEVER guess or silently delete the last graph without explicit graph_id or title_match!
                                const resolvedIdx = idx >= 0
                                    ? idx
                                    : (action === 'update' && !targetId && !titleMatch && existing.length === 1 ? 0 : -1);

                                if (resolvedIdx < 0) {
                                    toolResult = {
                                        success: false,
                                        error: action === 'delete'
                                            ? 'Geef een expliciete graph_id of title_match op om één specifieke grafiek te verwijderen. Roep eerst manage_graphs(action="list") aan.'
                                            : 'Geen overeenkomende grafiek gevonden. Roep eerst manage_graphs(action="list") aan om de exacte IDs en titels te zien.',
                                        available_titles: existing.map((g: any) => ({ id: g.id, title: g.title }))
                                    };
                                } else if (action === 'delete') {
                                    const { removed, remaining } = deleteGraphSync(resolvedIdx);
                                    actionsTaken.push({
                                        type: 'manage_graphs',
                                        entity_id: removed.id,
                                        service: 'graph.manage',
                                        data: { action: 'delete', title: removed.title, undo_available: true },
                                        result: 'success',
                                        executedLocally: true
                                    });
                                    toolResult = {
                                        success: true,
                                        deleted_id: removed.id,
                                        deleted_title: removed.title,
                                        remaining: remaining.length,
                                        undo_available: true
                                    };
                                } else if (action === 'update') {
                                    const u = fnArgs.updates || {};
                                    const current = existing[resolvedIdx];
                                    const patched: any = {
                                        ...current,
                                        ...(typeof u.title === 'string' && u.title.trim() ? { title: u.title.trim() } : {}),
                                        ...(typeof u.subtitle === 'string' ? { subtitle: u.subtitle.trim() } : {}),
                                        ...(typeof u.chart_type === 'string' ? { chartType: normalizeChartType(u.chart_type) } : {}),
                                        ...(typeof u.period === 'string' && u.period.trim() ? { period: u.period.trim() } : {}),
                                        ...(typeof u.aggregate === 'string' ? { aggregate: u.aggregate } : {}),
                                        ...(typeof u.agg_fn === 'string' ? { aggFn: u.agg_fn } : {}),
                                        ...(typeof u.sort === 'string' ? { sort: u.sort } : {}),
                                        ...(typeof u.top_n === 'number' ? { topN: u.top_n } : {}),
                                        ...(typeof u.show_trendline === 'boolean' ? { showTrendline: u.show_trendline } : {}),
                                        ...(typeof u.stacked === 'boolean' ? { stacked: u.stacked } : {}),
                                        ...(typeof u.show_data_labels === 'boolean' ? { showDataLabels: u.show_data_labels } : {}),
                                        ...(typeof u.high_resolution === 'boolean' ? { highResolution: u.high_resolution } : {}),
                                        ...(typeof u.x_label === 'string' ? { xLabel: u.x_label } : {}),
                                        ...(typeof u.y_label === 'string' ? { yLabel: u.y_label } : {}),
                                        ...(typeof u.gauge_min === 'number' ? { gaugeMin: u.gauge_min } : {}),
                                        ...(typeof u.gauge_max === 'number' ? { gaugeMax: u.gauge_max } : {}),
                                        ...(u.annotations && typeof u.annotations === 'object' ? { annotations: u.annotations } : {})
                                    };
                                    updateGraphSync(resolvedIdx, patched);
                                    actionsTaken.push({
                                        type: 'manage_graphs',
                                        entity_id: patched.id,
                                        service: 'graph.manage',
                                        data: { action: 'update', title: patched.title, chartType: patched.chartType },
                                        result: 'success',
                                        executedLocally: true
                                    });
                                    toolResult = {
                                        success: true,
                                        updated_id: patched.id,
                                        title: patched.title,
                                        chart_type: patched.chartType || 'line',
                                        period: patched.period,
                                        supported_chart_types: ALL_CHART_TYPES.length
                                    };
                                } else {
                                    toolResult = { success: false, error: `Onbekende manage_graphs actie "${action}". Gebruik list, undo, update, delete of propose_clear_all.` };
                                }
                            }
                        } else if (fnName === 'query_ha_data_batch') {
                            const mode = String(fnArgs.mode || 'snapshot_group').trim().toLowerCase();

                            if (mode === 'snapshot_group') {
                                const dom = typeof fnArgs.domain === 'string' ? fnArgs.domain.trim().toLowerCase() : '';
                                const dc = typeof fnArgs.device_class === 'string' ? fnArgs.device_class.trim().toLowerCase() : '';
                                const areaQ = typeof fnArgs.area_query === 'string' ? fnArgs.area_query.trim().toLowerCase() : '';
                                const nameQ = typeof fnArgs.name_query === 'string' ? fnArgs.name_query.trim().toLowerCase() : '';
                                const unitQ = typeof fnArgs.unit_filter === 'string' ? fnArgs.unit_filter.trim().toLowerCase() : '';
                                const sortDir = fnArgs.sort === 'asc' ? 'asc' : 'desc';
                                const limit = Math.max(1, Math.min(50, Number(fnArgs.limit) || 20));

                                const matched = (options.devices || [])
                                    .filter(d => {
                                        if (!d?.entity_id) return false;
                                        if (dom && !d.entity_id.toLowerCase().startsWith(`${dom}.`)) return false;
                                        const devClass = String(d.attributes?.device_class || '').toLowerCase();
                                        if (dc && devClass !== dc) return false;
                                        if (unitQ) {
                                            const u = String(d.attributes?.unit_of_measurement || '').toLowerCase();
                                            if (!u.includes(unitQ)) return false;
                                        }
                                        if (areaQ) {
                                            const a = String(d.area_name || '').toLowerCase();
                                            if (!a.includes(areaQ)) return false;
                                        }
                                        if (nameQ) {
                                            const hay = buildDeviceSearchHaystack(d);
                                            if (!hay.includes(nameQ)) return false;
                                        }
                                        const num = Number(String(d.state ?? '').trim());
                                        return Number.isFinite(num);
                                    })
                                    .map(d => ({
                                        entity_id: d.entity_id,
                                        friendly_name: d.attributes?.friendly_name || d.entity_id,
                                        area: d.area_name || null,
                                        value: Number(String(d.state).trim()),
                                        unit: d.attributes?.unit_of_measurement || '',
                                        device_class: d.attributes?.device_class || null
                                    }));

                                matched.sort((a, b) => sortDir === 'asc' ? a.value - b.value : b.value - a.value);
                                const sliced = matched.slice(0, limit);
                                const vals = sliced.map(m => m.value);
                                const sum = vals.reduce((a, b) => a + b, 0);

                                toolResult = {
                                    success: true,
                                    mode: 'snapshot_group',
                                    total_matching: matched.length,
                                    returned: sliced.length,
                                    summary: vals.length > 0 ? {
                                        sum: Number(sum.toFixed(3)),
                                        avg: Number((sum / vals.length).toFixed(3)),
                                        min: Math.min(...vals),
                                        max: Math.max(...vals)
                                    } : null,
                                    entities: sliced
                                };
                            } else if (mode === 'multi_history') {
                                if (!options.haUrl || !options.haToken) {
                                    toolResult = { error: 'Home Assistant is niet verbonden.' };
                                } else {
                                    const ids: string[] = Array.isArray(fnArgs.entity_ids)
                                        ? fnArgs.entity_ids.map((s: any) => String(s || '').trim()).filter(Boolean).slice(0, 8)
                                        : [];
                                    if (ids.length === 0) {
                                        toolResult = { error: 'Geef 1 tot 8 entity_ids op voor multi_history.' };
                                    } else {
                                        const pMs = resolvePeriodMs(fnArgs.period || '24h');
                                        const startIso = new Date(Date.now() - pMs).toISOString();
                                        const token = sanitizeHAToken(options.haToken);
                                        const bucketMode = (fnArgs.bucket && fnArgs.bucket !== 'none') ? fnArgs.bucket : 'none';

                                        const results = await Promise.all(ids.map(async (eid) => {
                                            try {
                                                const url = `${buildHAUrl(`/api/history/period/${encodeURIComponent(startIso)}`, options.haUrl!)}?filter_entity_id=${encodeURIComponent(eid)}&minimal_response=1&no_attributes=1`;
                                                const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${token}` } }, 20000);
                                                if (!res.ok) return { entity_id: eid, error: `HTTP ${res.status}` };
                                                const raw = await res.json();
                                                const arr: any[] = Array.isArray(raw?.[0]) ? raw[0] : [];
                                                const pts = arr
                                                    .map(p => ({ x: new Date(p.last_changed || p.last_updated).getTime(), y: Number(String(p.state ?? '').trim()) }))
                                                    .filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
                                                if (pts.length === 0) return { entity_id: eid, points: 0 };
                                                const vals = pts.map(p => p.y);
                                                const sorted = [...vals].sort((a, b) => a - b);
                                                const sum = vals.reduce((a, b) => a + b, 0);
                                                const dev = options.devices.find(d => d.entity_id === eid);
                                                const entry: any = {
                                                    entity_id: eid,
                                                    friendly_name: dev?.attributes?.friendly_name || eid,
                                                    unit: dev?.attributes?.unit_of_measurement || '',
                                                    points: pts.length,
                                                    min: Number(sorted[0].toFixed(3)),
                                                    max: Number(sorted[sorted.length - 1].toFixed(3)),
                                                    avg: Number((sum / vals.length).toFixed(3)),
                                                    median: Number(sorted[Math.floor(sorted.length / 2)].toFixed(3)),
                                                    delta: Number((vals[vals.length - 1] - vals[0]).toFixed(3)),
                                                    start: vals[0],
                                                    end: vals[vals.length - 1]
                                                };
                                                if (bucketMode !== 'none') {
                                                    const agg = aggregateTimeSeries(pts, bucketMode as any, 'avg', 2);
                                                    entry.buckets = agg.points.slice(0, 48);
                                                }
                                                return entry;
                                            } catch (e: any) {
                                                return { entity_id: eid, error: e?.message || 'netwerkfout' };
                                            }
                                        }));
                                        toolResult = { success: true, mode: 'multi_history', period: fnArgs.period || '24h', results };
                                    }
                                }
                            } else if (mode === 'long_term_stats') {
                                if (!options.haWebSocket || typeof options.haWebSocket.sendMessage !== 'function') {
                                    toolResult = { error: 'Home Assistant WebSocket is niet actief voor lange-termijn statistieken; gebruik mode="multi_history" of create_graph met source="history".' };
                                } else {
                                    const ids: string[] = Array.isArray(fnArgs.entity_ids)
                                        ? fnArgs.entity_ids.map((s: any) => String(s || '').trim()).filter(Boolean).slice(0, 8)
                                        : [];
                                    if (ids.length === 0) {
                                        toolResult = { error: 'Geef 1 tot 8 entity_ids op voor long_term_stats.' };
                                    } else {
                                        const pMs = resolvePeriodMs(fnArgs.period || '30d');
                                        const startIso = new Date(Date.now() - pMs).toISOString();
                                        const endIso = new Date().toISOString();
                                        const statPeriod = fnArgs.stat_period || (pMs <= 48 * 3600 * 1000 ? 'hour' : pMs <= 90 * 24 * 3600 * 1000 ? 'day' : 'month');
                                        const statType = fnArgs.stat_type || 'mean';
                                        try {
                                            const wsRes: any = await options.haWebSocket.sendMessage({
                                                type: 'recorder/statistics_during_period',
                                                start_time: startIso,
                                                end_time: endIso,
                                                statistic_ids: ids,
                                                period: statPeriod,
                                                types: Array.from(new Set([statType, 'mean', 'min', 'max', 'change', 'sum', 'state']))
                                            });
                                            const results = ids.map(eid => {
                                                const rows: any[] = Array.isArray(wsRes?.[eid]) ? wsRes[eid] : [];
                                                const points = rows.map(r => ({
                                                    start: typeof r.start === 'number' ? new Date(r.start > 1e12 ? r.start : r.start * 1000).toISOString() : r.start,
                                                    value: r[statType] ?? r.mean ?? r.change ?? r.state ?? r.sum ?? null,
                                                    min: r.min ?? null,
                                                    max: r.max ?? null
                                                }));
                                                return { entity_id: eid, count: points.length, stat_period: statPeriod, stat_type: statType, rows: points.slice(-60) };
                                            });
                                            toolResult = { success: true, mode: 'long_term_stats', period: fnArgs.period || '30d', results };
                                        } catch (e: any) {
                                            toolResult = { error: `Lange-termijn statistieken ophalen mislukt: ${e?.message || 'onbekende fout'}` };
                                        }
                                    }
                                }
                            } else {
                                toolResult = { error: `Onbekende query_ha_data_batch mode "${mode}". Gebruik snapshot_group, multi_history of long_term_stats.` };
                            }
                        } else if (fnName === 'report_capability_gap') {
                            const gapData = {
                                requested_action: String(fnArgs.requested_action || options.userMessage || 'Gevraagde actie').trim(),
                                reason: String(fnArgs.reason || 'Deze actie wordt momenteel niet ondersteund.').trim(),
                                missing_requirement: typeof fnArgs.missing_requirement === 'string' && fnArgs.missing_requirement.trim()
                                    ? fnArgs.missing_requirement.trim()
                                    : undefined,
                                closest_alternative: typeof fnArgs.closest_alternative === 'string' && fnArgs.closest_alternative.trim()
                                    ? fnArgs.closest_alternative.trim()
                                    : undefined,
                                category: typeof fnArgs.category === 'string' ? fnArgs.category : 'unsupported_feature'
                            };
                            actionsTaken.push({
                                type: 'capability_gap',
                                entity_id: 'butler.capability_gap',
                                service: 'butler.report_capability_gap',
                                data: gapData,
                                result: 'success',
                                executedLocally: true
                            });
                            toolResult = {
                                reported: true,
                                ...gapData,
                                instruction: 'Geef nu een kort, eerlijk en behulpzaam antwoord in gewone mensentaal (het beperkingen-kaartje wordt al netjes getoond).'
                            };
                        } else if (fnName === 'run_proactive_worker') {
                            if (!options.connectionId) {
                                toolResult = { error: 'Geen actieve connectie om proactieve worker op uit te voeren.' };
                            } else {
                                const workerRes = await triggerProactiveWorker(
                                    fnArgs.worker as ProactiveWorkerId,
                                    options.connectionId,
                                    fnArgs.extra_params || {}
                                );
                                toolResult = workerRes;
                                actionsTaken.push({
                                    type: 'proactive_worker',
                                    entity_id: `worker.${fnArgs.worker}`,
                                    service: `worker.${fnArgs.worker}`,
                                    data: workerRes,
                                    result: workerRes.success ? 'success' : 'error',
                                    executedLocally: true
                                });
                            }
                        } else if (fnName === 'consult_deep_reasoner') {
                            const deepRes = await executeDeepReasonerTool(
                                fnArgs,
                                config,
                                options.language || 'nl-BE',
                                log
                            );
                            toolResult = deepRes;
                            if (!('error' in deepRes)) {
                                actionsTaken.push({
                                    type: 'deep_reasoning',
                                    entity_id: deepRes.model_used,
                                    service: `reasoning.${deepRes.depth}`,
                                    data: {
                                        model_used: deepRes.model_used,
                                        depth: deepRes.depth,
                                        elapsed_ms: deepRes.elapsed_ms
                                    },
                                    result: 'success',
                                    executedLocally: true
                                });
                            }
                        } else if (fnName === 'get_butler_settings_and_diagnostics') {
                            const snap = await readAllSettingsSnapshot(options.connectionId);
                            toolResult = {
                                current_values: snap.values,
                                connections_status: snap.connections_status,
                                wallet_usage: snap.wallet_usage,
                                active_profile: snap.active_profile,
                                onboarding_completed: snap.onboarding_completed,
                                diagnostics: snap.diagnostics,
                                catalog: getCatalogSummaryForLLM(fnArgs.category, fnArgs.query),
                                situation_profiles: SITUATION_PROFILES.map(p => ({
                                    id: p.id,
                                    name: p.name,
                                    description: p.shortDescription,
                                    estimated_cost_note: p.estimatedCostNote
                                })),
                                secure_setup_targets: Object.values(SECURE_SETUP_TARGETS).map(t => ({
                                    target: t.target,
                                    title: t.title,
                                    explanation: t.plainExplanation
                                }))
                            };
                        } else if (fnName === 'propose_butler_settings_change') {
                            const built = await buildValidatedSettingsProposal({
                                changes: Array.isArray(fnArgs.changes) ? fnArgs.changes : undefined,
                                profile_id: fnArgs.profile_id as SituationProfileId | undefined,
                                title: fnArgs.title,
                                summary: fnArgs.summary,
                                source: fnArgs.profile_id ? 'profile' : 'chat',
                                connectionId: options.connectionId
                            });
                            if (!built.proposal) {
                                toolResult = {
                                    created: false,
                                    errors: built.errors,
                                    message: built.errors.length > 0
                                        ? `Kon voorstel niet opbouwen: ${built.errors.join(' ')}`
                                        : 'Alle opgegeven instellingen stonden al precies op die waarde — er zijn geen wijzigingen nodig.'
                                };
                            } else {
                                actionsTaken.push({
                                    type: 'settings_proposal',
                                    entity_id: built.proposal.proposal_id,
                                    service: 'settings.propose',
                                    data: built.proposal,
                                    result: 'pending',
                                    executedLocally: true
                                });
                                toolResult = {
                                    created: true,
                                    proposal: built.proposal,
                                    warnings: built.proposal.warnings,
                                    errors: built.errors,
                                    instruction: 'De interactieve bevestigingskaart wordt nu aan de gebruiker getoond. Vraag de gebruiker om op Toepassen te tikken om de wijziging definitief te maken.'
                                };
                            }
                        } else if (fnName === 'open_secure_setup_card') {
                            const target = String(fnArgs.target || '') as SecureSetupTarget;
                            const def = SECURE_SETUP_TARGETS[target];
                            if (!def) {
                                toolResult = { error: `Onbekend veilig koppeldoel: ${target}` };
                            } else {
                                const cardData = {
                                    target: def.target,
                                    icon: def.icon,
                                    title: def.title,
                                    button_label: def.buttonLabel,
                                    explanation: fnArgs.reason || def.plainExplanation,
                                    security_note: def.securityNote
                                };
                                actionsTaken.push({
                                    type: 'secure_setup_trigger',
                                    entity_id: `secure_setup.${def.target}`,
                                    service: 'settings.secure_setup',
                                    data: cardData,
                                    result: 'pending',
                                    executedLocally: true
                                });
                                toolResult = {
                                    shown: true,
                                    ...cardData,
                                    instruction: 'Het veilige koppelkaartje wordt nu getoond. Vraag de gebruiker om op de knop te tikken (en nooit om geheimen in de chat te typen).'
                                };
                            }
                        } else if (fnName === 'get_habit_setup_suggestions') {
                            const pending = await refreshAndFetchPendingSetupSuggestions(options.connectionId);
                            toolResult = {
                                count: pending.length,
                                suggestions: pending.map(s => ({
                                    id: s.id,
                                    key: s.suggestion_key,
                                    title: s.title,
                                    rationale: s.rationale,
                                    proposed_changes: s.proposed_changes,
                                    secure_setup_target: s.secure_setup_target,
                                    estimated_cost_note: s.estimated_cost_note
                                }))
                            };
                        } else {
                            toolResult = { error: `Onbekende tool: ${fnName}` };
                        }
                    } catch (toolErr: any) {
                        toolResult = { error: toolErr?.message || String(toolErr) };
                    }

                    return { callId, fnName, result: toolResult };
                })
            );

            // Track failed tools (Pillar 5: Anti-Pressure & Repeated-Failure Guardrail)
            for (const tr of toolResults) {
                const errStr =
                    (tr.result && typeof tr.result === 'object' && typeof tr.result.error === 'string' && tr.result.error) ||
                    (tr.result && typeof tr.result === 'object' && tr.result.success === false && typeof tr.result.message === 'string' && tr.result.message) ||
                    '';
                if (errStr) {
                    failedToolsThisTurn.push({ tool: tr.fnName, error: errStr.slice(0, 220) });
                    const prevCount = (failedToolCounts.get(tr.fnName) || 0) + 1;
                    failedToolCounts.set(tr.fnName, prevCount);
                    if (prevCount >= 2 && tr.result && typeof tr.result === 'object') {
                        tr.result.anti_loop_honesty_notice =
                            `Tool "${tr.fnName}" is nu ${prevCount}x mislukt. Probeer NIET blind opnieuw en veinst GEEN succes — meld de exacte fout eerlijk aan de gebruiker via report_capability_gap.`;
                    }
                }
            }

            // Append pure JSON tool results (NO forced Dutch stop-instruction breaking multi-step plans!)
            for (const tr of toolResults) {
                messages.push({
                    role: 'tool',
                    tool_call_id: tr.callId,
                    name: tr.fnName,
                    content: JSON.stringify(tr.result)
                });
            }

            // If a camera snapshot was captured, attach it as a true multimodal image_url message!
            if (pendingVisionImages.length > 0) {
                hasVisionInConversation = true;
                if (activeTier === 'fast') {
                    activeTier = 'smart';
                    adaptiveCandidates = getAdaptiveModelChain(
                        config.model,
                        config.provider,
                        activeTier,
                        config.reasoningEffort
                    );
                }
                const visionParts: any[] = [
                    { type: 'text', text: 'Hier zijn de opgehaalde live camerabeelden. Analyseer wat je ziet en beantwoord de vraag van de gebruiker.' }
                ];
                for (const img of pendingVisionImages) {
                    visionParts.push({
                        type: 'image_url',
                        image_url: { url: img.dataUrl }
                    });
                }
                messages.push({ role: 'user', content: visionParts });
            }

            continue;
        }

        // Natural language final answer — run deterministic Action-Receipt Verifier (Pillar 1)!
        const candidateText = (assistantMsg.content || '').trim();
        const verification = verifyResponseAgainstReceipts(candidateText, actionsTaken, failedToolsThisTurn);
        if (!verification.passed && !honestyRepairUsed && turn < MAX_TURNS) {
            honestyRepairUsed = true;
            log(`🛡️ [HonestyGuard] Blocked unverified execution claim (${verification.violations.map(v => v.domain).join(', ')}) — forcing honest self-correction`);
            messages.push(assistantMsg);
            messages.push({
                role: 'user',
                content: verification.correctionDirective
            });
            continue;
        }

        finalResponseText = candidateText;
        if (!verification.passed) {
            log(`🛡️ [HonestyGuard] Hard fallback notice attached for unverified claim (${verification.violations.map(v => v.domain).join(', ')})`);
            finalResponseText = `⚠️ Let op: deze actie kon niet geverifieerd worden uitgevoerd.\n\n${candidateText}`;
        }
        log(`✅ ReAct finished in turn ${turn} (${finalResponseText.length} chars)`);
        break;
    }

    // If loop ended without text (e.g., hit MAX_TURNS after tool calls), ask LLM directly with tools disabled
    if (!finalResponseText) {
        log('🤖 Requesting final natural language synthesis from LLM...');
        const synthesisPrompt = 'Geef nu direct een beknopt, natuurlijk antwoord aan de gebruiker op basis van alle opgehaalde gegevens.';
        const lastMsg = messages[messages.length - 1];
        if (lastMsg && lastMsg.role === 'user') {
            // Avoid adjacent user turns (strictly rejected by Gemini endpoints after a vision turn)
            if (Array.isArray(lastMsg.content)) {
                lastMsg.content.push({ type: 'text', text: synthesisPrompt });
            } else {
                lastMsg.content = `${lastMsg.content || ''}\n\n${synthesisPrompt}`.trim();
            }
        } else {
            messages.push({ role: 'user', content: synthesisPrompt });
        }
        try {
            const { data } = await callLLMWithFailover(
                config,
                messages,
                false,
                log,
                undefined,
                {
                    tier: activeTier,
                    effectiveEffort,
                    candidateModels: adaptiveCandidates,
                    hasVisionContent: hasVisionInConversation,
                    hasPdfContent: hasPdfAttachment,
                    useNativeGeminiRest
                }
            );
            finalResponseText = (data?.choices?.[0]?.message?.content || '').trim();
        } catch (e: any) {
            log(`❌ Final synthesis call error: ${e?.message}`);
        }
    }

    const parsedOutput = parseDualChannelResponse(finalResponseText);
    for (const rawCard of parsedOutput.visualCards) {
        const sanitizedCard = sanitizeVisualCardAgainstReceipts(rawCard, actionsTaken);
        actionsTaken.push({
            type: 'visual_card',
            entity_id: sanitizedCard.title || 'visual_card',
            service: 'ui.visual_card',
            data: sanitizedCard,
            result: 'success',
            executedLocally: true
        });
    }

    const fallbackMsg = 'Ik kon geen antwoord genereren. Probeer het nog eens.';
    return {
        text: parsedOutput.displayText || fallbackMsg,
        spoken_text: parsedOutput.spokenText || parsedOutput.displayText || fallbackMsg,
        actions: actionsTaken,
        language: options.language || 'nl',
        confidence: 1.0,
        logs: executionLogs
    };
}
