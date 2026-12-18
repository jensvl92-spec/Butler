/**
 * SOTA Universal Charting & Data Analytics Engine (`chartTransforms.ts`)
 *
 * Powers Butler's ability to build ANY kind of chart or visualization:
 * - 23 chart types: line, area, stacked_area, stepline, bar, stacked_bar, horizontal_bar,
 *   mixed, pie, donut, polarArea, radar, radialBar, treemap, scatter, bubble, heatmap,
 *   rangeArea, rangeBar (Timeline/Gantt), candlestick, boxPlot, gauge, widget
 * - 7 data sources: history, statistics (long-term HA recorder), attribute, weather,
 *   snapshot (live multi-entity comparison), state_timeline (ON/OFF Gantt intervals),
 *   static (arbitrary datasets from PDFs, Sheets, user numbers, web search, calculations)
 * - Client-side analytics: time bucketing (hourly/daily/weekly/monthly/hour_of_day/day_of_week),
 *   7x24 weekday×hour heatmap matrix, daily boxplot quartiles, daily min/max range envelopes,
 *   moving average, cumulative sum, linear regression trendline + Pearson r correlation,
 *   sorting & top-N with "Overig" grouping.
 */

import { GraphPoint, WeatherGraphMetric } from './graphData';

export type UniversalChartType =
    | 'line'
    | 'area'
    | 'stacked_area'
    | 'stepline'
    | 'bar'
    | 'stacked_bar'
    | 'horizontal_bar'
    | 'mixed'
    | 'pie'
    | 'donut'
    | 'polarArea'
    | 'radar'
    | 'radialBar'
    | 'treemap'
    | 'scatter'
    | 'bubble'
    | 'heatmap'
    | 'rangeArea'
    | 'rangeBar'
    | 'candlestick'
    | 'boxPlot'
    | 'gauge'
    | 'widget';

export type GraphSeriesSource =
    | 'history'
    | 'statistics'
    | 'attribute'
    | 'weather'
    | 'snapshot'
    | 'state_timeline'
    | 'static';

export type AggregateMode =
    | 'none'
    | 'hourly'
    | 'daily'
    | 'weekly'
    | 'monthly'
    | 'hour_of_day'
    | 'day_of_week'
    | 'heatmap_hour_weekday'
    | 'boxplot_daily'
    | 'range_daily';

export type AggregateFn = 'avg' | 'sum' | 'min' | 'max' | 'delta' | 'count';

export interface GraphAnnotationLine {
    value: number | string;
    label?: string;
    color?: string;
    dashed?: boolean;
}

export interface GraphAnnotationBand {
    from: number | string;
    to: number | string;
    label?: string;
    color?: string;
}

export interface GraphAnnotations {
    y_lines?: GraphAnnotationLine[];
    y_bands?: GraphAnnotationBand[];
    x_lines?: GraphAnnotationLine[];
}

export interface UniversalGraphSeries {
    entity_id?: string;
    label: string;
    color?: string;
    yAxis?: 'left' | 'right';
    series_type?: 'line' | 'area' | 'column' | 'bar' | 'scatter';
    source?: GraphSeriesSource;
    // Attribute extraction
    attribute_paths?: string[];
    time_key?: string;
    value_key?: string;
    // Open-Meteo weather
    weather_metric?: WeatherGraphMetric;
    latitude?: number;
    longitude?: number;
    location_name?: string;
    include_forecast?: boolean;
    // Long-term HA recorder statistics
    stat_period?: '5minute' | 'hour' | 'day' | 'week' | 'month';
    stat_type?: 'mean' | 'min' | 'max' | 'sum' | 'state' | 'change';
    // State timeline (Gantt/RangeBar)
    active_states?: string[];
    // Static / custom dataset (for ANY chart without needing HA entities!)
    values?: number[];
    points?: Array<any>;
    // Math & analytics transforms
    formula?: string;
    unit?: string;
    decimals?: number;
    moving_average?: number;
    cumulative?: boolean;
}

export interface UniversalGraphConfig {
    id: string;
    title: string;
    subtitle?: string;
    period: string;
    series: UniversalGraphSeries[];
    chartType?: UniversalChartType;
    // Categorical labels (for bar, stacked_bar, horizontal_bar, pie, donut, radar, polarArea, radialBar, treemap)
    categories?: string[];
    // Analytics & transforms
    aggregate?: AggregateMode;
    aggFn?: AggregateFn;
    sort?: 'none' | 'asc' | 'desc';
    topN?: number;
    showTrendline?: boolean;
    // Cross-entity XY correlation (scatter plot of X vs Y)
    correlationX?: {
        source: 'history' | 'weather';
        entity_id?: string;
        weather_metric?: WeatherGraphMetric;
        label?: string;
        unit?: string;
    };
    // Threshold lines & shaded bands
    annotations?: GraphAnnotations;
    // Display options
    xLabel?: string;
    yLabel?: string;
    stacked?: boolean;
    showDataLabels?: boolean;
    // Gauge options
    gaugeMin?: number;
    gaugeMax?: number;
    // Sandboxed custom widget options
    widgetHtml?: string;
    widgetHeight?: number;
    widgetData?: any;
    // Resolution & streaming
    refreshIntervalMs?: number;
    highResolution?: boolean;
    showNowLine?: boolean;
    createdAt: number;
}

export const ALL_CHART_TYPES: UniversalChartType[] = [
    'line',
    'area',
    'stacked_area',
    'stepline',
    'bar',
    'stacked_bar',
    'horizontal_bar',
    'mixed',
    'pie',
    'donut',
    'polarArea',
    'radar',
    'radialBar',
    'treemap',
    'scatter',
    'bubble',
    'heatmap',
    'rangeArea',
    'rangeBar',
    'candlestick',
    'boxPlot',
    'gauge',
    'widget'
];

export const PROPORTIONAL_CHART_TYPES = new Set<UniversalChartType>([
    'pie',
    'donut',
    'polarArea',
    'radialBar'
]);

export function normalizeChartType(raw?: string | null): UniversalChartType {
    if (!raw) return 'line';
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    const aliases: Record<string, UniversalChartType> = {
        line: 'line',
        lijn: 'line',
        lijngrafiek: 'line',
        area: 'area',
        vlak: 'area',
        vlakgrafiek: 'area',
        stacked_area: 'stacked_area',
        gestapeld_vlak: 'stacked_area',
        stepline: 'stepline',
        step: 'stepline',
        trappen: 'stepline',
        bar: 'bar',
        column: 'bar',
        kolom: 'bar',
        staaf: 'bar',
        staafdiagram: 'bar',
        stacked_bar: 'stacked_bar',
        stacked_column: 'stacked_bar',
        gestapelde_staaf: 'stacked_bar',
        horizontal_bar: 'horizontal_bar',
        horizontale_staaf: 'horizontal_bar',
        barh: 'horizontal_bar',
        mixed: 'mixed',
        combo: 'mixed',
        combinatie: 'mixed',
        pie: 'pie',
        taart: 'pie',
        taartdiagram: 'pie',
        cirkel: 'pie',
        cirkeldiagram: 'pie',
        donut: 'donut',
        doughnut: 'donut',
        ring: 'donut',
        polararea: 'polarArea',
        polar_area: 'polarArea',
        polar: 'polarArea',
        radar: 'radar',
        spider: 'radar',
        spindiagram: 'radar',
        radialbar: 'radialBar',
        radial_bar: 'radialBar',
        radial: 'radialBar',
        treemap: 'treemap',
        tree_map: 'treemap',
        scatter: 'scatter',
        spreiding: 'scatter',
        spreidingsdiagram: 'scatter',
        puntenwolk: 'scatter',
        bubble: 'bubble',
        bubbel: 'bubble',
        heatmap: 'heatmap',
        heat_map: 'heatmap',
        warmtekaart: 'heatmap',
        rangearea: 'rangeArea',
        range_area: 'rangeArea',
        band: 'rangeArea',
        rangebar: 'rangeBar',
        range_bar: 'rangeBar',
        timeline: 'rangeBar',
        tijdlijn: 'rangeBar',
        gantt: 'rangeBar',
        candlestick: 'candlestick',
        candle: 'candlestick',
        ohlc: 'candlestick',
        boxplot: 'boxPlot',
        box_plot: 'boxPlot',
        box: 'boxPlot',
        gauge: 'gauge',
        teller: 'gauge',
        meter: 'gauge',
        snelheidsmeter: 'gauge',
        widget: 'widget',
        custom: 'widget',
        sankey: 'widget',
        waterfall: 'widget',
        funnel: 'widget'
    };
    return aliases[key] || 'line';
}

export function getChartTypeDisplayLabel(t?: UniversalChartType): { icon: string; label: string } {
    switch (t) {
        case 'area': return { icon: '🏔️', label: 'Vlakgrafiek' };
        case 'stacked_area': return { icon: '📚', label: 'Gestapeld Vlak' };
        case 'stepline': return { icon: '📶', label: 'Trappengrafiek' };
        case 'bar': return { icon: '📊', label: 'Staafdiagram' };
        case 'stacked_bar': return { icon: '🧱', label: 'Gestapeld Staaf' };
        case 'horizontal_bar': return { icon: '📏', label: 'Horizontale Staven' };
        case 'mixed': return { icon: '🔀', label: 'Combografiek' };
        case 'pie': return { icon: '🥧', label: 'Taartdiagram' };
        case 'donut': return { icon: '🍩', label: 'Donutdiagram' };
        case 'polarArea': return { icon: '🧭', label: 'Polair Diagram' };
        case 'radar': return { icon: '🕸️', label: 'Radardiagram' };
        case 'radialBar': return { icon: '⭕', label: 'Radiale Ringen' };
        case 'treemap': return { icon: '🗺️', label: 'Treemap' };
        case 'scatter': return { icon: '✨', label: 'Spreidingsdiagram' };
        case 'bubble': return { icon: '🫧', label: 'Bubbeldiagram' };
        case 'heatmap': return { icon: '🔥', label: 'Heatmap' };
        case 'rangeArea': return { icon: '〰️', label: 'Min/Max Band' };
        case 'rangeBar': return { icon: '📅', label: 'Tijdlijn / Gantt' };
        case 'candlestick': return { icon: '🕯️', label: 'Candlestick' };
        case 'boxPlot': return { icon: '📦', label: 'Boxplot' };
        case 'gauge': return { icon: '🎯', label: 'Live Teller' };
        case 'widget': return { icon: '🎨', label: 'Live Custom Widget' };
        default: return { icon: '📈', label: 'Lijngrafiek' };
    }
}

// ============================================================================
// Statistical & Mathematical Transforms
// ============================================================================

export function computeAggValue(vals: number[], fn: AggregateFn = 'avg'): number {
    if (vals.length === 0) return NaN;
    switch (fn) {
        case 'sum':
            return vals.reduce((a, b) => a + b, 0);
        case 'min':
            return Math.min(...vals);
        case 'max':
            return Math.max(...vals);
        case 'delta':
            return vals[vals.length - 1] - vals[0];
        case 'count':
            return vals.length;
        case 'avg':
        default:
            return vals.reduce((a, b) => a + b, 0) / vals.length;
    }
}

export function computeQuartiles(vals: number[]): [number, number, number, number, number] | null {
    const sorted = vals.filter(Number.isFinite).sort((a, b) => a - b);
    if (sorted.length === 0) return null;
    const pct = (p: number) => {
        const idx = (sorted.length - 1) * p;
        const lo = Math.floor(idx);
        const hi = Math.ceil(idx);
        if (lo === hi) return sorted[lo];
        return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
    };
    return [
        Number(sorted[0].toFixed(3)),
        Number(pct(0.25).toFixed(3)),
        Number(pct(0.5).toFixed(3)),
        Number(pct(0.75).toFixed(3)),
        Number(sorted[sorted.length - 1].toFixed(3))
    ];
}

export function applyMovingAverage(points: GraphPoint[], windowSize: number): GraphPoint[] {
    const w = Math.max(2, Math.min(200, Math.round(windowSize)));
    if (points.length < 2) return points;
    const out: GraphPoint[] = [];
    let running = 0;
    for (let i = 0; i < points.length; i++) {
        running += points[i].y;
        if (i >= w) running -= points[i - w].y;
        const denom = Math.min(i + 1, w);
        out.push({ x: points[i].x, y: Number((running / denom).toFixed(4)) });
    }
    return out;
}

export function applyCumulativeSum(points: GraphPoint[]): GraphPoint[] {
    let acc = 0;
    return points.map(pt => {
        acc += pt.y;
        return { x: pt.x, y: Number(acc.toFixed(4)) };
    });
}

export function computeLinearRegression(points: GraphPoint[]): {
    slope: number;
    intercept: number;
    r: number;
    r2: number;
    linePoints: GraphPoint[];
} | null {
    const valid = points.filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
    const n = valid.length;
    if (n < 2) return null;

    // Normalize X around mean for numerical stability with large epoch timestamps
    const meanX = valid.reduce((a, p) => a + p.x, 0) / n;
    const meanY = valid.reduce((a, p) => a + p.y, 0) / n;

    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (const p of valid) {
        const dx = p.x - meanX;
        const dy = p.y - meanY;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
    }
    if (sxx === 0) return null;

    const slope = sxy / sxx;
    const intercept = meanY - slope * meanX;
    const r = syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
    const r2 = r * r;

    let minX = valid[0].x;
    let maxX = valid[0].x;
    for (const p of valid) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
    }

    return {
        slope,
        intercept,
        r: Number(r.toFixed(3)),
        r2: Number(r2.toFixed(3)),
        linePoints: [
            { x: minX, y: Number((slope * minX + intercept).toFixed(4)) },
            { x: maxX, y: Number((slope * maxX + intercept).toFixed(4)) }
        ]
    };
}

/**
 * Aligns two time-series (X and Y) by nearest timestamp within `maxGapMs`
 * to build a scatter correlation dataset + Pearson r.
 */
export function buildCorrelationScatterPoints(
    xPoints: GraphPoint[],
    yPoints: GraphPoint[],
    maxGapMs = 35 * 60 * 1000
): { points: GraphPoint[]; r: number | null; r2: number | null; trendline: GraphPoint[] } {
    if (xPoints.length === 0 || yPoints.length === 0) {
        return { points: [], r: null, r2: null, trendline: [] };
    }
    const xs = [...xPoints].sort((a, b) => a.x - b.x);
    const ys = [...yPoints].sort((a, b) => a.x - b.x);

    const paired: GraphPoint[] = [];
    let j = 0;
    for (const xp of xs) {
        while (j + 1 < ys.length && Math.abs(ys[j + 1].x - xp.x) <= Math.abs(ys[j].x - xp.x)) {
            j++;
        }
        const yp = ys[j];
        if (yp && Math.abs(yp.x - xp.x) <= maxGapMs) {
            paired.push({ x: Number(xp.y.toFixed(3)), y: Number(yp.y.toFixed(3)) });
        }
    }

    // Cap to 400 well-spread scatter points for crisp performance
    const step = paired.length > 400 ? Math.ceil(paired.length / 400) : 1;
    const sampled = step > 1 ? paired.filter((_, idx) => idx % step === 0) : paired;
    const reg = computeLinearRegression(sampled);
    return {
        points: sampled,
        r: reg ? reg.r : null,
        r2: reg ? reg.r2 : null,
        trendline: reg ? reg.linePoints : []
    };
}

const NL_WEEKDAYS = ['Zo', 'Ma', 'Di', 'Wo', 'Do', 'Vr', 'Za'];
const NL_WEEKDAYS_MON_FIRST = [1, 2, 3, 4, 5, 6, 0]; // Ma..Zo

/**
 * Aggregates a numeric time-series into time buckets (hourly, daily, weekly, monthly)
 * or categorical profiles (hour_of_day, day_of_week).
 */
export function aggregateTimeSeries(
    points: GraphPoint[],
    mode: AggregateMode,
    fn: AggregateFn = 'avg',
    decimals?: number
): { points: Array<{ x: number | string; y: number }>; isCategorical: boolean; categories?: string[] } {
    if (!mode || mode === 'none' || points.length === 0) {
        return { points, isCategorical: false };
    }

    const roundVal = (v: number) => {
        if (typeof decimals === 'number' && Number.isFinite(decimals)) {
            const f = Math.pow(10, Math.max(0, Math.min(6, Math.trunc(decimals))));
            return Math.round(v * f) / f;
        }
        return Number(v.toFixed(3));
    };

    if (mode === 'hour_of_day') {
        const buckets: number[][] = Array.from({ length: 24 }, () => []);
        for (const p of points) {
            const h = new Date(p.x).getHours();
            if (h >= 0 && h < 24 && Number.isFinite(p.y)) buckets[h].push(p.y);
        }
        const categories = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);
        return {
            isCategorical: true,
            categories,
            points: categories.map((cat, h) => ({
                x: cat,
                y: buckets[h].length > 0 ? roundVal(computeAggValue(buckets[h], fn)) : 0
            }))
        };
    }

    if (mode === 'day_of_week') {
        const buckets: number[][] = Array.from({ length: 7 }, () => []);
        for (const p of points) {
            const d = new Date(p.x).getDay();
            if (d >= 0 && d < 7 && Number.isFinite(p.y)) buckets[d].push(p.y);
        }
        const categories = NL_WEEKDAYS_MON_FIRST.map(d => NL_WEEKDAYS[d]);
        return {
            isCategorical: true,
            categories,
            points: NL_WEEKDAYS_MON_FIRST.map((dayIdx, i) => ({
                x: categories[i],
                y: buckets[dayIdx].length > 0 ? roundVal(computeAggValue(buckets[dayIdx], fn)) : 0
            }))
        };
    }

    // Time-based bucketing (hourly, daily, weekly, monthly)
    const buckets = new Map<number, number[]>();
    for (const p of points) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        const d = new Date(p.x);
        let keyMs: number;
        if (mode === 'hourly') {
            d.setMinutes(0, 0, 0);
            keyMs = d.getTime();
        } else if (mode === 'daily') {
            d.setHours(0, 0, 0, 0);
            keyMs = d.getTime();
        } else if (mode === 'weekly') {
            const day = d.getDay();
            const diffToMon = (day + 6) % 7;
            d.setDate(d.getDate() - diffToMon);
            d.setHours(0, 0, 0, 0);
            keyMs = d.getTime();
        } else {
            // monthly
            d.setDate(1);
            d.setHours(0, 0, 0, 0);
            keyMs = d.getTime();
        }
        if (!buckets.has(keyMs)) buckets.set(keyMs, []);
        buckets.get(keyMs)!.push(p.y);
    }

    const out = Array.from(buckets.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([ts, vals]) => ({ x: ts, y: roundVal(computeAggValue(vals, fn)) }))
        .filter(pt => Number.isFinite(pt.y));

    return { points: out, isCategorical: false };
}

/**
 * Converts a time-series into a 7-weekday × 24-hour Matrix Heatmap!
 */
export function buildWeekdayHourHeatmapSeries(
    points: GraphPoint[],
    fn: AggregateFn = 'avg',
    decimals?: number
): Array<{ name: string; data: Array<{ x: string; y: number }> }> {
    const grid: number[][][] = Array.from({ length: 7 }, () =>
        Array.from({ length: 24 }, () => [])
    );
    for (const p of points) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        const d = new Date(p.x);
        grid[d.getDay()][d.getHours()].push(p.y);
    }
    const dec = typeof decimals === 'number' && Number.isFinite(decimals) ? Math.max(0, Math.min(4, decimals)) : 2;
    const factor = Math.pow(10, dec);

    // ApexCharts heatmap renders first series at bottom, so reverse Ma..Zo to put Ma at top
    return [...NL_WEEKDAYS_MON_FIRST].reverse().map(dayIdx => ({
        name: NL_WEEKDAYS[dayIdx],
        data: Array.from({ length: 24 }, (_, h) => {
            const vals = grid[dayIdx][h];
            const val = vals.length > 0 ? Math.round(computeAggValue(vals, fn) * factor) / factor : 0;
            return { x: `${String(h).padStart(2, '0')}u`, y: val };
        })
    }));
}

/**
 * Converts raw time-series into daily BoxPlot quartiles: [{ x: 'dd MMM', y: [min, Q1, med, Q3, max] }]
 */
export function buildDailyBoxPlotData(points: GraphPoint[]): Array<{ x: string; y: [number, number, number, number, number] }> {
    const buckets = new Map<number, number[]>();
    for (const p of points) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        const d = new Date(p.x);
        d.setHours(0, 0, 0, 0);
        const k = d.getTime();
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k)!.push(p.y);
    }
    const out: Array<{ x: string; y: [number, number, number, number, number] }> = [];
    for (const [ts, vals] of Array.from(buckets.entries()).sort((a, b) => a[0] - b[0])) {
        const q = computeQuartiles(vals);
        if (q) {
            const label = new Date(ts).toLocaleDateString('nl-BE', { day: '2-digit', month: 'short' });
            out.push({ x: label, y: q });
        }
    }
    return out;
}

/**
 * Converts raw time-series into daily RangeArea min/max band: [{ x: ts, y: [min, max] }]
 */
export function buildDailyRangeAreaData(points: GraphPoint[]): {
    rangePoints: Array<{ x: number; y: [number, number] }>;
    avgPoints: GraphPoint[];
} {
    const buckets = new Map<number, number[]>();
    for (const p of points) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        const d = new Date(p.x);
        d.setHours(0, 0, 0, 0);
        const k = d.getTime();
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k)!.push(p.y);
    }
    const rangePoints: Array<{ x: number; y: [number, number] }> = [];
    const avgPoints: GraphPoint[] = [];
    for (const [ts, vals] of Array.from(buckets.entries()).sort((a, b) => a[0] - b[0])) {
        if (vals.length === 0) continue;
        const min = Number(Math.min(...vals).toFixed(2));
        const max = Number(Math.max(...vals).toFixed(2));
        const avg = Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2));
        rangePoints.push({ x: ts, y: [min, max] });
        avgPoints.push({ x: ts, y: avg });
    }
    return { rangePoints, avgPoints };
}

/**
 * Converts Home Assistant raw state history records into RangeBar / Gantt intervals
 * for binary sensors, switches, climate modes, washing machines, presence, etc.
 */
export function extractStateTimelineIntervals(
    rawHistory: any[],
    label: string,
    endMs: number,
    activeStates?: string[]
): Array<{ x: string; y: [number, number]; stateLabel?: string }> {
    if (!Array.isArray(rawHistory) || rawHistory.length === 0) return [];

    const activeSet = Array.isArray(activeStates) && activeStates.length > 0
        ? new Set(activeStates.map(s => String(s).trim().toLowerCase()))
        : new Set(['on', 'home', 'open', 'playing', 'heating', 'cooling', 'drying', 'running', 'active', 'charging', 'occupied', 'detected', 'true', '1']);

    const inactiveSet = new Set(['off', 'not_home', 'away', 'closed', 'idle', 'standby', 'unavailable', 'unknown', 'false', '0', 'none', '']);

    const isStateActive = (st: string): boolean => {
        const lower = st.trim().toLowerCase();
        if (Array.isArray(activeStates) && activeStates.length > 0) {
            return activeSet.has(lower);
        }
        if (activeSet.has(lower)) return true;
        if (inactiveSet.has(lower)) return false;
        const num = Number(lower);
        if (Number.isFinite(num)) return num > 0;
        return true;
    };

    const intervals: Array<{ x: string; y: [number, number]; stateLabel?: string }> = [];
    let currentStart: number | null = null;
    let currentStateLabel = '';

    for (const item of rawHistory) {
        const st = String(item?.state ?? '').trim();
        const ts = new Date(item?.last_changed || item?.last_updated || 0).getTime();
        if (!Number.isFinite(ts) || ts <= 0) continue;

        if (isStateActive(st)) {
            if (currentStart === null) {
                currentStart = ts;
                currentStateLabel = st;
            }
        } else if (currentStart !== null) {
            if (ts > currentStart) {
                intervals.push({ x: label, y: [currentStart, ts], stateLabel: currentStateLabel });
            }
            currentStart = null;
        }
    }

    if (currentStart !== null && endMs > currentStart) {
        intervals.push({ x: label, y: [currentStart, endMs], stateLabel: currentStateLabel });
    }

    return intervals;
}

/**
 * Sorts & optionally top-N slices categorical items (grouping remainder into "Overig" for pie/donut/treemap).
 */
export function sortAndLimitCategories(
    items: Array<{ label: string; value: number; color?: string }>,
    sort: 'none' | 'asc' | 'desc' = 'none',
    topN?: number,
    groupOthers = false
): Array<{ label: string; value: number; color?: string }> {
    let list = items.filter(it => Number.isFinite(it.value));
    if (sort === 'desc') {
        list = [...list].sort((a, b) => b.value - a.value);
    } else if (sort === 'asc') {
        list = [...list].sort((a, b) => a.value - b.value);
    }
    if (typeof topN === 'number' && Number.isFinite(topN) && topN > 0 && list.length > topN) {
        const head = list.slice(0, Math.trunc(topN));
        if (groupOthers) {
            const tailSum = list.slice(Math.trunc(topN)).reduce((a, b) => a + b.value, 0);
            if (tailSum !== 0) {
                head.push({ label: 'Overig', value: Number(tailSum.toFixed(3)), color: '#64748b' });
            }
        }
        return head;
    }
    return list;
}
