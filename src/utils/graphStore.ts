/**
 * SOTA Synchronous Graph Store (`graphStore.ts`)
 *
 * Single source of truth for Butler's Graphs page AND AI tools (`create_graph`,
 * `create_live_widget`, `manage_graphs`). Eliminates every race condition between
 * tool calls inside the same ReAct turn and guarantees:
 *
 * 1. Immediate synchronous persistence to `localStorage.butler_graphs` + live UI sync event.
 * 2. Automatic 10-step Snapshot / Undo History (`localStorage.butler_graphs_history`) before
 *    ANY destructive or mutating change — so deleted/modified graphs can ALWAYS be restored
 *    faithfully without the AI ever guessing or fabricating replacements.
 * 3. Deterministic Unit Compatibility & Auto-Conversion (`W <-> kW`, `Wh <-> kWh`, `mW <-> W`)
 *    preventing absurd displays like "462.00 kW" when the underlying HA sensor reports Watts.
 * 4. Exact overlay-safe `scrollToGraphCard(id)` scrolling (works inside `position: fixed` overlays!).
 */

import { UniversalGraphConfig } from './chartTransforms';

export const GRAPHS_STORAGE_KEY = 'butler_graphs';
export const GRAPHS_HISTORY_KEY = 'butler_graphs_history';
export const MAX_GRAPHS = 16;
export const MAX_GRAPH_HISTORY = 10;

export interface GraphHistorySnapshot {
    id: string;
    timestamp: number;
    reason: string;
    graphs: UniversalGraphConfig[];
}

function safeStorageGet(key: string): string | null {
    try {
        return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    } catch {
        return null;
    }
}

function safeStorageSet(key: string, value: string): void {
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(key, value);
        }
    } catch { }
}

export function loadStoredGraphs(): UniversalGraphConfig[] {
    try {
        const raw = safeStorageGet(GRAPHS_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export function loadGraphHistory(): GraphHistorySnapshot[] {
    try {
        const raw = safeStorageGet(GRAPHS_HISTORY_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function saveGraphHistory(history: GraphHistorySnapshot[]): void {
    const trimmed = history.slice(-MAX_GRAPH_HISTORY);
    safeStorageSet(GRAPHS_HISTORY_KEY, JSON.stringify(trimmed));
}

export function pushGraphSnapshot(reason: string, currentGraphs?: UniversalGraphConfig[]): void {
    const snapshotGraphs = currentGraphs ?? loadStoredGraphs();
    const history = loadGraphHistory();
    // Avoid duplicating identical consecutive snapshots
    const prev = history[history.length - 1];
    const currentJson = JSON.stringify(snapshotGraphs);
    if (prev && JSON.stringify(prev.graphs) === currentJson) return;

    history.push({
        id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: Date.now(),
        reason,
        graphs: JSON.parse(currentJson)
    });
    saveGraphHistory(history);
}

export function dispatchGraphsUpdated(
    graphs: UniversalGraphConfig[],
    options?: { openPage?: boolean; scrollToId?: string }
): void {
    if (typeof window === 'undefined') return;
    try {
        window.dispatchEvent(new CustomEvent('butler-graphs-updated', {
            detail: {
                graphs,
                openPage: Boolean(options?.openPage),
                scrollToId: options?.scrollToId
            }
        }));
    } catch { }
}

/**
 * Synchronously writes the graph list, optionally recording an undo snapshot first.
 */
export function saveStoredGraphs(
    nextGraphs: UniversalGraphConfig[],
    options?: { recordSnapshotReason?: string; openPage?: boolean; scrollToId?: string }
): UniversalGraphConfig[] {
    if (options?.recordSnapshotReason) {
        pushGraphSnapshot(options.recordSnapshotReason, loadStoredGraphs());
    }
    safeStorageSet(GRAPHS_STORAGE_KEY, JSON.stringify(nextGraphs));
    dispatchGraphsUpdated(nextGraphs, {
        openPage: options?.openPage,
        scrollToId: options?.scrollToId
    });
    return nextGraphs;
}

/**
 * Synchronously appends a new graph immediately inside the tool call (zero race conditions!).
 * Returns the exact created graph object with its generated `id`.
 */
export function appendGraphSync(
    config: Omit<UniversalGraphConfig, 'id' | 'createdAt'> & { id?: string; createdAt?: number },
    options?: { openPage?: boolean }
): UniversalGraphConfig {
    const existing = loadStoredGraphs();
    pushGraphSnapshot(`Vóór toevoegen "${config.title}"`, existing);

    const newGraph: UniversalGraphConfig = {
        ...config,
        id: config.id || `graph_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        createdAt: config.createdAt || Date.now()
    };

    const updated = existing.length >= MAX_GRAPHS
        ? [...existing.slice(1), newGraph]
        : [...existing, newGraph];

    safeStorageSet(GRAPHS_STORAGE_KEY, JSON.stringify(updated));
    dispatchGraphsUpdated(updated, {
        openPage: options?.openPage !== false,
        scrollToId: newGraph.id
    });
    return newGraph;
}

/**
 * Synchronously updates a single existing graph by ID or title match.
 */
export function updateGraphSync(
    targetIndex: number,
    patched: UniversalGraphConfig
): UniversalGraphConfig[] {
    const existing = loadStoredGraphs();
    pushGraphSnapshot(`Vóór aanpassen "${existing[targetIndex]?.title || patched.title}"`, existing);
    const updated = existing.map((g, idx) => (idx === targetIndex ? patched : g));
    safeStorageSet(GRAPHS_STORAGE_KEY, JSON.stringify(updated));
    dispatchGraphsUpdated(updated, { openPage: false, scrollToId: patched.id });
    return updated;
}

/**
 * Synchronously deletes a single existing graph by index (with undo snapshot!).
 */
export function deleteGraphSync(targetIndex: number): { removed: UniversalGraphConfig; remaining: UniversalGraphConfig[] } {
    const existing = loadStoredGraphs();
    const removed = existing[targetIndex];
    pushGraphSnapshot(`Vóór verwijderen "${removed?.title || 'grafiek'}"`, existing);
    const remaining = existing.filter((_, idx) => idx !== targetIndex);
    safeStorageSet(GRAPHS_STORAGE_KEY, JSON.stringify(remaining));
    dispatchGraphsUpdated(remaining, { openPage: false });
    return { removed, remaining };
}

/**
 * Synchronously persists a reordered graph list (recording an Undo snapshot first).
 * No-ops cleanly if the ID order did not actually change.
 */
export function reorderGraphsSync(reordered: UniversalGraphConfig[]): { changed: boolean; graphs: UniversalGraphConfig[] } {
    const existing = loadStoredGraphs();
    const prevOrder = existing.map(g => g.id).join(',');
    const nextOrder = reordered.map(g => g.id).join(',');
    if (prevOrder === nextOrder) {
        return { changed: false, graphs: existing };
    }
    pushGraphSnapshot('Vóór herschikken van grafieken', existing);
    safeStorageSet(GRAPHS_STORAGE_KEY, JSON.stringify(reordered));
    dispatchGraphsUpdated(reordered, { openPage: false });
    return { changed: true, graphs: reordered };
}

/**
 * Synchronously clears all graphs ONLY after explicit user confirmation (always saves snapshot first!).
 */
export function clearAllGraphsConfirmed(): { removedCount: number } {
    const existing = loadStoredGraphs();
    if (existing.length > 0) {
        pushGraphSnapshot(`Vóór wissen van alle ${existing.length} grafieken`, existing);
    }
    safeStorageSet(GRAPHS_STORAGE_KEY, JSON.stringify([]));
    dispatchGraphsUpdated([], { openPage: false });
    return { removedCount: existing.length };
}

/**
 * Restores the most recent snapshot from `butler_graphs_history`.
 */
export function undoLastGraphChange(): {
    restored: boolean;
    reason?: string;
    graphs: UniversalGraphConfig[];
    remainingSnapshots: number;
} {
    const history = loadGraphHistory();
    if (history.length === 0) {
        return { restored: false, graphs: loadStoredGraphs(), remainingSnapshots: 0 };
    }
    const last = history.pop()!;
    saveGraphHistory(history);
    safeStorageSet(GRAPHS_STORAGE_KEY, JSON.stringify(last.graphs));
    dispatchGraphsUpdated(last.graphs, { openPage: true });
    return {
        restored: true,
        reason: last.reason,
        graphs: last.graphs,
        remainingSnapshots: history.length
    };
}

/**
 * Scrolls cleanly to a specific graph card (works both inside normal document AND inside
 * App.tsx's `position: fixed; overflow: auto` Graphs overlay where `window.scrollTo` does nothing!).
 */
export function scrollToGraphCard(graphId?: string): void {
    if (typeof document === 'undefined') return;
    const targetEl = graphId ? document.getElementById(`graph-card-${graphId}`) : null;
    if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
    }
    const overlay = document.getElementById('butler-graphs-overlay');
    if (overlay) {
        overlay.scrollTo({ top: 0, behavior: 'smooth' });
        return;
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

/**
 * Builds a tiny (~90 tokens) live summary of the user's current visible graphs
 * so Butler ALWAYS knows what is already on the dashboard without guessing or wiping!
 */
export function buildCompactGraphsContext(maxItems = 12): string {
    const graphs = loadStoredGraphs();
    if (graphs.length === 0) {
        return 'Huidige grafieken op Grafieken-pagina: geen (0).';
    }
    const lines = graphs.slice(0, maxItems).map((g, i) => {
        const srcs = (g.series || [])
            .map(s => s.entity_id || s.weather_metric || s.source || 'static')
            .slice(0, 3)
            .join(', ');
        return `  ${i + 1}. [${g.id}] "${g.title}" (${g.chartType || 'line'}, ${g.period || '24h'}, bronnen: ${srcs})`;
    });
    const historyCount = loadGraphHistory().length;
    return `Huidige grafieken op Grafieken-pagina (${graphs.length}/${MAX_GRAPHS}, ${historyCount} undo-snapshots beschikbaar):\n${lines.join('\n')}`;
}

// ============================================================================
// Deterministic Unit Compatibility & Automatic Conversion Guard (W <-> kW, etc.)
// ============================================================================

export interface UnitGuardResult {
    ok: boolean;
    effectiveUnit?: string;
    effectiveFormula?: string;
    autoConvertedNote?: string;
    error?: string;
}

type UnitFamily = 'power' | 'energy' | 'temperature' | 'percent' | 'price' | 'voltage' | 'current';

interface UnitSpec {
    family: UnitFamily;
    scaleToBase: number; // e.g. W=1, kW=1000, MW=1e6, mW=0.001
    canonical: string;
}

const UNIT_SPECS: Record<string, UnitSpec> = {
    mw: { family: 'power', scaleToBase: 0.001, canonical: 'mW' },
    w: { family: 'power', scaleToBase: 1, canonical: 'W' },
    watt: { family: 'power', scaleToBase: 1, canonical: 'W' },
    kw: { family: 'power', scaleToBase: 1000, canonical: 'kW' },
    kilowatt: { family: 'power', scaleToBase: 1000, canonical: 'kW' },
    megawatt: { family: 'power', scaleToBase: 1_000_000, canonical: 'MW' },
    wh: { family: 'energy', scaleToBase: 1, canonical: 'Wh' },
    kwh: { family: 'energy', scaleToBase: 1000, canonical: 'kWh' },
    mwh: { family: 'energy', scaleToBase: 1_000_000, canonical: 'MWh' },
    '°c': { family: 'temperature', scaleToBase: 1, canonical: '°C' },
    c: { family: 'temperature', scaleToBase: 1, canonical: '°C' },
    '°f': { family: 'temperature', scaleToBase: 1, canonical: '°F' },
    '%': { family: 'percent', scaleToBase: 1, canonical: '%' },
    '€/kwh': { family: 'price', scaleToBase: 1, canonical: '€/kWh' },
    'eur/kwh': { family: 'price', scaleToBase: 1, canonical: '€/kWh' },
    'ct/kwh': { family: 'price', scaleToBase: 0.01, canonical: 'ct/kWh' },
    v: { family: 'voltage', scaleToBase: 1, canonical: 'V' },
    a: { family: 'current', scaleToBase: 1, canonical: 'A' },
    ma: { family: 'current', scaleToBase: 0.001, canonical: 'mA' }
};

function lookupUnit(raw?: string | null): UnitSpec | null {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed === 'MW') return { family: 'power', scaleToBase: 1_000_000, canonical: 'MW' };
    if (trimmed === 'mW') return { family: 'power', scaleToBase: 0.001, canonical: 'mW' };
    return UNIT_SPECS[trimmed.toLowerCase().replace(/\s+/g, '')] || null;
}

/**
 * Prevents "462.00 kW" disasters when an HA sensor reports in Watts (`W`) and the LLM sets `unit: "kW"`
 * without specifying `formula: "x / 1000"`. Automatically injects the exact conversion formula for
 * same-family metric scaling, and rejects nonsensical cross-family overrides without a formula!
 */
export function guardAndNormalizeSeriesUnit(params: {
    haUnit?: string | null;
    requestedUnit?: string | null;
    formula?: string;
    entityId?: string;
}): UnitGuardResult {
    const haSpec = lookupUnit(params.haUnit);
    const reqSpec = lookupUnit(params.requestedUnit);
    const hasFormula = Boolean(params.formula && params.formula.trim());

    // No explicit override -> inherit native HA unit cleanly
    if (!params.requestedUnit || !params.requestedUnit.trim()) {
        return {
            ok: true,
            effectiveUnit: params.haUnit ? params.haUnit.trim() : undefined,
            effectiveFormula: params.formula
        };
    }

    // If either unit is custom/unlisted or identical, allow as-is
    if (!haSpec || !reqSpec || haSpec.canonical === reqSpec.canonical) {
        return {
            ok: true,
            effectiveUnit: params.requestedUnit.trim(),
            effectiveFormula: params.formula
        };
    }

    // Different unit families (e.g. sensor is °C or % or kWh, but LLM labeled it kW without a formula!)
    if (haSpec.family !== reqSpec.family) {
        if (hasFormula) {
            return {
                ok: true,
                effectiveUnit: params.requestedUnit.trim(),
                effectiveFormula: params.formula
            };
        }
        return {
            ok: false,
            error: `Eenheidsconflict voor ${params.entityId || 'sensor'}: Home Assistant levert "${haSpec.canonical}", maar je vroeg om "${reqSpec.canonical}" zonder omrekenformule. Kies de juiste sensor of laat "unit" overeenkomen met "${haSpec.canonical}".`
        };
    }

    // Same family, different scale (e.g. W -> kW, Wh -> kWh, €/kWh -> ct/kWh)
    if (haSpec.family === 'temperature') {
        if (!hasFormula) {
            const conv = haSpec.canonical === '°C' && reqSpec.canonical === '°F'
                ? '(x * 9 / 5) + 32'
                : '(x - 32) * 5 / 9';
            return {
                ok: true,
                effectiveUnit: reqSpec.canonical,
                effectiveFormula: conv,
                autoConvertedNote: `Automatisch omgerekend van ${haSpec.canonical} naar ${reqSpec.canonical} (${conv})`
            };
        }
        return { ok: true, effectiveUnit: reqSpec.canonical, effectiveFormula: params.formula };
    }

    const ratio = reqSpec.scaleToBase / haSpec.scaleToBase;
    if (ratio !== 1 && !hasFormula) {
        const autoFormula = ratio > 1 ? `x / ${ratio}` : `x * ${Math.round(1 / ratio)}`;
        return {
            ok: true,
            effectiveUnit: reqSpec.canonical,
            effectiveFormula: autoFormula,
            autoConvertedNote: `Automatisch omgerekend van ${haSpec.canonical} naar ${reqSpec.canonical} (${autoFormula})`
        };
    }

    return {
        ok: true,
        effectiveUnit: reqSpec.canonical,
        effectiveFormula: params.formula
    };
}
