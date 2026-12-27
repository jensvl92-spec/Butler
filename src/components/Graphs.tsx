import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Chart from 'react-apexcharts';
import { ApexOptions } from 'apexcharts';
import { useApp } from '../lib/AppContext';
import { buildHAUrl, sanitizeHAToken, fetchWithTimeout } from '../utils/home-assistant';
import {
    GraphPoint,
    WeatherGraphMetric,
    WEATHER_GRAPH_METRICS,
    normalizeWeatherMetric,
    resolveHomeOrUserCoordinates,
    fetchOpenMeteoWeatherSeries,
    resolvePeriodMs,
    downsampleLTTB,
    applyFormulaToPoints,
    extractAttributeTimeSeries
} from '../utils/graphData';
import {
    UniversalChartType,
    UniversalGraphConfig,
    UniversalGraphSeries,
    PROPORTIONAL_CHART_TYPES,
    normalizeChartType,
    getChartTypeDisplayLabel,
    applyMovingAverage,
    applyCumulativeSum,
    computeLinearRegression,
    buildCorrelationScatterPoints,
    aggregateTimeSeries,
    buildWeekdayHourHeatmapSeries,
    buildDailyBoxPlotData,
    buildDailyRangeAreaData,
    extractStateTimelineIntervals,
    sortAndLimitCategories
} from '../utils/chartTransforms';
import {
    buildEntitySnapshotMap,
    buildSandboxedWidgetSrcDoc
} from '../utils/liveWidgetSandbox';
import {
    GRAPHS_STORAGE_KEY,
    MAX_GRAPHS,
    loadStoredGraphs,
    loadGraphHistory,
    appendGraphSync,
    deleteGraphSync,
    reorderGraphsSync,
    undoLastGraphChange,
    scrollToGraphCard
} from '../utils/graphStore';
import { AIChat } from './AIChat';

// Re-export legacy names for backward compatibility
export type GraphSeries = UniversalGraphSeries;
export type GraphConfig = UniversalGraphConfig;
export { GRAPHS_STORAGE_KEY, MAX_GRAPHS };

interface GraphsProps {
    onBack: () => void;
}

const GRAPHS_APP_VERSION = 'v3.20.1';

const DEFAULT_COLORS = [
    '#6366f1', '#10b981', '#f59e0b', '#06b6d4',
    '#ef4444', '#a78bfa', '#ec4899', '#84cc16',
    '#14b8a6', '#f97316', '#3b82f6', '#eab308'
];

type ApexChartType =
    | 'line' | 'area' | 'bar' | 'pie' | 'donut' | 'radialBar'
    | 'scatter' | 'bubble' | 'heatmap' | 'candlestick' | 'boxPlot'
    | 'radar' | 'polarArea' | 'rangeBar' | 'rangeArea' | 'treemap';

/**
 * Recursively strips any object keys whose value is `undefined`.
 * CRITICAL for ApexCharts v5: `Utils.extend(defaults, opts)` treats explicit
 * `{ plotOptions: undefined }` or `{ fill: undefined }` as an overwrite of the
 * built-in default `{ plotOptions: { line: ... } }`, crashing with
 * "Cannot read properties of undefined (reading 'line')".
 */
function stripUndefinedDeep<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        return value.map(item => stripUndefinedDeep(item)) as unknown as T;
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
        if (v === undefined) continue;
        out[k] = typeof v === 'object' && v !== null ? stripUndefinedDeep(v) : v;
    }
    return out as T;
}

interface LoadedGraphPayload {
    seriesPoints: GraphPoint[][];
    timelineIntervals?: Array<{ name: string; color?: string; data: Array<{ x: string; y: [number, number] }> }>;
    correlationXPoints?: GraphPoint[];
}

class ChartErrorBoundary extends React.Component<
    { children: React.ReactNode; resetKey?: string | number },
    { hasError: boolean; error: Error | null }
> {
    constructor(props: { children: React.ReactNode; resetKey?: string | number }) {
        super(props);
        this.state = { hasError: false, error: null };
    }

    static getDerivedStateFromError(error: any) {
        return { hasError: true, error };
    }

    componentDidUpdate(prevProps: { resetKey?: string | number }) {
        if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
            this.setState({ hasError: false, error: null });
        }
    }

    componentDidCatch(error: any, errorInfo: any) {
        console.error('ApexCharts Error:', error, errorInfo);
    }

    render() {
        if (this.state.hasError) {
            return (
                <div style={{ minHeight: 260, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#ef4444', textAlign: 'center', padding: '16px', gap: '8px' }}>
                    <p style={{ fontWeight: 'bold', margin: 0 }}>⚠️ Grafiek-weergavefout ({GRAPHS_APP_VERSION})</p>
                    <p style={{ fontSize: '0.8rem', margin: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>{this.state.error?.message || 'Onbekende renderfout'}</p>
                    <button
                        onClick={() => this.setState({ hasError: false, error: null })}
                        style={{
                            marginTop: '6px',
                            background: 'rgba(99, 102, 241, 0.2)',
                            border: '1px solid rgba(99, 102, 241, 0.45)',
                            color: '#e0e7ff',
                            borderRadius: '8px',
                            padding: '6px 12px',
                            fontSize: '0.78rem',
                            cursor: 'pointer'
                        }}
                    >
                        ↻ Opnieuw proberen
                    </button>
                </div>
            );
        }
        return this.props.children;
    }
}

// ============================================================================
// SOTA Hardware-Accelerated 270° Live 1-Second Radial Cockpit Gauge
// ============================================================================
const RadialGaugeView = React.memo(({
    graph,
    points,
    liveEntity
}: {
    graph: GraphConfig;
    points: GraphPoint[];
    liveEntity?: any;
}) => {
    const primary = graph.series[0];
    const unit = primary?.unit || liveEntity?.attributes?.unit_of_measurement || '';
    const decimals = typeof primary?.decimals === 'number'
        ? primary.decimals
        : (unit.toLowerCase() === 'kw' ? 2 : unit.toLowerCase() === 'w' ? 0 : 1);

    let currentVal: number | null = null;
    let lastTs = Date.now();
    const isStaticGauge = primary?.source === 'static';

    if (isStaticGauge && Array.isArray(primary?.values) && primary.values.length > 0) {
        const v = Number(primary.values[primary.values.length - 1]);
        if (Number.isFinite(v)) currentVal = v;
    } else if (liveEntity && liveEntity.state !== undefined) {
        const rawNum = Number(String(liveEntity.state).trim());
        if (Number.isFinite(rawNum)) {
            let pt: GraphPoint = { x: new Date(liveEntity.last_changed || liveEntity.last_updated || Date.now()).getTime(), y: rawNum };
            if (primary?.formula || typeof primary?.decimals === 'number') {
                try {
                    const out = applyFormulaToPoints([pt], primary.formula, primary.decimals);
                    if (out.length > 0) pt = out[0];
                } catch { }
            }
            currentVal = pt.y;
            lastTs = pt.x;
        }
    }
    if (currentVal === null && points.length > 0) {
        currentVal = points[points.length - 1].y;
        lastTs = points[points.length - 1].x;
    }

    const stats = useMemo(() => {
        const historyVals = points.map(p => p.y).filter(Number.isFinite);
        // Only display Min / Gem. / Piek when we have real history (>= 2 points),
        // preventing misleading identical 461 / 461 / 461 cards from a single live reading!
        if (historyVals.length < 2) return null;
        const vals = currentVal !== null && Number.isFinite(currentVal) ? [...historyVals, currentVal] : historyVals;
        return {
            min: Math.min(...vals),
            max: Math.max(...vals),
            avg: vals.reduce((a, b) => a + b, 0) / vals.length
        };
    }, [points, currentVal]);

    const unitLower = unit.trim().toLowerCase();
    const minVal = typeof graph.gaugeMin === 'number' && Number.isFinite(graph.gaugeMin) ? graph.gaugeMin : 0;
    const defaultMax = unitLower === 'kw' ? 10 : unitLower === 'w' ? 6000 : unitLower === '%' ? 100 : unitLower.includes('°c') ? 35 : 100;
    const baseMax = typeof graph.gaugeMax === 'number' && Number.isFinite(graph.gaugeMax) && graph.gaugeMax > minVal ? graph.gaugeMax : defaultMax;
    const maxVal = currentVal !== null && Math.abs(currentVal) > baseMax ? Math.ceil(Math.abs(currentVal) * 1.2) : baseMax;

    const val = currentVal ?? 0;
    const isExporting = val < 0 && minVal >= 0;
    const pct = isExporting
        ? Math.min(1, Math.abs(val) / Math.max(0.001, maxVal))
        : Math.max(0, Math.min(1, (val - minVal) / Math.max(0.001, maxVal - minVal)));

    const arcColor = isExporting
        ? '#10b981'
        : pct < 0.25 ? '#10b981'
            : pct < 0.55 ? '#6366f1'
                : pct < 0.8 ? '#f59e0b'
                    : '#ef4444';

    const radius = 92;
    const circumference = 2 * Math.PI * radius;
    const arcLength = circumference * 0.75;
    const dashOffset = arcLength * (1 - pct);
    const fmt = (n: number) => n.toFixed(decimals);
    const timeStr = new Date(lastTs).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    return (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '8px 0 4px' }}>
            <div style={{ position: 'relative', width: 232, height: 214, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <svg width="232" height="214" viewBox="0 0 232 214" style={{ overflow: 'visible' }}>
                    <g transform="rotate(135 116 116)">
                        <circle
                            cx="116" cy="116" r={radius}
                            fill="none" stroke="rgba(148, 163, 184, 0.16)" strokeWidth="16"
                            strokeDasharray={`${arcLength} ${circumference}`} strokeLinecap="round"
                        />
                        <circle
                            cx="116" cy="116" r={radius}
                            fill="none" stroke={arcColor} strokeWidth="16"
                            strokeDasharray={`${arcLength} ${circumference}`} strokeDashoffset={dashOffset} strokeLinecap="round"
                            style={{
                                transition: 'stroke-dashoffset 0.35s cubic-bezier(0.22, 1, 0.36, 1), stroke 0.35s ease',
                                filter: `drop-shadow(0 0 8px ${arcColor}66)`
                            }}
                        />
                    </g>
                    <text x="42" y="198" fill="rgba(148,163,184,0.8)" fontSize="11" textAnchor="start">
                        {minVal}{unit ? ` ${unit}` : ''}
                    </text>
                    <text x="190" y="198" fill="rgba(148,163,184,0.8)" fontSize="11" textAnchor="end">
                        {maxVal}{unit ? ` ${unit}` : ''}
                    </text>
                </svg>

                <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', paddingTop: '8px' }}>
                    <div style={{ fontSize: '2.25rem', fontWeight: 800, fontVariantNumeric: 'tabular-nums', color: '#f8fafc', lineHeight: 1.05, letterSpacing: '-0.02em' }}>
                        {currentVal !== null ? fmt(currentVal) : '--'}
                    </div>
                    <div style={{ fontSize: '0.9rem', fontWeight: 700, color: arcColor, marginTop: '2px' }}>
                        {unit || primary?.label || ''}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginTop: '8px', fontSize: '0.72rem', color: '#94a3b8' }}>
                        <span style={{ width: 7, height: 7, borderRadius: '50%', background: isStaticGauge ? '#6366f1' : '#10b981', boxShadow: isStaticGauge ? '0 0 6px #6366f1' : '0 0 6px #10b981' }} />
                        <span>{isStaticGauge ? 'Statisch' : (isExporting ? '☀️ Teruglevering' : 'Live 1s')} {!isStaticGauge ? `• ${timeStr}` : ''}</span>
                    </div>
                </div>
            </div>

            {stats && !isStaticGauge && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px', width: '100%', marginTop: '6px' }}>
                    {[
                        { label: 'Min', value: `${fmt(stats.min)} ${unit}`.trim() },
                        { label: 'Gem.', value: `${fmt(stats.avg)} ${unit}`.trim() },
                        { label: 'Piek', value: `${fmt(stats.max)} ${unit}`.trim() }
                    ].map((st) => (
                        <div key={st.label} style={{ background: 'rgba(15, 23, 42, 0.55)', border: '1px solid rgba(148,163,184,0.16)', borderRadius: '10px', padding: '7px 8px', textAlign: 'center' }}>
                            <div style={{ fontSize: '0.68rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{st.label}</div>
                            <div style={{ fontSize: '0.84rem', fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: '#f8fafc', marginTop: '2px' }}>{st.value}</div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
});

// ============================================================================
// SOTA Zero-Network Sandboxed Generative Live/Custom Widget Runtime
// ============================================================================
const SandboxedLiveWidgetView = React.memo(({
    graph,
    entityStates
}: {
    graph: GraphConfig;
    entityStates: Record<string, any>;
}) => {
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const entityIds = useMemo(
        () => (graph.series || []).map(s => s.entity_id || '').filter(Boolean),
        [graph.series]
    );

    const initialSnapshotRef = useRef<Record<string, any> | null>(null);
    if (!initialSnapshotRef.current) {
        initialSnapshotRef.current = buildEntitySnapshotMap(entityIds, entityStates);
    }

    const srcDoc = useMemo(
        () => buildSandboxedWidgetSrcDoc(graph.widgetHtml || '', initialSnapshotRef.current || {}, graph.widgetData),
        [graph.id, graph.widgetHtml, graph.widgetData]
    );

    const entityVersionKey = entityIds
        .map(id => `${id}=${entityStates?.[id]?.state ?? ''}:${entityStates?.[id]?.last_updated ?? ''}`)
        .join('|');

    const pushSnapshot = useCallback(() => {
        if (entityIds.length === 0) return;
        const win = iframeRef.current?.contentWindow;
        if (!win) return;
        const entities = buildEntitySnapshotMap(entityIds, entityStates);
        try {
            win.postMessage({ type: 'butler_ha_update', timestamp: Date.now(), entities }, '*');
        } catch { }
    }, [entityIds, entityStates]);

    useEffect(() => {
        pushSnapshot();
    }, [entityVersionKey, pushSnapshot]);

    const widgetHeight = Math.max(180, Math.min(640, Number(graph.widgetHeight) || 320));

    return (
        <iframe
            ref={iframeRef}
            title={graph.title}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            onLoad={pushSnapshot}
            style={{
                width: '100%',
                height: `${widgetHeight}px`,
                border: 'none',
                borderRadius: '12px',
                background: 'transparent',
                display: 'block'
            }}
        />
    );
});

// ============================================================================
// Helper: Build Daily OHLC Candlesticks from raw numeric points
// ============================================================================
function buildOHLCFromPoints(points: GraphPoint[], bucketMs: number): Array<{ x: number; y: [number, number, number, number] }> {
    const sorted = [...points].sort((a, b) => a.x - b.x);
    const buckets = new Map<number, number[]>();
    for (const p of sorted) {
        const key = Math.floor(p.x / bucketMs) * bucketMs;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key)!.push(p.y);
    }
    return Array.from(buckets.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([ts, vals]) => ({
            x: ts,
            y: [
                Number(vals[0].toFixed(3)),
                Number(Math.max(...vals).toFixed(3)),
                Number(Math.min(...vals).toFixed(3)),
                Number(vals[vals.length - 1].toFixed(3))
            ] as [number, number, number, number]
        }));
}

// ============================================================================
// Helper: Build ApexCharts Annotations from GraphConfig.annotations + Now-line
// ============================================================================
function buildApexAnnotations(graph: GraphConfig, showNowMarker: boolean, now: number): ApexOptions['annotations'] | undefined {
    const xaxis: any[] = [];
    const yaxis: any[] = [];

    if (showNowMarker) {
        xaxis.push({
            x: now,
            borderColor: '#f59e0b',
            strokeDashArray: 4,
            label: {
                text: 'Nu',
                orientation: 'horizontal',
                style: { color: '#111827', background: '#f59e0b', fontSize: '11px', fontWeight: 700 }
            }
        });
    }

    if (graph.annotations?.x_lines) {
        for (const xl of graph.annotations.x_lines) {
            const xVal = typeof xl.value === 'number' ? xl.value : Date.parse(String(xl.value));
            xaxis.push({
                x: Number.isFinite(xVal) ? xVal : xl.value,
                borderColor: xl.color || '#f59e0b',
                strokeDashArray: xl.dashed === false ? 0 : 4,
                label: xl.label ? {
                    text: xl.label,
                    style: { color: '#f8fafc', background: xl.color || '#f59e0b', fontSize: '11px', fontWeight: 600 }
                } : undefined
            });
        }
    }

    if (graph.annotations?.y_lines) {
        for (const yl of graph.annotations.y_lines) {
            const yVal = Number(yl.value);
            if (!Number.isFinite(yVal)) continue;
            yaxis.push({
                y: yVal,
                borderColor: yl.color || '#ef4444',
                strokeDashArray: yl.dashed === false ? 0 : 4,
                label: yl.label ? {
                    text: yl.label,
                    style: { color: '#f8fafc', background: yl.color || '#ef4444', fontSize: '11px', fontWeight: 600 }
                } : undefined
            });
        }
    }

    if (graph.annotations?.y_bands) {
        for (const yb of graph.annotations.y_bands) {
            const y1 = Number(yb.from);
            const y2 = Number(yb.to);
            if (!Number.isFinite(y1) || !Number.isFinite(y2)) continue;
            yaxis.push({
                y: Math.min(y1, y2),
                y2: Math.max(y1, y2),
                fillColor: yb.color || '#10b981',
                opacity: 0.14,
                borderColor: 'transparent',
                label: yb.label ? {
                    text: yb.label,
                    style: { color: '#f8fafc', background: yb.color || '#10b981', fontSize: '10px', fontWeight: 600 }
                } : undefined
            });
        }
    }

    if (xaxis.length === 0 && yaxis.length === 0) return undefined;
    return { ...(xaxis.length > 0 ? { xaxis } : {}), ...(yaxis.length > 0 ? { yaxis } : {}) };
}

interface ScrubSeriesMeta {
    name: string;
    color: string;
    unit?: string;
    decimals?: number;
    points: GraphPoint[];
}

interface ScrubMeta {
    minTime: number;
    maxTime: number;
    isStepline: boolean;
    series: ScrubSeriesMeta[];
}

function findPointAtTimestamp(
    points: GraphPoint[],
    targetTs: number,
    isStepline: boolean
): { point: GraphPoint; index: number } | null {
    const n = points.length;
    if (n === 0) return null;
    if (n === 1) return { point: points[0], index: 0 };

    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (points[mid].x < targetTs) lo = mid + 1;
        else hi = mid;
    }

    if (isStepline) {
        if (points[lo].x <= targetTs) return { point: points[lo], index: lo };
        if (lo > 0) return { point: points[lo - 1], index: lo - 1 };
        return { point: points[0], index: 0 };
    }

    if (lo === 0) return { point: points[0], index: 0 };
    const prev = points[lo - 1];
    const curr = points[lo];
    return Math.abs(targetTs - prev.x) <= Math.abs(curr.x - targetTs)
        ? { point: prev, index: lo - 1 }
        : { point: curr, index: lo };
}

function formatScrubTimestamp(ts: number, isHighRes: boolean, spanMs: number): string {
    const d = new Date(ts);
    if (isHighRes || spanMs <= 30 * 60 * 1000) {
        return d.toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
    const datePart = d.toLocaleDateString('nl-BE', { day: 'numeric', month: 'short' });
    const timePart = d.toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' });
    return `${datePart} • ${timePart}`;
}

// ============================================================================
// Universal Memoized Graph Card Component (Supports ALL 23 Chart Types!)
// ============================================================================
const GraphCard = React.memo(({
    graph,
    payload,
    entityStates,
    onDelete,
    loading,
    error,
    warning,
    canReorder,
    isPressing,
    isDragging,
    isAnyDragging,
    onCardTouchStart,
    onCardPointerDown
}: {
    graph: GraphConfig;
    payload: LoadedGraphPayload | undefined;
    entityStates: Record<string, any>;
    onDelete: (id: string) => void;
    loading: boolean;
    error: string | undefined;
    warning?: string | undefined;
    canReorder?: boolean;
    isPressing?: boolean;
    isDragging?: boolean;
    isAnyDragging?: boolean;
    onCardTouchStart?: (e: React.TouchEvent<HTMLDivElement>, id: string, fromGrip: boolean) => void;
    onCardPointerDown?: (e: React.PointerEvent<HTMLDivElement>, id: string, fromGrip: boolean) => void;
}) => {
    const chartType: UniversalChartType = normalizeChartType(graph.chartType);
    const isWidget = chartType === 'widget' && Boolean(graph.widgetHtml);
    const isGauge = chartType === 'gauge';
    const isStaticOnly = graph.series.length > 0 && graph.series.every(s => s.source === 'static');
    const isSnapshotGraph = graph.series.some(s => s.source === 'snapshot');
    const isAttributeGraph = graph.series.some(s => s.source === 'attribute');
    const hasWeatherSeries = graph.series.some(s => s.source === 'weather');
    const hasFormula = graph.series.some(s => Boolean(s.formula && s.formula.trim()));
    const periodMs = resolvePeriodMs(graph.period);
    const isHighRes = Boolean(graph.highResolution || (!isAttributeGraph && !isStaticOnly && !isSnapshotGraph && periodMs <= 30 * 60 * 1000));

    const seriesData = payload?.seriesPoints;

    const primaryUnit = graph.series.find(s => s.unit)?.unit || '';
    const primaryDecimals = graph.series.find(s => typeof s.decimals === 'number')?.decimals;

    const formatVal = useCallback((val: number, unit?: string, decimals?: number) => {
        if (!Number.isFinite(val)) return '-';
        const dec = typeof decimals === 'number' ? decimals : primaryDecimals;
        const u = unit !== undefined ? unit : primaryUnit;
        const text = typeof dec === 'number' ? val.toFixed(dec) : Number(val.toFixed(2)).toString();
        return u ? `${text} ${u}` : text;
    }, [primaryUnit, primaryDecimals]);

    // Compute Universal ApexCharts { apexType, apexSeries, apexOptions, hasData, correlationNote, chartHeight }
    const computedChart = useMemo(() => {
        if (isWidget || isGauge) {
            return { apexType: 'line' as const, apexSeries: [] as any[], apexOptions: {} as ApexOptions, hasData: true, correlationNote: '', chartHeight: 300 };
        }

        const colors = graph.series.map((s, i) => s.color || DEFAULT_COLORS[i % DEFAULT_COLORS.length]);
        const baseChart: ApexOptions['chart'] = {
            background: 'transparent',
            toolbar: {
                show: true,
                tools: { download: true, zoom: false, selection: false, zoomin: true, zoomout: true, pan: false, reset: true }
            },
            zoom: { enabled: false },
            animations: { enabled: false }
        };

        // Helper: extract snapshot/static categorical pairs [{ label, value, color }]
        const extractCategoricalPairs = (): Array<{ label: string; value: number; color?: string }> => {
            // Case 1: Single static series with categories[] + values[]
            if (graph.series.length === 1 && graph.series[0].source === 'static') {
                const s0 = graph.series[0];
                if (Array.isArray(s0.points) && s0.points.length > 0) {
                    return s0.points
                        .map((p: any, idx: number) => ({
                            label: String(p?.x ?? p?.label ?? p?.name ?? `#${idx + 1}`),
                            value: Number(p?.y ?? p?.value),
                            color: p?.color || DEFAULT_COLORS[idx % DEFAULT_COLORS.length]
                        }))
                        .filter(it => Number.isFinite(it.value));
                }
                if (Array.isArray(s0.values) && s0.values.length > 0) {
                    return s0.values
                        .map((v, idx) => ({
                            label: graph.categories?.[idx] || `#${idx + 1}`,
                            value: Number(v),
                            color: DEFAULT_COLORS[idx % DEFAULT_COLORS.length]
                        }))
                        .filter(it => Number.isFinite(it.value));
                }
            }

            // Case 2: Multiple series (snapshot entities, or aggregated history/static series -> 1 value per series!)
            const items: Array<{ label: string; value: number; color?: string }> = [];
            graph.series.forEach((s, idx) => {
                let val = NaN;
                if (s.source === 'snapshot' && s.entity_id) {
                    const st = entityStates?.[s.entity_id];
                    const raw = Number(String(st?.state ?? '').trim());
                    if (Number.isFinite(raw)) {
                        if (s.formula || typeof s.decimals === 'number') {
                            try {
                                const out = applyFormulaToPoints([{ x: Date.now(), y: raw }], s.formula, s.decimals);
                                val = out.length > 0 ? out[0].y : raw;
                            } catch { val = raw; }
                        } else {
                            val = raw;
                        }
                    }
                } else if (s.source === 'static') {
                    if (Array.isArray(s.values) && s.values.length > 0) {
                        val = Number(s.values[0]);
                    } else if (Array.isArray(s.points) && s.points.length > 0) {
                        val = Number(s.points[0]?.y ?? s.points[0]?.value);
                    }
                } else if (seriesData && seriesData[idx] && seriesData[idx].length > 0) {
                    const pts = seriesData[idx];
                    val = pts[pts.length - 1].y;
                }
                if (Number.isFinite(val)) {
                    items.push({ label: s.label || s.entity_id || `Reeks ${idx + 1}`, value: val, color: s.color || DEFAULT_COLORS[idx % DEFAULT_COLORS.length] });
                }
            });
            return items;
        };

        // ------------------------------------------------------------------
        // A. PROPORTIONAL CHARTS: pie, donut, polarArea, radialBar
        // ------------------------------------------------------------------
        if (PROPORTIONAL_CHART_TYPES.has(chartType)) {
            const propApexType = chartType as 'pie' | 'donut' | 'polarArea' | 'radialBar';
            const rawItems = extractCategoricalPairs();
            const isRadial = propApexType === 'radialBar';
            const cleaned = sortAndLimitCategories(
                rawItems.map(it => ({ ...it, value: isRadial ? it.value : Math.max(0, it.value) })),
                graph.sort || (isRadial ? 'none' : 'desc'),
                graph.topN,
                !isRadial
            );
            if (cleaned.length === 0) {
                return { apexType: propApexType as ApexChartType, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 320 };
            }

            const maxAbs = Math.max(...cleaned.map(c => Math.abs(c.value)), 1);
            const scaleToPct = isRadial && maxAbs > 100;
            const values = cleaned.map(c =>
                scaleToPct ? Number(((c.value / maxAbs) * 100).toFixed(1)) : Number(c.value.toFixed(primaryDecimals ?? 2))
            );
            const labels = cleaned.map(c => c.label);
            const sliceColors = cleaned.map((c, i) => c.color || DEFAULT_COLORS[i % DEFAULT_COLORS.length]);

            const opts: ApexOptions = {
                chart: { ...baseChart, type: propApexType, height: 320 },
                theme: { mode: 'dark' },
                labels,
                colors: sliceColors,
                stroke: { show: propApexType !== 'radialBar', width: 2, colors: ['#0f172a'] },
                legend: { position: 'bottom', fontSize: '12px' },
                dataLabels: {
                    enabled: graph.showDataLabels !== false,
                    formatter: (val: number) => `${val.toFixed(1)}%`
                },
                tooltip: {
                    y: {
                        formatter: (_val: number, optsCtx?: { seriesIndex?: number }) => {
                            const orig = typeof optsCtx?.seriesIndex === 'number' ? cleaned[optsCtx.seriesIndex]?.value : _val;
                            return formatVal(orig ?? _val);
                        }
                    }
                },
                plotOptions: propApexType === 'donut'
                    ? {
                        pie: {
                            donut: {
                                size: '62%',
                                labels: {
                                    show: true,
                                    total: {
                                        show: true,
                                        label: 'Totaal',
                                        color: '#94a3b8',
                                        formatter: () => formatVal(cleaned.reduce((a, b) => a + b.value, 0))
                                    }
                                }
                            }
                        }
                    }
                    : isRadial
                        ? {
                            radialBar: {
                                hollow: { size: '32%' },
                                track: { background: 'rgba(148,163,184,0.14)' },
                                dataLabels: {
                                    name: { fontSize: '13px', color: '#cbd5e1' },
                                    value: {
                                        fontSize: '16px',
                                        fontWeight: 700,
                                        color: '#f8fafc',
                                        formatter: (v: number) => scaleToPct ? `${v}%` : formatVal(v, primaryUnit || '%')
                                    }
                                }
                            }
                        }
                        : undefined
            };
            return { apexType: propApexType as ApexChartType, apexSeries: values, apexOptions: opts, hasData: true, correlationNote: '', chartHeight: 320 };
        }

        // ------------------------------------------------------------------
        // B. TREEMAP
        // ------------------------------------------------------------------
        if (chartType === 'treemap') {
            const rawItems = extractCategoricalPairs();
            const cleaned = sortAndLimitCategories(
                rawItems.filter(it => it.value > 0),
                graph.sort || 'desc',
                graph.topN,
                true
            );
            if (cleaned.length === 0) {
                return { apexType: 'treemap' as const, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 320 };
            }
            const opts: ApexOptions = {
                chart: { ...baseChart, type: 'treemap', height: 320 },
                theme: { mode: 'dark' },
                colors: cleaned.map((c, i) => c.color || DEFAULT_COLORS[i % DEFAULT_COLORS.length]),
                legend: { show: false },
                plotOptions: { treemap: { distributed: true, enableShades: false } },
                dataLabels: {
                    enabled: true,
                    style: { fontSize: '12px', fontWeight: 700 },
                    formatter: (text: string, op: any) => [text, formatVal(op.value)] as any
                },
                tooltip: { y: { formatter: (v: number) => formatVal(v) } }
            };
            return {
                apexType: 'treemap' as const,
                apexSeries: [{ name: graph.title, data: cleaned.map(c => ({ x: c.label, y: c.value })) }],
                apexOptions: opts,
                hasData: true,
                correlationNote: '',
                chartHeight: 320
            };
        }

        // ------------------------------------------------------------------
        // C. HEATMAP (Matrix: 7x24 weekday×hour OR custom static matrix!)
        // ------------------------------------------------------------------
        if (chartType === 'heatmap') {
            let heatSeries: Array<{ name: string; data: Array<{ x: string; y: number }> }> = [];
            if (isStaticOnly) {
                heatSeries = graph.series.map((s, idx) => {
                    if (Array.isArray(s.points) && s.points.length > 0) {
                        return {
                            name: s.label || `Rij ${idx + 1}`,
                            data: s.points.map((p: any, i: number) => ({
                                x: String(p?.x ?? graph.categories?.[i] ?? `${i}`),
                                y: Number(p?.y ?? 0)
                            }))
                        };
                    }
                    return {
                        name: s.label || `Rij ${idx + 1}`,
                        data: (s.values || []).map((v, i) => ({
                            x: graph.categories?.[i] || `${i}`,
                            y: Number(v)
                        }))
                    };
                }).filter(s => s.data.length > 0);
            } else if (seriesData && seriesData[0] && seriesData[0].length > 0) {
                heatSeries = buildWeekdayHourHeatmapSeries(seriesData[0], graph.aggFn || 'avg', primaryDecimals);
            }

            if (heatSeries.length === 0) {
                return { apexType: 'heatmap' as const, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 320 };
            }
            const opts: ApexOptions = {
                chart: { ...baseChart, type: 'heatmap', height: Math.max(260, Math.min(440, heatSeries.length * 40 + 70)) },
                theme: { mode: 'dark' },
                dataLabels: { enabled: false },
                colors: [graph.series[0]?.color || '#6366f1'],
                plotOptions: {
                    heatmap: {
                        shadeIntensity: 0.75,
                        radius: 4,
                        colorScale: {
                            inverse: false
                        }
                    }
                },
                xaxis: { labels: { style: { fontSize: '10px' } } },
                tooltip: { y: { formatter: (v: number) => formatVal(v) } },
                grid: { borderColor: 'rgba(148,163,184,0.12)' }
            };
            const h = Math.max(260, Math.min(440, heatSeries.length * 40 + 70));
            return { apexType: 'heatmap' as const, apexSeries: heatSeries, apexOptions: opts, hasData: true, correlationNote: '', chartHeight: h };
        }

        // ------------------------------------------------------------------
        // D. RADAR (Spider chart)
        // ------------------------------------------------------------------
        if (chartType === 'radar') {
            let categories: string[] = Array.isArray(graph.categories) ? [...graph.categories] : [];
            let radarSeries: Array<{ name: string; data: number[] }> = [];

            if (isSnapshotGraph) {
                const items = extractCategoricalPairs();
                categories = items.map(i => i.label);
                if (items.length > 0) {
                    radarSeries = [{ name: graph.title, data: items.map(i => i.value) }];
                }
            } else if (isStaticOnly) {
                radarSeries = graph.series.map(s => ({
                    name: s.label,
                    data: Array.isArray(s.values)
                        ? s.values.map(Number)
                        : (Array.isArray(s.points) ? s.points.map((p: any) => Number(p?.y ?? p?.value ?? 0)) : [])
                })).filter(s => s.data.length > 0);
                if (categories.length === 0 && Array.isArray(graph.series[0]?.points)) {
                    categories = graph.series[0].points.map((p: any, i: number) => String(p?.x ?? `#${i + 1}`));
                }
            } else if (seriesData) {
                const mode = graph.aggregate && graph.aggregate !== 'none' ? graph.aggregate : 'day_of_week';
                graph.series.forEach((s, idx) => {
                    const agg = aggregateTimeSeries(seriesData[idx] || [], mode, graph.aggFn || 'avg', s.decimals);
                    if (agg.points.length > 0) {
                        if (categories.length === 0) categories = agg.points.map(p => String(p.x));
                        radarSeries.push({ name: s.label, data: agg.points.map(p => p.y) });
                    }
                });
            }

            if (radarSeries.length === 0) {
                return { apexType: 'radar' as const, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 330 };
            }
            const opts: ApexOptions = {
                chart: { ...baseChart, type: 'radar', height: 330 },
                theme: { mode: 'dark' },
                colors,
                xaxis: { categories },
                stroke: { width: 2 },
                fill: { opacity: 0.25 },
                markers: { size: 4 },
                legend: { position: 'top' },
                tooltip: { y: { formatter: (v: number) => formatVal(v) } }
            };
            return { apexType: 'radar' as const, apexSeries: radarSeries, apexOptions: opts, hasData: true, correlationNote: '', chartHeight: 330 };
        }

        // ------------------------------------------------------------------
        // E. RANGEBAR (Timeline / Gantt — HA state_timeline OR static intervals!)
        // ------------------------------------------------------------------
        if (chartType === 'rangeBar') {
            let rangeSeries: any[] = [];
            if (payload?.timelineIntervals && payload.timelineIntervals.length > 0) {
                rangeSeries = payload.timelineIntervals.filter(s => s.data.length > 0);
            } else if (isStaticOnly) {
                rangeSeries = graph.series.map(s => ({
                    name: s.label,
                    data: (s.points || []).map((p: any) => {
                        const y0 = typeof p.y?.[0] === 'number' ? p.y[0] : Date.parse(String(p.y?.[0] ?? p.start ?? 0));
                        const y1 = typeof p.y?.[1] === 'number' ? p.y[1] : Date.parse(String(p.y?.[1] ?? p.end ?? 0));
                        return { x: String(p.x ?? s.label), y: [y0, y1] };
                    }).filter((d: any) => Number.isFinite(d.y[0]) && Number.isFinite(d.y[1]) && d.y[1] > d.y[0])
                })).filter(s => s.data.length > 0);
            }

            if (rangeSeries.length === 0) {
                return { apexType: 'rangeBar' as const, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 300 };
            }

            const totalRows = new Set(rangeSeries.flatMap(s => s.data.map((d: any) => d.x))).size;
            const h = Math.max(220, Math.min(460, totalRows * 46 + 90));
            const opts: ApexOptions = {
                chart: { ...baseChart, type: 'rangeBar', height: h },
                theme: { mode: 'dark' },
                colors,
                plotOptions: {
                    bar: { horizontal: true, rangeBarGroupRows: true, borderRadius: 6 }
                },
                xaxis: { type: 'datetime', labels: { datetimeUTC: false } },
                legend: { position: 'top' },
                tooltip: {
                    x: { format: 'dd MMM HH:mm' }
                },
                grid: { borderColor: 'var(--border)' }
            };
            return { apexType: 'rangeBar' as const, apexSeries: rangeSeries, apexOptions: opts, hasData: true, correlationNote: '', chartHeight: h };
        }

        // ------------------------------------------------------------------
        // F. SCATTER & BUBBLE (Supports Cross-Entity Correlation + Trendline!)
        // ------------------------------------------------------------------
        if (chartType === 'scatter' || chartType === 'bubble') {
            let scatterSeries: any[] = [];
            let correlationNote = '';
            let isDatetimeX = false;

            if (chartType === 'scatter' && graph.correlationX && payload?.correlationXPoints && seriesData && seriesData[0]) {
                const corr = buildCorrelationScatterPoints(payload.correlationXPoints, seriesData[0]);
                if (corr.points.length > 0) {
                    scatterSeries.push({ name: graph.series[0]?.label || 'Meetpunten', type: 'scatter', data: corr.points });
                    if (graph.showTrendline !== false && corr.trendline.length === 2) {
                        scatterSeries.push({ name: `Trendlijn (r=${corr.r ?? '?'})`, type: 'line', data: corr.trendline });
                    }
                    if (corr.r !== null) {
                        correlationNote = `Pearson r = ${corr.r} (R² = ${corr.r2})`;
                    }
                }
            } else if (isStaticOnly) {
                scatterSeries = graph.series.map(s => ({
                    name: s.label,
                    data: (s.points || []).map((p: any) => {
                        if (Array.isArray(p)) return p;
                        if (chartType === 'bubble') return [Number(p.x), Number(p.y), Number(p.z ?? 10)];
                        return { x: Number(p.x), y: Number(p.y) };
                    })
                })).filter(s => s.data.length > 0);
            } else if (seriesData) {
                isDatetimeX = true;
                scatterSeries = graph.series.map((s, idx) => ({
                    name: s.label,
                    data: seriesData[idx] || []
                })).filter(s => s.data.length > 0);
            }

            if (scatterSeries.length === 0) {
                return { apexType: chartType, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 320 };
            }

            const hasMixedTrend = scatterSeries.some(s => s.type === 'line');
            const effectiveType: ApexChartType = hasMixedTrend ? 'line' : chartType;
            const opts: ApexOptions = {
                chart: { ...baseChart, type: effectiveType, height: 320 },
                theme: { mode: 'dark' },
                colors: hasMixedTrend ? [colors[0], '#f59e0b'] : colors,
                stroke: hasMixedTrend ? { width: [0, 2.5], dashArray: [0, 5] } : undefined,
                markers: { size: hasMixedTrend ? [5, 0] : (chartType === 'bubble' ? 0 : 5) },
                xaxis: {
                    type: isDatetimeX ? 'datetime' : 'numeric',
                    title: (graph.xLabel || graph.correlationX?.label) ? { text: graph.xLabel || graph.correlationX?.label } : undefined,
                    labels: isDatetimeX ? { datetimeUTC: false } : { formatter: (v: string) => Number(v).toFixed(1) }
                },
                yaxis: {
                    title: graph.yLabel ? { text: graph.yLabel } : undefined,
                    labels: { formatter: (v: number) => formatVal(v) }
                },
                legend: { position: 'top' },
                annotations: buildApexAnnotations(graph, false, Date.now()),
                grid: { borderColor: 'var(--border)' }
            };
            return { apexType: effectiveType, apexSeries: scatterSeries, apexOptions: opts, hasData: true, correlationNote, chartHeight: 320 };
        }

        // ------------------------------------------------------------------
        // G. BOXPLOT & CANDLESTICK & RANGEAREA
        // ------------------------------------------------------------------
        if (chartType === 'boxPlot') {
            let boxSeries: any[] = [];
            if (isStaticOnly) {
                boxSeries = graph.series.map(s => ({
                    name: s.label,
                    type: 'boxPlot',
                    data: (s.points || []).filter((p: any) => Array.isArray(p?.y) && p.y.length === 5)
                })).filter(s => s.data.length > 0);
            } else if (seriesData) {
                boxSeries = graph.series.map((s, idx) => ({
                    name: s.label,
                    type: 'boxPlot',
                    data: buildDailyBoxPlotData(seriesData[idx] || [])
                })).filter(s => s.data.length > 0);
            }
            if (boxSeries.length === 0) {
                return { apexType: 'boxPlot' as const, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 320 };
            }
            const opts: ApexOptions = {
                chart: { ...baseChart, type: 'boxPlot', height: 320 },
                theme: { mode: 'dark' },
                plotOptions: { boxPlot: { colors: { upper: '#6366f1', lower: '#10b981' } } },
                yaxis: { labels: { formatter: (v: number) => formatVal(v) } },
                grid: { borderColor: 'var(--border)' }
            };
            return { apexType: 'boxPlot' as const, apexSeries: boxSeries, apexOptions: opts, hasData: true, correlationNote: '', chartHeight: 320 };
        }

        if (chartType === 'candlestick') {
            let candleSeries: any[] = [];
            if (isStaticOnly) {
                candleSeries = graph.series.map(s => ({
                    name: s.label,
                    data: (s.points || []).map((p: any) => ({
                        x: typeof p.x === 'number' ? p.x : (Number.isFinite(Date.parse(String(p.x))) ? Date.parse(String(p.x)) : p.x),
                        y: Array.isArray(p.y) ? p.y.map(Number) : [Number(p.open), Number(p.high), Number(p.low), Number(p.close)]
                    })).filter((p: any) => Array.isArray(p.y) && p.y.length === 4 && p.y.every(Number.isFinite))
                })).filter(s => s.data.length > 0);
            } else if (seriesData && seriesData[0]?.length > 0) {
                const bucketMs = periodMs <= 48 * 3600 * 1000 ? 3600 * 1000 : 24 * 3600 * 1000;
                candleSeries = [{ name: graph.series[0].label, data: buildOHLCFromPoints(seriesData[0], bucketMs) }];
            }
            if (candleSeries.length === 0) {
                return { apexType: 'candlestick' as const, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 320 };
            }
            const opts: ApexOptions = {
                chart: { ...baseChart, type: 'candlestick', height: 320 },
                theme: { mode: 'dark' },
                xaxis: { type: 'datetime', labels: { datetimeUTC: false } },
                yaxis: { labels: { formatter: (v: number) => formatVal(v) } },
                grid: { borderColor: 'var(--border)' }
            };
            return { apexType: 'candlestick' as const, apexSeries: candleSeries, apexOptions: opts, hasData: true, correlationNote: '', chartHeight: 320 };
        }

        if (chartType === 'rangeArea') {
            let raSeries: any[] = [];
            if (isStaticOnly) {
                raSeries = graph.series.map(s => ({
                    name: s.label,
                    type: s.series_type === 'line' ? 'line' : 'rangeArea',
                    data: s.points || []
                })).filter(s => s.data.length > 0);
            } else if (seriesData && seriesData[0]?.length > 0) {
                const { rangePoints, avgPoints } = buildDailyRangeAreaData(seriesData[0]);
                if (rangePoints.length > 0) {
                    raSeries = [
                        { name: `${graph.series[0].label} (Min–Max)`, type: 'rangeArea', data: rangePoints },
                        { name: `${graph.series[0].label} (Gem.)`, type: 'line', data: avgPoints }
                    ];
                }
            }
            if (raSeries.length === 0) {
                return { apexType: 'rangeArea' as const, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 320 };
            }
            const opts: ApexOptions = {
                chart: { ...baseChart, type: 'rangeArea', height: 320 },
                theme: { mode: 'dark' },
                colors: [colors[0], '#f59e0b'],
                fill: { opacity: [0.28, 1] },
                stroke: { curve: 'smooth', width: [1.5, 2.5] },
                xaxis: { type: isStaticOnly && typeof raSeries[0].data[0]?.x === 'string' ? 'category' : 'datetime', labels: { datetimeUTC: false } },
                yaxis: { labels: { formatter: (v: number) => formatVal(v) } },
                legend: { position: 'top' },
                grid: { borderColor: 'var(--border)' }
            };
            return { apexType: 'rangeArea' as const, apexSeries: raSeries, apexOptions: opts, hasData: true, correlationNote: '', chartHeight: 320 };
        }

        // ------------------------------------------------------------------
        // H. HORIZONTAL BAR / SNAPSHOT / STATIC CATEGORICAL BAR
        // ------------------------------------------------------------------
        const isCategoricalSnapshot = isSnapshotGraph || (
            isStaticOnly &&
            (chartType === 'bar' || chartType === 'stacked_bar' || chartType === 'horizontal_bar' || chartType === 'line' || chartType === 'area' || chartType === 'stacked_area' || chartType === 'mixed') &&
            (Array.isArray(graph.categories) && graph.categories.length > 0 || graph.series.some(s => Array.isArray(s.values)))
        );

        if (isCategoricalSnapshot || chartType === 'horizontal_bar') {
            let categories: string[] = Array.isArray(graph.categories) ? [...graph.categories] : [];
            let catSeries: any[] = [];
            let distributedColors: string[] = colors;

            if (isSnapshotGraph) {
                const items = sortAndLimitCategories(extractCategoricalPairs(), graph.sort || 'desc', graph.topN, false);
                categories = items.map(i => i.label);
                distributedColors = items.map((i, idx) => i.color || DEFAULT_COLORS[idx % DEFAULT_COLORS.length]);
                if (items.length > 0) {
                    catSeries = [{ name: graph.yLabel || primaryUnit || 'Waarde', data: items.map(i => i.value) }];
                }
            } else if (isStaticOnly) {
                if (graph.series.length === 1 && (graph.sort === 'asc' || graph.sort === 'desc' || graph.topN)) {
                    const items = sortAndLimitCategories(extractCategoricalPairs(), graph.sort || 'none', graph.topN, false);
                    categories = items.map(i => i.label);
                    distributedColors = items.map((i, idx) => i.color || DEFAULT_COLORS[idx % DEFAULT_COLORS.length]);
                    if (items.length > 0) {
                        catSeries = [{ name: graph.series[0].label, data: items.map(i => i.value) }];
                    }
                } else {
                    catSeries = graph.series.map((s, idx) => ({
                        name: s.label,
                        ...(chartType === 'mixed' ? { type: s.series_type || (idx === 0 ? 'column' : 'line') } : {}),
                        data: Array.isArray(s.values)
                            ? s.values.map(Number)
                            : (Array.isArray(s.points) ? s.points.map((p: any) => Number(p?.y ?? p?.value ?? 0)) : [])
                    })).filter(s => s.data.length > 0);
                    if (categories.length === 0 && Array.isArray(graph.series[0]?.points)) {
                        categories = graph.series[0].points.map((p: any, i: number) => String(p?.x ?? `#${i + 1}`));
                    }
                }
            } else if (seriesData) {
                // Aggregated horizontal bar from HA history
                const aggMode = graph.aggregate && graph.aggregate !== 'none' ? graph.aggregate : 'daily';
                const agg = aggregateTimeSeries(seriesData[0] || [], aggMode, graph.aggFn || 'avg', primaryDecimals);
                categories = agg.points.map(p =>
                    typeof p.x === 'number'
                        ? new Date(p.x).toLocaleDateString('nl-BE', { day: '2-digit', month: 'short' })
                        : String(p.x)
                );
                catSeries = [{ name: graph.series[0]?.label || 'Waarde', data: agg.points.map(p => p.y) }];
            }

            if (catSeries.length === 0) {
                return { apexType: 'bar' as const, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 300 };
            }

            const apexType: 'bar' | 'line' | 'area' =
                chartType === 'area' || chartType === 'stacked_area' ? 'area'
                    : chartType === 'line' || chartType === 'mixed' ? 'line'
                        : 'bar';
            const isHoriz = chartType === 'horizontal_bar';
            const isStacked = chartType === 'stacked_bar' || chartType === 'stacked_area' || Boolean(graph.stacked);
            const h = isHoriz ? Math.max(260, Math.min(520, categories.length * 36 + 80)) : 310;

            const opts: ApexOptions = {
                chart: { ...baseChart, type: apexType, height: h, stacked: isStacked },
                theme: { mode: 'dark' },
                colors: (isHoriz && catSeries.length === 1) ? distributedColors : colors,
                plotOptions: apexType === 'bar'
                    ? {
                        bar: {
                            horizontal: isHoriz,
                            distributed: isHoriz && catSeries.length === 1,
                            borderRadius: 6,
                            columnWidth: '62%'
                        }
                    }
                    : undefined,
                stroke: apexType === 'bar' ? { width: 0 } : { curve: 'smooth', width: 2.4 },
                fill: apexType === 'area' ? { type: 'gradient', gradient: { opacityFrom: 0.45, opacityTo: 0.05 } } : undefined,
                dataLabels: {
                    enabled: Boolean(graph.showDataLabels || (isHoriz && categories.length <= 12)),
                    formatter: (v: number) => formatVal(v),
                    style: { fontSize: '11px', colors: ['#f8fafc'] }
                },
                xaxis: {
                    categories,
                    title: graph.xLabel ? { text: graph.xLabel } : undefined
                },
                yaxis: {
                    title: graph.yLabel ? { text: graph.yLabel } : undefined,
                    labels: { formatter: (v: number) => isHoriz ? String(v) : formatVal(v) }
                },
                annotations: buildApexAnnotations(graph, false, Date.now()),
                legend: { position: 'top', show: !(isHoriz && catSeries.length === 1) },
                tooltip: { y: { formatter: (v: number) => formatVal(v) } },
                grid: { borderColor: 'var(--border)' }
            };
            return { apexType, apexSeries: catSeries, apexOptions: opts, hasData: true, correlationNote: '', chartHeight: h };
        }

        // ------------------------------------------------------------------
        // I. STANDARD / AGGREGATED TIME-SERIES: line, area, stacked_area, stepline, bar, stacked_bar, mixed
        // ------------------------------------------------------------------
        if (!seriesData) {
            return { apexType: 'line' as const, apexSeries: [], apexOptions: {}, hasData: false, correlationNote: '', chartHeight: 300 };
        }

        const isStacked = chartType === 'stacked_area' || chartType === 'stacked_bar' || Boolean(graph.stacked);
        const apexType: 'line' | 'area' | 'bar' =
            chartType === 'area' || chartType === 'stacked_area' ? 'area'
                : chartType === 'bar' || chartType === 'stacked_bar' ? 'bar'
                    : 'line';

        let isCategoricalAgg = false;
        let aggCategories: string[] | undefined;

        const builtSeries: any[] = graph.series.map((s, idx) => {
            let pts: GraphPoint[] = seriesData[idx] || [];
            if (s.moving_average && s.moving_average >= 2) {
                pts = applyMovingAverage(pts, s.moving_average);
            }
            if (s.cumulative) {
                pts = applyCumulativeSum(pts);
            }

            let finalData: any[] = pts;
            if (graph.aggregate && graph.aggregate !== 'none') {
                const agg = aggregateTimeSeries(pts, graph.aggregate, graph.aggFn || 'avg', s.decimals);
                finalData = agg.points;
                if (agg.isCategorical) {
                    isCategoricalAgg = true;
                    if (!aggCategories && agg.categories) aggCategories = agg.categories;
                }
            }

            const entry: any = { name: s.label, data: finalData };
            if (chartType === 'mixed') {
                entry.type = s.series_type === 'bar' ? 'column' : (s.series_type || (idx === 0 ? 'column' : 'line'));
            }
            return entry;
        });

        // Optional linear regression trendline overlay on primary time-series
        let trendAdded = false;
        if (graph.showTrendline && !isCategoricalAgg && seriesData[0] && seriesData[0].length >= 2) {
            const reg = computeLinearRegression(seriesData[0]);
            if (reg) {
                builtSeries.push({
                    name: `Trendlijn`,
                    ...(chartType === 'mixed' ? { type: 'line' } : {}),
                    data: reg.linePoints
                });
                trendAdded = true;
            }
        }

        let hasData = false;
        let minDataX = Infinity;
        let maxDataX = -Infinity;
        for (const s of builtSeries) {
            for (const pt of s.data) {
                hasData = true;
                if (typeof pt.x === 'number') {
                    if (pt.x < minDataX) minDataX = pt.x;
                    if (pt.x > maxDataX) maxDataX = pt.x;
                }
            }
        }

        const hasRightAxis = graph.series.some(s => s.yAxis === 'right');
        const now = Date.now();
        const hasFuturePoints = Number.isFinite(maxDataX) && maxDataX > now + 60_000;
        const useDataRange = isAttributeGraph || hasFuturePoints || isStaticOnly || Boolean(graph.aggregate && graph.aggregate !== 'none');

        const minTime = useDataRange && Number.isFinite(minDataX) ? minDataX : now - periodMs;
        const maxTime = useDataRange && Number.isFinite(maxDataX) ? maxDataX : now;

        const showNowMarker = !isCategoricalAgg &&
            (graph.showNowLine !== false) &&
            useDataRange &&
            Number.isFinite(minDataX) &&
            Number.isFinite(maxDataX) &&
            now >= minDataX &&
            now <= maxDataX;

        let yaxisConfig: ApexOptions['yaxis'];
        if (hasRightAxis) {
            const leftSeries = graph.series.filter(s => s.yAxis !== 'right');
            const rightSeries = graph.series.filter(s => s.yAxis === 'right');
            const firstLeft = leftSeries[0];
            const firstRight = rightSeries[0];
            const leftUnit = leftSeries.find(s => s.unit)?.unit;
            const leftDec = leftSeries.find(s => typeof s.decimals === 'number')?.decimals;
            const rightUnit = rightSeries.find(s => s.unit)?.unit;
            const rightDec = rightSeries.find(s => typeof s.decimals === 'number')?.decimals;

            let shownLeft = false;
            let shownRight = false;
            yaxisConfig = builtSeries.map((_, idx) => {
                const s = graph.series[idx];
                const isRight = s?.yAxis === 'right';
                if (isRight) {
                    const showAxis = !shownRight;
                    shownRight = true;
                    return {
                        seriesName: firstRight?.label || s.label,
                        opposite: true,
                        show: showAxis,
                        title: showAxis ? { text: rightUnit || 'Rechts' } : undefined,
                        labels: { formatter: (v: number) => formatVal(v, rightUnit, rightDec) }
                    };
                }
                const showAxis = !shownLeft;
                shownLeft = true;
                return {
                    seriesName: firstLeft?.label || s?.label || builtSeries[0]?.name,
                    opposite: false,
                    show: showAxis,
                    title: showAxis ? { text: leftUnit || 'Links' } : undefined,
                    labels: { formatter: (v: number) => formatVal(v, leftUnit, leftDec) }
                };
            });
        } else {
            yaxisConfig = {
                title: graph.yLabel ? { text: graph.yLabel } : undefined,
                labels: { formatter: (val: number) => formatVal(val) }
            };
        }

        const hasBothIndoorAndWeather = hasWeatherSeries && graph.series.some(s => s.source !== 'weather');
        const seriesColors = trendAdded ? [...colors, '#f59e0b'] : colors;
        const dashArr = trendAdded
            ? [...graph.series.map(s => (hasBothIndoorAndWeather && s.source === 'weather' ? 6 : 0)), 6]
            : (hasBothIndoorAndWeather ? graph.series.map(s => (s.source === 'weather' ? 6 : 0)) : 0);

        const isScrubbable = !isCategoricalAgg && hasData && Number.isFinite(minTime) && Number.isFinite(maxTime) && maxTime > minTime;

        const scrubMeta: ScrubMeta | undefined = isScrubbable
            ? {
                minTime,
                maxTime,
                isStepline: chartType === 'stepline',
                series: builtSeries
                    .map((bs: any, idx: number) => {
                        const sCfg = graph.series[idx];
                        const pts: GraphPoint[] = Array.isArray(bs.data)
                            ? bs.data
                                .filter((p: any) => p && typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y))
                                .sort((a: GraphPoint, b: GraphPoint) => a.x - b.x)
                            : [];
                        return {
                            name: String(bs.name || sCfg?.label || `Reeks ${idx + 1}`),
                            color: seriesColors[idx] || DEFAULT_COLORS[idx % DEFAULT_COLORS.length],
                            unit: sCfg?.unit ?? primaryUnit,
                            decimals: sCfg?.decimals ?? primaryDecimals,
                            points: pts
                        };
                    })
                    .filter((sm: ScrubSeriesMeta) => sm.points.length > 0)
            }
            : undefined;

        const opts: ApexOptions = {
            chart: { ...baseChart, type: apexType, height: 300, stacked: isStacked },
            theme: { mode: 'dark' },
            stroke: {
                curve: chartType === 'stepline' ? 'stepline' : (isHighRes ? 'straight' : 'smooth'),
                width: apexType === 'bar' ? 0 : (isHighRes ? 1.8 : 2.3),
                dashArray: dashArr
            },
            ...(apexType === 'area'
                ? { fill: { type: 'gradient', gradient: { shadeIntensity: 1, opacityFrom: 0.45, opacityTo: 0.06, stops: [0, 95, 100] } } }
                : {}),
            plotOptions: {
                line: { isSlopeChart: false },
                ...(apexType === 'bar' || chartType === 'mixed'
                    ? { bar: { borderRadius: 4, columnWidth: '62%' } }
                    : {})
            },
            dataLabels: { enabled: Boolean(graph.showDataLabels) },
            xaxis: isCategoricalAgg
                ? { type: 'category', categories: aggCategories, ...(graph.xLabel ? { title: { text: graph.xLabel } } : {}) }
                : {
                    type: 'datetime',
                    ...(graph.xLabel ? { title: { text: graph.xLabel } } : {}),
                    labels: { datetimeUTC: false, ...(isHighRes ? { format: 'HH:mm:ss' } : {}) },
                    min: minTime,
                    max: maxTime,
                    tooltip: { enabled: false },
                    ...(isScrubbable ? { crosshairs: { show: false } } : {})
                },
            yaxis: yaxisConfig,
            ...(buildApexAnnotations(graph, showNowMarker, now) ? { annotations: buildApexAnnotations(graph, showNowMarker, now) } : {}),
            tooltip: isScrubbable
                ? { enabled: false }
                : {
                    shared: true,
                    intersect: false,
                    ...(isCategoricalAgg ? {} : { x: { format: isHighRes ? 'HH:mm:ss' : 'dd MMM HH:mm' } }),
                    y: {
                        formatter: (val: number, optsCtx?: { seriesIndex?: number }) => {
                            if (!Number.isFinite(val)) return '-';
                            const sCfg = typeof optsCtx?.seriesIndex === 'number' ? graph.series[optsCtx.seriesIndex] : undefined;
                            return formatVal(val, sCfg?.unit ?? primaryUnit, sCfg?.decimals ?? primaryDecimals);
                        }
                    }
                },
            legend: { position: 'top' },
            colors: seriesColors,
            grid: { borderColor: 'var(--border)' }
        };

        return { apexType, apexSeries: builtSeries, apexOptions: opts, hasData, correlationNote: '', chartHeight: 300, scrubMeta };
    }, [graph, chartType, isWidget, isGauge, isStaticOnly, isSnapshotGraph, isAttributeGraph, hasWeatherSeries, isHighRes, periodMs, seriesData, payload, entityStates, formatVal, primaryUnit, primaryDecimals]);

    const safeApexOptions = useMemo<ApexOptions>(() => {
        const cleaned = stripUndefinedDeep(computedChart.apexOptions || {}) as Record<string, any>;
        cleaned.plotOptions = {
            ...(cleaned.plotOptions && typeof cleaned.plotOptions === 'object' ? cleaned.plotOptions : {}),
            line: {
                isSlopeChart: false,
                ...(cleaned.plotOptions?.line && typeof cleaned.plotOptions.line === 'object' ? cleaned.plotOptions.line : {})
            }
        };
        return cleaned as ApexOptions;
    }, [computedChart.apexOptions]);

    // ========================================================================
    // SOTA Apple Stocks / TradingView Fixed Readout Bar + Touch/Mouse Scrubber
    // ========================================================================
    const scrubMeta: ScrubMeta | undefined = (computedChart as any).scrubMeta;
    const chartWrapRef = useRef<HTMLDivElement | null>(null);
    const [scrubTs, setScrubTs] = useState<number | null>(null);
    const [scrubPinned, setScrubPinned] = useState(false);
    const [plotBox, setPlotBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

    const scrubMetaRef = useRef<ScrubMeta | undefined>(scrubMeta);
    scrubMetaRef.current = scrubMeta;
    const scrubPinnedRef = useRef<boolean>(scrubPinned);
    scrubPinnedRef.current = scrubPinned;

    const measurePlotBox = useCallback(() => {
        const wrap = chartWrapRef.current;
        if (!wrap) return null;
        const wrapRect = wrap.getBoundingClientRect();
        const plotEl = (wrap.querySelector('.apexcharts-grid') || wrap.querySelector('.apexcharts-inner')) as Element | null;
        if (plotEl) {
            const pr = plotEl.getBoundingClientRect();
            if (pr.width > 20 && pr.height > 20) {
                const box = {
                    left: pr.left - wrapRect.left,
                    top: pr.top - wrapRect.top,
                    width: pr.width,
                    height: pr.height
                };
                setPlotBox(box);
                return { box, screenLeft: pr.left, screenWidth: pr.width };
            }
        }
        // Fallback padding estimate when SVG grid hasn't laid out yet (e.g. headless DOM tests)
        const fallbackLeft = 44;
        const fallbackRight = 16;
        const w = Math.max(40, wrapRect.width - fallbackLeft - fallbackRight);
        const h = Math.max(120, wrapRect.height - 56);
        const box = { left: fallbackLeft, top: 28, width: w, height: h };
        setPlotBox(box);
        return { box, screenLeft: wrapRect.left + fallbackLeft, screenWidth: w };
    }, []);

    // Direction-aware Continuous Touch Scrubber + Desktop Mouse Hover
    // Supports: native vertical scroll, instant horizontal bidirectional sweep (left <-> right),
    // pause-and-resume without lifting finger, 140ms hold-to-scrub, and live-safe pin-on-tap!
    useEffect(() => {
        const wrap = chartWrapRef.current;
        if (!wrap || !scrubMeta) return;

        let touchActive = false;
        let touchId: number | null = null;
        let startX = 0;
        let startY = 0;
        let lastX = 0;
        let gestureMode: 'undecided' | 'scrub' | 'scroll' = 'undecided';
        let holdTimer: number | null = null;
        let cachedLeft = 0;
        let cachedWidth = 1;
        let lastVibeTs = 0;
        let lastSnappedIdx = -1;
        let lastTouchEndTs = 0;

        const clearHoldTimer = () => {
            if (holdTimer !== null) {
                window.clearTimeout(holdTimer);
                holdTimer = null;
            }
        };

        const mapClientXToTs = (clientX: number): number | null => {
            const meta = scrubMetaRef.current;
            if (!meta || cachedWidth <= 0) return null;
            const ratio = Math.max(0, Math.min(1, (clientX - cachedLeft) / cachedWidth));
            return meta.minTime + ratio * (meta.maxTime - meta.minTime);
        };

        const emitHapticIfPointChanged = (ts: number) => {
            const meta = scrubMetaRef.current;
            const primaryPts = meta?.series[0]?.points;
            if (!meta || !primaryPts || primaryPts.length === 0) return;
            const hit = findPointAtTimestamp(primaryPts, ts, meta.isStepline);
            if (!hit || hit.index === lastSnappedIdx) return;
            lastSnappedIdx = hit.index;
            const nowPerf = performance.now();
            if (nowPerf - lastVibeTs >= 45) {
                lastVibeTs = nowPerf;
                try { navigator.vibrate?.(6); } catch { }
            }
        };

        const engageScrubAt = (clientX: number) => {
            clearHoldTimer();
            gestureMode = 'scrub';
            wrap.classList.add('butler-scrub-active');
            const ts = mapClientXToTs(clientX);
            if (ts !== null) {
                setScrubTs(ts);
                setScrubPinned(false);
                emitHapticIfPointChanged(ts);
            }
        };

        const onTouchStart = (ev: TouchEvent) => {
            if (ev.touches.length !== 1) return;
            const target = ev.target as HTMLElement | null;
            if (target && target.closest('button, .apexcharts-toolbar, .apexcharts-legend')) return;
            const measured = measurePlotBox();
            if (!measured) return;
            cachedLeft = measured.screenLeft;
            cachedWidth = measured.screenWidth;

            const t = ev.touches[0];
            touchActive = true;
            touchId = t.identifier;
            startX = t.clientX;
            startY = t.clientY;
            lastX = t.clientX;
            lastSnappedIdx = -1;
            clearHoldTimer();

            // Hold still for 140ms -> smoothly lock into scrub mode so user can pause, read, and sweep left/right!
            gestureMode = 'undecided';
            holdTimer = window.setTimeout(() => {
                if (touchActive && gestureMode === 'undecided') {
                    engageScrubAt(lastX);
                    try { navigator.vibrate?.(10); } catch { }
                }
            }, 140);
        };

        const onWindowTouchMove = (ev: TouchEvent) => {
            if (!touchActive) return;
            let matched: Touch | null = null;
            for (let i = 0; i < ev.touches.length; i++) {
                if (ev.touches[i].identifier === touchId) {
                    matched = ev.touches[i];
                    break;
                }
            }
            if (!matched) matched = ev.touches[0] || null;
            if (!matched) return;

            lastX = matched.clientX;

            if (gestureMode === 'undecided') {
                const dx = Math.abs(matched.clientX - startX);
                const dy = Math.abs(matched.clientY - startY);

                if (dy >= 10 && dy > dx * 1.4) {
                    // Clearly vertical scroll -> release immediately for 100% native page scrolling!
                    clearHoldTimer();
                    gestureMode = 'scroll';
                    touchActive = false;
                    touchId = null;
                    return;
                }
                if (dx >= 4 && dx >= dy * 0.85) {
                    // Horizontal (or slightly diagonal) swipe -> lock continuous scrub mode!
                    if (ev.cancelable) ev.preventDefault();
                    engageScrubAt(matched.clientX);
                    return;
                }
                return;
            }

            if (gestureMode === 'scrub') {
                // Continuous bidirectional scrubbing (left <-> right, pause & resume) — NEVER cancels until finger lifts!
                if (ev.cancelable) ev.preventDefault();
                const ts = mapClientXToTs(matched.clientX);
                if (ts !== null) {
                    setScrubTs(ts);
                    setScrubPinned(false);
                    emitHapticIfPointChanged(ts);
                }
            }
        };

        const onWindowTouchEnd = (ev: TouchEvent) => {
            if (!touchActive) return;
            clearHoldTimer();
            lastTouchEndTs = performance.now();
            const changed = ev.changedTouches?.[0];
            const finalX = changed ? changed.clientX : lastX;
            const mode = gestureMode;
            touchActive = false;
            touchId = null;
            gestureMode = 'undecided';
            wrap.classList.remove('butler-scrub-active');

            if (mode === 'undecided') {
                // Clean tap inside chart -> pin exact point under tap!
                const ts = mapClientXToTs(finalX);
                if (ts !== null) {
                    setScrubTs(ts);
                    setScrubPinned(true);
                    try { navigator.vibrate?.(10); } catch { }
                }
            } else if (mode === 'scrub') {
                // Keep final scrubbed position pinned so user can lift finger and read comfortably!
                setScrubPinned(true);
            }
        };

        const onWindowTouchCancel = () => {
            if (!touchActive) return;
            clearHoldTimer();
            lastTouchEndTs = performance.now();
            const wasScrub = gestureMode === 'scrub';
            touchActive = false;
            touchId = null;
            gestureMode = 'undecided';
            wrap.classList.remove('butler-scrub-active');
            if (wasScrub) {
                setScrubPinned(true);
            }
        };

        // Desktop Mouse hover & click-to-pin (ignore synthetic mouse events fired right after touch)
        const onMouseMove = (ev: MouseEvent) => {
            if (touchActive || performance.now() - lastTouchEndTs < 700) return;
            if (scrubPinnedRef.current) return;
            const target = ev.target as HTMLElement | null;
            if (target && target.closest('button, .apexcharts-toolbar, .apexcharts-legend')) return;
            const measured = measurePlotBox();
            if (!measured) return;
            cachedLeft = measured.screenLeft;
            cachedWidth = measured.screenWidth;
            const ts = mapClientXToTs(ev.clientX);
            if (ts !== null) setScrubTs(ts);
        };

        const onMouseLeave = () => {
            if (touchActive || performance.now() - lastTouchEndTs < 700) return;
            if (!scrubPinnedRef.current) {
                setScrubTs(null);
            }
        };

        const onClick = (ev: MouseEvent) => {
            if (performance.now() - lastTouchEndTs < 700) return;
            const target = ev.target as HTMLElement | null;
            if (target && target.closest('button, .apexcharts-toolbar, .apexcharts-legend')) return;
            const measured = measurePlotBox();
            if (!measured) return;
            cachedLeft = measured.screenLeft;
            cachedWidth = measured.screenWidth;
            const ts = mapClientXToTs(ev.clientX);
            if (ts !== null) {
                setScrubTs(ts);
                setScrubPinned(prev => !prev);
            }
        };

        wrap.addEventListener('touchstart', onTouchStart, { passive: true });
        window.addEventListener('touchmove', onWindowTouchMove, { passive: false, capture: true });
        window.addEventListener('touchend', onWindowTouchEnd, { capture: true });
        window.addEventListener('touchcancel', onWindowTouchCancel, { capture: true });
        wrap.addEventListener('mousemove', onMouseMove);
        wrap.addEventListener('mouseleave', onMouseLeave);
        wrap.addEventListener('click', onClick);

        return () => {
            clearHoldTimer();
            wrap.removeEventListener('touchstart', onTouchStart);
            window.removeEventListener('touchmove', onWindowTouchMove, { capture: true });
            window.removeEventListener('touchend', onWindowTouchEnd, { capture: true });
            window.removeEventListener('touchcancel', onWindowTouchCancel, { capture: true });
            wrap.removeEventListener('mousemove', onMouseMove);
            wrap.removeEventListener('mouseleave', onMouseLeave);
            wrap.removeEventListener('click', onClick);
        };
    }, [Boolean(scrubMeta), measurePlotBox]);

    // Auto-dismiss pinned readout when user taps outside this graph card
    useEffect(() => {
        if (!scrubPinned) return;
        const onOutsidePress = (ev: Event) => {
            const cardEl = document.getElementById(`graph-card-${graph.id}`);
            const target = ev.target as Node | null;
            if (cardEl && target && !cardEl.contains(target)) {
                setScrubTs(null);
                setScrubPinned(false);
            }
        };
        window.addEventListener('pointerdown', onOutsidePress, true);
        return () => window.removeEventListener('pointerdown', onOutsidePress, true);
    }, [scrubPinned, graph.id]);

    // Compute live readout items (either for scrubbed/pinned timestamp OR latest values when idle!)
    const readoutSummary = useMemo(() => {
        if (!scrubMeta || scrubMeta.series.length === 0) return null;
        const spanMs = Math.max(1, scrubMeta.maxTime - scrubMeta.minTime);

        if (scrubTs === null) {
            const latestItems = scrubMeta.series.map(s => {
                const lastPt = s.points[s.points.length - 1];
                return {
                    name: s.name,
                    color: s.color,
                    valueText: lastPt ? formatVal(lastPt.y, s.unit, s.decimals) : '-',
                    subTime: undefined as string | undefined
                };
            });
            return {
                active: false,
                headerLabel: 'Laatst',
                items: latestItems,
                crosshairRatio: null as number | null
            };
        }

        const clampedTs = Math.max(scrubMeta.minTime, Math.min(scrubMeta.maxTime, scrubTs));
        const items = scrubMeta.series.map(s => {
            const hit = findPointAtTimestamp(s.points, clampedTs, scrubMeta.isStepline);
            if (!hit) {
                return { name: s.name, color: s.color, valueText: '-', subTime: undefined as string | undefined };
            }
            const diffMs = Math.abs(hit.point.x - clampedTs);
            // Show subtle point timestamp if a secondary series (e.g. hourly weather) differs > 3 min from cursor
            const subTime = diffMs > 3 * 60 * 1000
                ? new Date(hit.point.x).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' })
                : undefined;
            return {
                name: s.name,
                color: s.color,
                valueText: formatVal(hit.point.y, s.unit, s.decimals),
                subTime
            };
        });

        // Snap displayed timestamp to primary series point when close, else exact cursor time
        const primaryHit = findPointAtTimestamp(scrubMeta.series[0].points, clampedTs, scrubMeta.isStepline);
        const displayTs = primaryHit && Math.abs(primaryHit.point.x - clampedTs) <= spanMs * 0.04
            ? primaryHit.point.x
            : clampedTs;
        const ratio = Math.max(0, Math.min(1, (displayTs - scrubMeta.minTime) / spanMs));

        return {
            active: true,
            headerLabel: formatScrubTimestamp(displayTs, isHighRes, spanMs),
            items,
            crosshairRatio: ratio
        };
    }, [scrubMeta, scrubTs, isHighRes, formatVal]);

    const typeMeta = getChartTypeDisplayLabel(chartType);
    const subtitleBadges = [
        `${typeMeta.icon} ${typeMeta.label}`,
        !isWidget && !isGauge && !isStaticOnly && !isSnapshotGraph ? (isAttributeGraph ? 'Live' : graph.period) : null,
        (isWidget && (graph.series || []).some(s => s.entity_id)) || isGauge || isHighRes || isSnapshotGraph ? '⚡ Live' : null,
        hasWeatherSeries ? 'Lokaal Weer' : null,
        graph.aggregate && graph.aggregate !== 'none' ? `Aggregatie: ${graph.aggregate}` : null,
        computedChart.correlationNote || null,
        hasFormula ? 'Formule' : null
    ].filter(Boolean).join(' • ');

    return (
        <div
            id={`graph-card-${graph.id}`}
            data-graph-id={graph.id}
            className={isDragging ? 'butler-graph-card-dragging' : isPressing ? 'butler-graph-card-pressing' : undefined}
            style={{
                background: 'var(--bg-card)',
                borderRadius: '16px',
                border: isDragging
                    ? '2px solid rgba(129, 140, 248, 0.98)'
                    : '1px solid var(--border)',
                padding: '16px',
                position: 'relative',
                overflow: 'hidden',
                zIndex: isDragging ? 50 : 1,
                boxShadow: isDragging
                    ? '0 22px 48px rgba(0, 0, 0, 0.62), 0 0 28px rgba(99, 102, 241, 0.38)'
                    : undefined,
                transition: isDragging
                    ? 'box-shadow 140ms ease, border-color 140ms ease'
                    : 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 160ms ease, border-color 160ms ease, opacity 160ms ease',
                opacity: isAnyDragging && !isDragging ? 0.84 : 1,
                userSelect: isDragging ? 'none' : undefined,
                WebkitUserSelect: isDragging ? 'none' : undefined,
                willChange: isDragging ? 'transform' : undefined,
                cursor: isDragging ? 'grabbing' : undefined
            }}
        >
            {isDragging && (
                <div style={{
                    position: 'absolute',
                    top: '8px',
                    left: '50%',
                    transform: 'translateX(-50%)',
                    zIndex: 60,
                    padding: '3px 10px',
                    borderRadius: '999px',
                    background: 'rgba(99, 102, 241, 0.95)',
                    color: '#ffffff',
                    fontSize: '0.7rem',
                    fontWeight: 700,
                    letterSpacing: '0.02em',
                    boxShadow: '0 4px 12px rgba(0,0,0,0.35)',
                    pointerEvents: 'none',
                    whiteSpace: 'nowrap'
                }}>
                    ↕️ Sleep naar nieuwe plek
                </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                    {canReorder && (
                        <div
                            data-drag-grip="true"
                            title="Sleep aan deze handgreep om te verplaatsen"
                            aria-label="Sleep om grafiek te verplaatsen"
                            onContextMenu={(e) => e.preventDefault()}
                            onTouchStart={onCardTouchStart ? (e) => {
                                e.stopPropagation();
                                onCardTouchStart(e, graph.id, true);
                            } : undefined}
                            onPointerDown={onCardPointerDown ? (e) => {
                                if (e.pointerType === 'touch') return;
                                e.stopPropagation();
                                onCardPointerDown(e, graph.id, true);
                            } : undefined}
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                width: '36px',
                                height: '38px',
                                borderRadius: '10px',
                                background: isDragging ? 'rgba(99, 102, 241, 0.42)' : 'rgba(148, 163, 184, 0.16)',
                                border: isDragging ? '1px solid rgba(165, 180, 252, 0.8)' : '1px solid rgba(148, 163, 184, 0.25)',
                                color: isDragging ? '#e0e7ff' : '#cbd5e1',
                                fontSize: '1.15rem',
                                lineHeight: 1,
                                letterSpacing: '-2px',
                                cursor: isDragging ? 'grabbing' : 'grab',
                                touchAction: 'none',
                                userSelect: 'none',
                                WebkitUserSelect: 'none',
                                WebkitTouchCallout: 'none',
                                flexShrink: 0
                            }}
                        >
                            ⋮⋮
                        </div>
                    )}
                    <div style={{ minWidth: 0 }}>
                        <h3 style={{ margin: 0, fontSize: '1.08rem', overflowWrap: 'break-word' }}>{graph.title}</h3>
                        <span style={{ color: isDragging ? '#c7d2fe' : 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: isDragging ? 600 : 400 }}>
                            {isDragging
                                ? '↕️ Sleep omhoog of omlaag om te verplaatsen'
                                : `${graph.subtitle ? `${graph.subtitle} • ` : ''}${subtitleBadges}`}
                        </span>
                    </div>
                </div>
                <button
                    onClick={() => onDelete(graph.id)}
                    style={{
                        background: 'rgba(239, 68, 68, 0.2)',
                        border: 'none',
                        borderRadius: '8px',
                        padding: '8px 12px',
                        color: '#ef4444',
                        cursor: 'pointer',
                        flexShrink: 0
                    }}
                >
                    Delete
                </button>
            </div>

            <div style={{ pointerEvents: isAnyDragging ? 'none' : undefined }}>

            {warning && !loading && !error && (
                <div style={{
                    marginBottom: '10px',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    background: 'rgba(245, 158, 11, 0.12)',
                    border: '1px solid rgba(245, 158, 11, 0.35)',
                    color: '#fbbf24',
                    fontSize: '0.78rem',
                    lineHeight: 1.4,
                    overflowWrap: 'anywhere',
                    wordBreak: 'break-word'
                }}>
                    ⚠️ {warning}
                </div>
            )}

            {isWidget ? (
                <ChartErrorBoundary>
                    <SandboxedLiveWidgetView graph={graph} entityStates={entityStates} />
                </ChartErrorBoundary>
            ) : isGauge ? (
                <ChartErrorBoundary>
                    <RadialGaugeView
                        graph={graph}
                        points={(seriesData && seriesData[0]) || []}
                        liveEntity={graph.series[0]?.entity_id ? entityStates?.[graph.series[0].entity_id] : undefined}
                    />
                </ChartErrorBoundary>
            ) : loading ? (
                <div style={{ height: 300, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <span>Laden...</span>
                </div>
            ) : error ? (
                <div style={{
                    minHeight: 240, padding: '16px', display: 'flex', flexDirection: 'column',
                    alignItems: 'center', justifyContent: 'center', textAlign: 'center',
                    color: 'var(--text-secondary)', maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word'
                }}>
                    <span style={{ fontSize: '2rem', marginBottom: '8px' }}>📉</span>
                    <span style={{ maxWidth: '100%', lineHeight: 1.45, fontSize: '0.9rem' }}>{error}</span>
                    <span style={{ fontSize: '0.8rem', marginTop: '8px', opacity: 0.8 }}>
                        Vraag Butler om de databron of periode aan te passen
                    </span>
                </div>
            ) : !computedChart.hasData ? (
                <div style={{ height: 300, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)', textAlign: 'center', padding: '16px' }}>
                    <span style={{ fontSize: '2rem', marginBottom: '8px' }}>📊</span>
                    <span>Geen datapunten gevonden voor deze grafiek</span>
                </div>
            ) : (
                <ChartErrorBoundary resetKey={`${graph.id}-${computedChart.apexType}-${payload ? 'loaded' : 'static'}`}>
                    {readoutSummary && (
                        <div
                            data-scrub-readout={readoutSummary.active ? 'active' : 'idle'}
                            style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '4px',
                                padding: '7px 10px',
                                marginBottom: '6px',
                                borderRadius: '10px',
                                minHeight: '38px',
                                background: readoutSummary.active
                                    ? 'rgba(99, 102, 241, 0.14)'
                                    : 'rgba(15, 23, 42, 0.45)',
                                border: readoutSummary.active
                                    ? '1px solid rgba(129, 140, 248, 0.52)'
                                    : '1px solid rgba(148, 163, 184, 0.14)',
                                transition: 'background 150ms ease, border-color 150ms ease'
                            }}
                        >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.73rem', fontWeight: 700, color: readoutSummary.active ? '#e0e7ff' : '#94a3b8' }}>
                                    <span>{readoutSummary.active ? `🕒 ${readoutSummary.headerLabel}` : 'Laatst gemeten'}</span>
                                    {readoutSummary.active && (
                                        <span style={{
                                            fontSize: '0.64rem',
                                            fontWeight: 700,
                                            padding: '1px 6px',
                                            borderRadius: '999px',
                                            background: scrubPinned ? 'rgba(99, 102, 241, 0.32)' : 'rgba(16, 185, 129, 0.25)',
                                            color: scrubPinned ? '#c7d2fe' : '#6ee7b7'
                                        }}>
                                            {scrubPinned ? '📌 Gepind' : '↔️ Veeg'}
                                        </span>
                                    )}
                                </div>
                                {readoutSummary.active ? (
                                    <button
                                        type="button"
                                        aria-label="Sluit afleesbalk"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setScrubTs(null);
                                            setScrubPinned(false);
                                        }}
                                        style={{
                                            background: 'rgba(255,255,255,0.08)',
                                            border: 'none',
                                            borderRadius: '6px',
                                            color: '#cbd5e1',
                                            fontSize: '0.72rem',
                                            padding: '2px 7px',
                                            cursor: 'pointer',
                                            lineHeight: 1.3
                                        }}
                                    >
                                        ✕
                                    </button>
                                ) : (
                                    <span style={{ fontSize: '0.67rem', color: 'var(--text-secondary)', opacity: 0.75 }}>
                                        👆 Tik of veeg
                                    </span>
                                )}
                            </div>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 12px', alignItems: 'center' }}>
                                {readoutSummary.items.map((it, idx) => (
                                    <div key={idx} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '0.8rem' }}>
                                        <span style={{ width: 8, height: 8, borderRadius: '50%', background: it.color, flexShrink: 0 }} />
                                        {readoutSummary.items.length > 1 && (
                                            <span style={{ color: '#cbd5e1', fontSize: '0.74rem' }}>{it.name}:</span>
                                        )}
                                        <strong style={{ color: '#f8fafc', fontVariantNumeric: 'tabular-nums', fontWeight: 700 }}>
                                            {it.valueText}
                                        </strong>
                                        {it.subTime && (
                                            <span style={{ fontSize: '0.68rem', color: '#94a3b8' }}>({it.subTime})</span>
                                        )}
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                    <div
                        ref={chartWrapRef}
                        className={scrubMeta ? 'butler-scrub-chart-wrap' : undefined}
                        onContextMenu={scrubMeta ? (e) => e.preventDefault() : undefined}
                        style={{
                            position: 'relative',
                            userSelect: scrubMeta ? 'none' : undefined,
                            WebkitUserSelect: scrubMeta ? 'none' : undefined,
                            WebkitTouchCallout: scrubMeta ? 'none' : undefined,
                            overscrollBehaviorX: scrubMeta ? 'contain' : undefined
                        }}
                    >
                        <Chart
                            key={`${graph.id}-${computedChart.apexType}-${chartType}-${payload ? 'loaded' : 'static'}`}
                            options={safeApexOptions}
                            series={computedChart.apexSeries}
                            type={computedChart.apexType as ApexChartType}
                            height={computedChart.chartHeight}
                        />
                        {readoutSummary?.active && readoutSummary.crosshairRatio !== null && plotBox && (
                            <div
                                data-scrub-crosshair="true"
                                style={{
                                    position: 'absolute',
                                    left: `${plotBox.left + readoutSummary.crosshairRatio * plotBox.width}px`,
                                    top: `${plotBox.top}px`,
                                    height: `${plotBox.height}px`,
                                    width: '1.5px',
                                    background: 'linear-gradient(180deg, rgba(165, 180, 252, 0.95), rgba(99, 102, 241, 0.55))',
                                    boxShadow: '0 0 8px rgba(129, 140, 248, 0.65)',
                                    pointerEvents: 'none',
                                    zIndex: 12,
                                    transform: 'translateX(-0.75px)'
                                }}
                            >
                                <div style={{
                                    position: 'absolute',
                                    top: '-3px',
                                    left: '-3px',
                                    width: '7px',
                                    height: '7px',
                                    borderRadius: '50%',
                                    background: '#818cf8',
                                    border: '1.5px solid #ffffff'
                                }} />
                            </div>
                        )}
                    </div>
                </ChartErrorBoundary>
            )}
            </div>
        </div>
    );
});

// ============================================================================
// Main Graphs Page Component
// ============================================================================
export function Graphs({ onBack }: GraphsProps) {
    const { activeConnection, entityStates, haWebSocket } = useApp();
    const [graphs, setGraphs] = useState<GraphConfig[]>(() => loadStoredGraphs());
    const [undoCount, setUndoCount] = useState<number>(() => loadGraphHistory().length);
    const [chartPayloads, setChartPayloads] = useState<Record<string, LoadedGraphPayload>>({});
    const [loading, setLoading] = useState<Record<string, boolean>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [warnings, setWarnings] = useState<Record<string, string>>({});
    const [refreshNonce, setRefreshNonce] = useState(0);

    // Stay in sync when Butler creates, updates, deletes, or undoes graphs while Graphs view is open
    useEffect(() => {
        const handleExternalUpdate = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            const nextGraphs = Array.isArray(detail)
                ? detail
                : (detail && Array.isArray(detail.graphs) ? detail.graphs : null);
            if (!nextGraphs) return;

            setGraphs(nextGraphs);
            setUndoCount(loadGraphHistory().length);

            const targetId = !Array.isArray(detail) && typeof detail?.scrollToId === 'string'
                ? detail.scrollToId
                : (Array.isArray(detail) ? nextGraphs[nextGraphs.length - 1]?.id : undefined);

            if (targetId) {
                setTimeout(() => scrollToGraphCard(targetId), 120);
            }
        };
        window.addEventListener('butler-graphs-updated', handleExternalUpdate);
        return () => window.removeEventListener('butler-graphs-updated', handleExternalUpdate);
    }, []);

    // Fetch data for ALL 7 data sources (history, statistics, attribute, weather, snapshot, state_timeline, static)
    const fetchGraphData = useCallback(async (graph: GraphConfig, signal?: AbortSignal) => {
        const cType = normalizeChartType(graph.chartType);
        if (cType === 'widget') {
            setLoading(prev => ({ ...prev, [graph.id]: false }));
            return;
        }

        const needsNetworkFetch = graph.series.some(s =>
            s.source !== 'static' && s.source !== 'snapshot'
        ) || Boolean(graph.correlationX);

        if (!needsNetworkFetch) {
            // Pure static or live snapshot graph — zero network fetch needed!
            const staticPoints: GraphPoint[][] = graph.series.map(s => {
                if (s.source === 'static' && Array.isArray(s.points)) {
                    return s.points
                        .map((p: any) => ({
                            x: typeof p.x === 'number' ? p.x : Date.parse(String(p.x)),
                            y: Number(p.y)
                        }))
                        .filter((p: GraphPoint) => Number.isFinite(p.x) && Number.isFinite(p.y));
                }
                return [];
            });
            setChartPayloads(prev => ({ ...prev, [graph.id]: { seriesPoints: staticPoints } }));
            setLoading(prev => ({ ...prev, [graph.id]: false }));
            setErrors(prev => ({ ...prev, [graph.id]: '' }));
            return;
        }

        const hasHASeries = graph.series.some(s =>
            s.source !== 'weather' && s.source !== 'static' && s.source !== 'snapshot'
        ) || (graph.correlationX?.source === 'history');

        if (hasHASeries && !activeConnection) {
            setLoading(prev => ({ ...prev, [graph.id]: false }));
            setErrors(prev => ({ ...prev, [graph.id]: 'Geen actieve Home Assistant verbinding.' }));
            return;
        }

        setLoading(prev => ({ ...prev, [graph.id]: true }));
        setErrors(prev => ({ ...prev, [graph.id]: '' }));
        setWarnings(prev => ({ ...prev, [graph.id]: '' }));

        try {
            const now = new Date();
            const periodMs = resolvePeriodMs(graph.period);
            const startTime = new Date(now.getTime() - periodMs);
            const token = activeConnection ? sanitizeHAToken(activeConnection.api_token || (activeConnection as any).token || '') : '';
            const hasKnownEntityMap = entityStates && Object.keys(entityStates).length > 0;
            const fallbackCoords = resolveHomeOrUserCoordinates(entityStates, null);

            const liveStatePromises = new Map<string, Promise<{ stateObj: any | null; httpStatus?: number; error?: string }>>();
            const historyPromises = new Map<string, Promise<{ points: GraphPoint[]; rawHistory?: any[]; httpStatus?: number; error?: string }>>();

            // Batch Open-Meteo weather series (including optional correlationX weather metric)
            const weatherBuckets = new Map<string, { lat: number; lon: number; includeForecast: boolean; metrics: Set<WeatherGraphMetric> }>();
            const addWeatherBucket = (metric: WeatherGraphMetric, lat?: number, lon?: number, incFc = false) => {
                const rLat = typeof lat === 'number' && Number.isFinite(lat) ? lat : fallbackCoords.lat;
                const rLon = typeof lon === 'number' && Number.isFinite(lon) ? lon : fallbackCoords.lon;
                const key = `${rLat.toFixed(3)},${rLon.toFixed(3)},${incFc ? 1 : 0}`;
                if (!weatherBuckets.has(key)) {
                    weatherBuckets.set(key, { lat: rLat, lon: rLon, includeForecast: incFc, metrics: new Set() });
                }
                weatherBuckets.get(key)!.metrics.add(metric);
                return key;
            };

            for (const s of graph.series) {
                if (s.source !== 'weather') continue;
                const metric = normalizeWeatherMetric(s.weather_metric || (s.entity_id || '').split('.').pop());
                if (metric) addWeatherBucket(metric, s.latitude, s.longitude, Boolean(s.include_forecast));
            }
            if (graph.correlationX?.source === 'weather' && graph.correlationX.weather_metric) {
                const cm = normalizeWeatherMetric(graph.correlationX.weather_metric);
                if (cm) addWeatherBucket(cm);
            }

            const weatherBatchPromises = new Map<string, Promise<{ seriesByMetric: Partial<Record<WeatherGraphMetric, GraphPoint[]>>; error?: string }>>();
            for (const [key, bucket] of weatherBuckets.entries()) {
                weatherBatchPromises.set(
                    key,
                    fetchOpenMeteoWeatherSeries({
                        lat: bucket.lat,
                        lon: bucket.lon,
                        metrics: Array.from(bucket.metrics),
                        periodMs,
                        includeForecast: bucket.includeForecast,
                        signal
                    })
                );
            }

            const getLiveEntityState = (entityId: string) => {
                if (!liveStatePromises.has(entityId)) {
                    liveStatePromises.set(entityId, (async () => {
                        try {
                            const url = buildHAUrl(`/api/states/${encodeURIComponent(entityId)}`, activeConnection!.api_url);
                            const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${token}` } }, 15000);
                            if (res.ok) return { stateObj: await res.json() };
                            if (res.status === 404) return { stateObj: null, httpStatus: 404 };
                            if (entityStates?.[entityId]) return { stateObj: entityStates[entityId] };
                            return { stateObj: null, httpStatus: res.status };
                        } catch (e: any) {
                            if (entityStates?.[entityId]) return { stateObj: entityStates[entityId] };
                            return { stateObj: null, error: e?.message || 'netwerkfout' };
                        }
                    })());
                }
                return liveStatePromises.get(entityId)!;
            };

            const isHighRes = Boolean(graph.highResolution || periodMs <= 30 * 60 * 1000);
            const historyTimeoutMs = periodMs >= 12 * 3600 * 1000 ? 35000 : 20000;

            const fetchRecorderStatistics = async (
                entityId: string,
                explicitPeriod?: '5minute' | 'hour' | 'day' | 'week' | 'month',
                explicitStatType?: 'mean' | 'min' | 'max' | 'sum' | 'state' | 'change'
            ): Promise<GraphPoint[]> => {
                if (!haWebSocket || typeof haWebSocket.sendMessage !== 'function') return [];
                try {
                    const statPeriod = explicitPeriod || (
                        periodMs <= 48 * 3600 * 1000 ? '5minute'
                            : periodMs <= 14 * 24 * 3600 * 1000 ? 'hour'
                                : periodMs <= 120 * 24 * 3600 * 1000 ? 'day'
                                    : 'month'
                    );
                    const typesToFetch = explicitStatType
                        ? Array.from(new Set([explicitStatType, 'mean', 'state', 'sum', 'change']))
                        : ['mean', 'state', 'change', 'sum'];
                    const res: any = await haWebSocket.sendMessage({
                        type: 'recorder/statistics_during_period',
                        start_time: startTime.toISOString(),
                        end_time: now.toISOString(),
                        statistic_ids: [entityId],
                        period: statPeriod,
                        types: typesToFetch
                    });
                    const rows: any[] = Array.isArray(res?.[entityId]) ? res[entityId] : [];
                    return rows
                        .map((row: any) => {
                            const rawStart = row?.start;
                            const ts = typeof rawStart === 'number'
                                ? (rawStart > 1e12 ? rawStart : rawStart * 1000)
                                : new Date(rawStart).getTime();
                            const preferred = explicitStatType ? row?.[explicitStatType] : undefined;
                            const fallback = row?.mean ?? row?.change ?? row?.state ?? row?.sum;
                            const val = typeof preferred === 'number' ? preferred : Number(preferred ?? fallback);
                            return { x: ts, y: val };
                        })
                        .filter((pt: GraphPoint) => Number.isFinite(pt.x) && Number.isFinite(pt.y));
                } catch {
                    return [];
                }
            };

            const getHistoryPoints = (entityId: string, needRaw = false) => {
                const key = `${entityId}:${needRaw ? 1 : 0}`;
                if (!historyPromises.has(key)) {
                    historyPromises.set(key, (async () => {
                        try {
                            const historyPath = `/api/history/period/${encodeURIComponent(startTime.toISOString())}`;
                            const url = `${buildHAUrl(historyPath, activeConnection!.api_url)}?filter_entity_id=${encodeURIComponent(entityId)}&end_time=${encodeURIComponent(now.toISOString())}&minimal_response=1&no_attributes=1`;

                            const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${token}` } }, historyTimeoutMs);
                            if (!res.ok) {
                                if (!needRaw && periodMs >= 6 * 3600 * 1000) {
                                    const statPts = await fetchRecorderStatistics(entityId);
                                    if (statPts.length > 0) return { points: statPts };
                                }
                                return { points: [], httpStatus: res.status };
                            }

                            const data = await res.json();
                            const history = Array.isArray(data?.[0]) ? data[0] : [];
                            if (needRaw) {
                                return { points: [], rawHistory: history };
                            }

                            let points: GraphPoint[] = history
                                .filter((p: any) => {
                                    const raw = typeof p.state === 'string' ? p.state.trim() : p.state;
                                    if (raw === '' || raw === null || raw === undefined) return false;
                                    const num = Number(raw);
                                    const ts = new Date(p.last_changed || p.last_updated).getTime();
                                    return Number.isFinite(num) && Number.isFinite(ts);
                                })
                                .map((p: any) => ({
                                    x: new Date(p.last_changed || p.last_updated).getTime(),
                                    y: Number(typeof p.state === 'string' ? p.state.trim() : p.state)
                                }));

                            if (points.length === 0 && periodMs >= 6 * 3600 * 1000) {
                                points = await fetchRecorderStatistics(entityId);
                            }

                            const keepFullForAgg = Boolean(graph.aggregate && graph.aggregate !== 'none') || cType === 'heatmap' || cType === 'boxPlot' || cType === 'rangeArea';
                            const maxPts = isHighRes ? 1500 : (keepFullForAgg ? 3500 : 480);
                            if (points.length > maxPts) {
                                points = downsampleLTTB(points, maxPts);
                            }

                            return { points };
                        } catch (e: any) {
                            if (!needRaw && periodMs >= 6 * 3600 * 1000) {
                                const statPts = await fetchRecorderStatistics(entityId);
                                if (statPts.length > 0) return { points: statPts };
                            }
                            return { points: [], error: e?.message || 'netwerkfout' };
                        }
                    })());
                }
                return historyPromises.get(key)!;
            };

            const allSeriesPoints: GraphPoint[][] = new Array(graph.series.length).fill([]);
            const timelineIntervals: Array<{ name: string; color?: string; data: Array<{ x: string; y: [number, number] }> }> = [];
            let correlationXPoints: GraphPoint[] | undefined;

            let hasAnyData = false;
            const missingEntities: string[] = [];
            const formulaErrors: string[] = [];
            const networkFailedEntities: string[] = [];
            let lastFetchError = '';

            // Optional correlationX fetch
            if (graph.correlationX) {
                if (graph.correlationX.source === 'weather' && graph.correlationX.weather_metric) {
                    const m = normalizeWeatherMetric(graph.correlationX.weather_metric);
                    if (m) {
                        const key = `${fallbackCoords.lat.toFixed(3)},${fallbackCoords.lon.toFixed(3)},0`;
                        const res = await weatherBatchPromises.get(key);
                        correlationXPoints = res?.seriesByMetric?.[m] || [];
                    }
                } else if (graph.correlationX.entity_id) {
                    const res = await getHistoryPoints(graph.correlationX.entity_id);
                    correlationXPoints = res.points;
                }
            }

            await Promise.all(graph.series.map(async (s, idx) => {
                if (signal?.aborted) return;
                try {
                    if (s.source === 'static') {
                        const pts: GraphPoint[] = Array.isArray(s.points)
                            ? s.points
                                .map((p: any) => ({ x: typeof p.x === 'number' ? p.x : Date.parse(String(p.x)), y: Number(p.y) }))
                                .filter((p: GraphPoint) => Number.isFinite(p.x) && Number.isFinite(p.y))
                            : [];
                        allSeriesPoints[idx] = pts;
                        if (pts.length > 0 || (Array.isArray(s.values) && s.values.length > 0)) hasAnyData = true;
                        return;
                    }

                    if (s.source === 'snapshot') {
                        allSeriesPoints[idx] = [];
                        if (s.entity_id && entityStates?.[s.entity_id]) hasAnyData = true;
                        return;
                    }

                    if (s.source === 'state_timeline' && s.entity_id) {
                        const { rawHistory, httpStatus, error: fetchErr } = await getHistoryPoints(s.entity_id, true);
                        if (signal?.aborted) return;
                        if (httpStatus || fetchErr) {
                            lastFetchError = fetchErr || `HTTP ${httpStatus}`;
                            networkFailedEntities.push(s.entity_id);
                            return;
                        }
                        const ivs = extractStateTimelineIntervals(rawHistory || [], s.label || s.entity_id, now.getTime(), s.active_states);
                        if (ivs.length > 0) {
                            hasAnyData = true;
                            timelineIntervals.push({ name: s.label || s.entity_id, color: s.color, data: ivs });
                        }
                        return;
                    }

                    let rawPoints: GraphPoint[] = [];

                    if (s.source === 'weather') {
                        const metric = normalizeWeatherMetric(s.weather_metric || (s.entity_id || '').split('.').pop());
                        if (!metric) {
                            networkFailedEntities.push(s.label || s.entity_id || 'weer');
                            lastFetchError = `Onbekende weermetiek: ${s.weather_metric || s.entity_id}`;
                            allSeriesPoints[idx] = [];
                            return;
                        }
                        const lat = typeof s.latitude === 'number' && Number.isFinite(s.latitude) ? s.latitude : fallbackCoords.lat;
                        const lon = typeof s.longitude === 'number' && Number.isFinite(s.longitude) ? s.longitude : fallbackCoords.lon;
                        const key = `${lat.toFixed(3)},${lon.toFixed(3)},${s.include_forecast ? 1 : 0}`;
                        const res = await weatherBatchPromises.get(key);
                        if (signal?.aborted) return;
                        if (res?.error) {
                            lastFetchError = res.error;
                            networkFailedEntities.push(s.label || WEATHER_GRAPH_METRICS[metric].defaultLabel);
                            allSeriesPoints[idx] = [];
                            return;
                        }
                        rawPoints = res?.seriesByMetric?.[metric] || [];
                    } else if (s.source === 'statistics' && s.entity_id) {
                        rawPoints = await fetchRecorderStatistics(s.entity_id, s.stat_period, s.stat_type);
                        if (rawPoints.length === 0) {
                            const fallback = await getHistoryPoints(s.entity_id);
                            rawPoints = fallback.points;
                        }
                    } else if (s.entity_id) {
                        const existsInHA = !hasKnownEntityMap || Boolean(entityStates[s.entity_id]);
                        if (s.source === 'attribute') {
                            const { stateObj, httpStatus, error: fetchErr } = await getLiveEntityState(s.entity_id);
                            if (signal?.aborted) return;
                            if (!stateObj) {
                                if (httpStatus === 404 || !existsInHA) {
                                    if (!missingEntities.includes(s.entity_id)) missingEntities.push(s.entity_id);
                                } else {
                                    lastFetchError = fetchErr || (httpStatus ? `HTTP ${httpStatus}` : 'netwerkfout');
                                    networkFailedEntities.push(s.entity_id);
                                }
                                allSeriesPoints[idx] = [];
                                return;
                            }
                            const extracted = extractAttributeTimeSeries(stateObj.attributes, {
                                attributePaths: s.attribute_paths,
                                timeKey: s.time_key,
                                valueKey: s.value_key,
                                extendLastStep: cType === 'stepline'
                            });
                            rawPoints = extracted.points;
                        } else {
                            const { points, httpStatus, error: fetchErr } = await getHistoryPoints(s.entity_id);
                            if (signal?.aborted) return;
                            if (httpStatus || fetchErr) {
                                lastFetchError = fetchErr || `HTTP ${httpStatus}`;
                                networkFailedEntities.push(s.entity_id);
                                allSeriesPoints[idx] = [];
                                return;
                            }
                            rawPoints = points;
                        }
                    }

                    let finalPoints = rawPoints;
                    if (rawPoints.length > 0 && (s.formula || typeof s.decimals === 'number')) {
                        try {
                            finalPoints = applyFormulaToPoints(rawPoints, s.formula, s.decimals);
                        } catch (fe: any) {
                            formulaErrors.push(`${s.label}: ${fe?.message || 'ongeldige formule'}`);
                            finalPoints = [];
                        }
                    }

                    allSeriesPoints[idx] = finalPoints;
                    if (finalPoints.length > 0) {
                        hasAnyData = true;
                    } else if (s.source !== 'weather' && s.entity_id) {
                        const existsInHA = !hasKnownEntityMap || Boolean(entityStates[s.entity_id]);
                        if (!existsInHA && !missingEntities.includes(s.entity_id)) {
                            missingEntities.push(s.entity_id);
                        }
                    }
                } catch (e: any) {
                    if (signal?.aborted || e?.name === 'AbortError') return;
                    lastFetchError = e?.message || 'netwerkfout';
                    networkFailedEntities.push(s.label || s.entity_id || 'reeks');
                    allSeriesPoints[idx] = [];
                }
            }));

            if (signal?.aborted) return;
            setChartPayloads(prev => ({
                ...prev,
                [graph.id]: {
                    seriesPoints: allSeriesPoints,
                    ...(timelineIntervals.length > 0 ? { timelineIntervals } : {}),
                    ...(correlationXPoints ? { correlationXPoints } : {})
                }
            }));

            if (!hasAnyData) {
                let msg = 'Geen numerieke data beschikbaar voor deze periode';
                if (formulaErrors.length > 0) msg = `Formulefout: ${formulaErrors.join('; ')}`;
                else if (missingEntities.length > 0) msg = `Sensoren bestaan niet in Home Assistant: ${missingEntities.join(', ')}`;
                else if (networkFailedEntities.length > 0) msg = `Kon grafiekdata niet ophalen (${lastFetchError || 'verbindingsfout'})`;
                setErrors(prev => ({ ...prev, [graph.id]: msg }));
            } else {
                const warnParts: string[] = [];
                if (missingEntities.length > 0) warnParts.push(`Niet gevonden in HA: ${missingEntities.join(', ')}`);
                if (formulaErrors.length > 0) warnParts.push(`Formulefout: ${formulaErrors.join('; ')}`);
                if (networkFailedEntities.length > 0) warnParts.push(`Kon deels niet laden: ${networkFailedEntities.join(', ')}`);
                if (warnParts.length > 0) setWarnings(prev => ({ ...prev, [graph.id]: warnParts.join(' • ') }));
            }
        } catch (e: any) {
            if (e?.name === 'AbortError') return;
            setErrors(prev => ({ ...prev, [graph.id]: `Kon grafiekdata niet laden (${e?.message || 'onbekende fout'})` }));
        } finally {
            if (!signal?.aborted) {
                setLoading(prev => ({ ...prev, [graph.id]: false }));
            }
        }
    }, [activeConnection, entityStates, haWebSocket]);

    // Sort by ID before computing data-fetch signature so dragging/reordering cards NEVER triggers redundant HA refetches!
    const graphSignature = [...graphs]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(g => `${g.id}:${g.period}:${g.highResolution ? 1 : 0}:${g.chartType || 'line'}:${g.aggregate || ''}:${g.aggFn || ''}:${(g.series || []).map(s => `${s.entity_id || ''}@${s.source || 'history'}:${s.weather_metric || ''}:${s.stat_period || ''}:${s.stat_type || ''}:${(s.attribute_paths || []).join('+')}:${s.formula || ''}`).join(',')}`)
        .join('|');

    // Live 1-second WebSocket streaming for high-res history graphs
    const liveHighResVersion = useMemo(() => {
        const ids = new Set<string>();
        for (const g of graphs) {
            const pMs = resolvePeriodMs(g.period);
            if (!g.highResolution && pMs > 30 * 60 * 1000) continue;
            for (const s of g.series || []) {
                if ((s.source || 'history') === 'history' && s.entity_id) ids.add(s.entity_id);
            }
        }
        return Array.from(ids).sort().map(id => `${id}=${entityStates?.[id]?.last_updated || ''}:${entityStates?.[id]?.state || ''}`).join('|');
    }, [graphs, entityStates]);

    useEffect(() => {
        if (!liveHighResVersion) return;
        const nowMs = Date.now();
        setChartPayloads(prev => {
            let changed = false;
            const next = { ...prev };
            for (const g of graphs) {
                const pMs = resolvePeriodMs(g.period);
                if (!g.highResolution && pMs > 30 * 60 * 1000) continue;
                const existing = prev[g.id];
                if (!existing?.seriesPoints) continue;

                const cutoff = nowMs - pMs;
                let graphChanged = false;
                const updatedSeries = existing.seriesPoints.map((pts, idx) => {
                    const s = g.series[idx];
                    if (!s || (s.source || 'history') !== 'history' || !s.entity_id) return pts;
                    const st = entityStates?.[s.entity_id];
                    if (!st) return pts;
                    const rawVal = Number(typeof st.state === 'string' ? st.state.trim() : st.state);
                    const ts = new Date(st.last_changed || st.last_updated || nowMs).getTime();
                    if (!Number.isFinite(rawVal) || !Number.isFinite(ts)) return pts;
                    const lastPt = pts[pts.length - 1];
                    if (lastPt && ts <= lastPt.x) return pts;

                    let nextPt: GraphPoint = { x: ts, y: rawVal };
                    if (s.formula || typeof s.decimals === 'number') {
                        try {
                            const evalPts = applyFormulaToPoints([nextPt], s.formula, s.decimals);
                            if (evalPts.length > 0) nextPt = evalPts[0];
                        } catch { }
                    }
                    graphChanged = true;
                    const trimmed = pts.filter(p => p.x >= cutoff);
                    trimmed.push(nextPt);
                    return trimmed.length > 1500 ? trimmed.slice(trimmed.length - 1500) : trimmed;
                });

                if (graphChanged) {
                    next[g.id] = { ...existing, seriesPoints: updatedSeries };
                    changed = true;
                }
            }
            return changed ? next : prev;
        });
    }, [liveHighResVersion, graphs, entityStates]);

    const liveAttributeVersion = useMemo(() => {
        const attrIds = new Set<string>();
        for (const g of graphs) {
            for (const s of g.series || []) {
                if (s.source === 'attribute' && s.entity_id) attrIds.add(s.entity_id);
            }
        }
        return Array.from(attrIds).sort().map(id => `${id}=${entityStates?.[id]?.last_updated || ''}`).join('|');
    }, [graphs, entityStates]);

    useEffect(() => {
        const controller = new AbortController();
        graphs.forEach(g => fetchGraphData(g, controller.signal));
        return () => controller.abort();
    }, [graphSignature, activeConnection?.id, activeConnection?.api_url, liveAttributeVersion, refreshNonce]);

    const deleteGraph = useCallback((id: string) => {
        const current = loadStoredGraphs();
        const idx = current.findIndex(g => g.id === id);
        if (idx >= 0) {
            const { remaining } = deleteGraphSync(idx);
            setGraphs(remaining);
            setUndoCount(loadGraphHistory().length);
        } else {
            setGraphs(prev => prev.filter(g => g.id !== id));
        }
    }, []);

    const handleUndo = useCallback(() => {
        const res = undoLastGraphChange();
        if (res.restored) {
            setGraphs(res.graphs);
            setUndoCount(res.remainingSnapshots);
        }
    }, []);

    // ========================================================================
    // SOTA 120fps Long-Press & Drag Reorder Engine (Touch + Mouse + Auto-Scroll + FLIP)
    // ========================================================================
    const [pressingId, setPressingId] = useState<string | null>(null);
    const [draggingId, setDraggingId] = useState<string | null>(null);
    const graphsRef = useRef<GraphConfig[]>(graphs);
    graphsRef.current = graphs;

    const flipBeforeRef = useRef<Map<string, number> | null>(null);
    const dragStateRef = useRef<{
        pointerId: number;
        touchId: number | null;
        isTouch: boolean;
        fromGrip: boolean;
        graphId: string;
        startX: number;
        startY: number;
        lastClientY: number;
        pointerOffsetInCard: number;
        cardHeight: number;
        currentOffsetY: number;
        active: boolean;
        initialGraphs: GraphConfig[];
        primeTimer: number | null;
        activateTimer: number | null;
        autoScrollRaf: number | null;
        lastSwapTs: number;
    } | null>(null);

    const applyDraggedTransform = useCallback((graphId: string, offsetY: number) => {
        const el = document.getElementById(`graph-card-${graphId}`);
        if (!el) return;
        el.style.transform = `translate3d(0, ${offsetY}px, 0) scale(1.025)`;
    }, []);

    const clearDraggedTransform = useCallback((graphId: string) => {
        const el = document.getElementById(`graph-card-${graphId}`);
        if (!el) return;
        el.style.transform = '';
    }, []);

    // Smooth FLIP glide for swapped sibling tiles + zero-jump anchor compensation for dragged tile
    useLayoutEffect(() => {
        const before = flipBeforeRef.current;
        if (!before) return;
        flipBeforeRef.current = null;

        const ds = dragStateRef.current;
        const activeDragId = ds?.active ? ds.graphId : null;

        // 1. Re-anchor dragged card under finger immediately with zero frame jump
        if (ds && ds.active && activeDragId) {
            const draggedEl = document.getElementById(`graph-card-${activeDragId}`);
            if (draggedEl) {
                const baseTop = draggedEl.getBoundingClientRect().top - ds.currentOffsetY;
                ds.currentOffsetY = ds.lastClientY - ds.pointerOffsetInCard - baseTop;
                draggedEl.style.transform = `translate3d(0, ${ds.currentOffsetY}px, 0) scale(1.025)`;
            }
        }

        // 2. Smoothly glide every displaced sibling from its previous top to its new slot
        before.forEach((oldTop, id) => {
            if (id === activeDragId) return;
            const el = document.getElementById(`graph-card-${id}`);
            if (!el) return;
            const newTop = el.getBoundingClientRect().top;
            const deltaY = oldTop - newTop;
            if (Math.abs(deltaY) < 1) return;
            el.style.transition = 'none';
            el.style.transform = `translate3d(0, ${deltaY}px, 0)`;
            // Force reflow then glide smoothly to resting slot
            el.getBoundingClientRect();
            el.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
            el.style.transform = '';
        });
    }, [graphs]);

    const stopActiveDrag = useCallback((commit: boolean) => {
        const ds = dragStateRef.current;
        if (!ds) return;
        if (ds.primeTimer !== null) window.clearTimeout(ds.primeTimer);
        if (ds.activateTimer !== null) window.clearTimeout(ds.activateTimer);
        if (ds.autoScrollRaf !== null) window.cancelAnimationFrame(ds.autoScrollRaf);

        const wasActive = ds.active;
        const draggedGraphId = ds.graphId;
        const initialSnapshot = ds.initialGraphs;
        dragStateRef.current = null;

        const overlay = document.getElementById('butler-graphs-overlay');
        if (overlay) {
            overlay.style.touchAction = '';
        }

        setPressingId(null);
        setDraggingId(null);
        clearDraggedTransform(draggedGraphId);

        if (!wasActive) return;

        if (commit) {
            const { changed } = reorderGraphsSync(graphsRef.current);
            if (changed) {
                setUndoCount(loadGraphHistory().length);
            }
        } else {
            setGraphs(initialSnapshot);
        }
    }, [clearDraggedTransform]);

    const updateDragPositionAndSwap = useCallback((clientY: number) => {
        const ds = dragStateRef.current;
        if (!ds || !ds.active) return;
        ds.lastClientY = clientY;

        const draggedEl = document.getElementById(`graph-card-${ds.graphId}`);
        if (!draggedEl) return;

        const baseTop = draggedEl.getBoundingClientRect().top - ds.currentOffsetY;
        ds.currentOffsetY = clientY - ds.pointerOffsetInCard - baseTop;
        applyDraggedTransform(ds.graphId, ds.currentOffsetY);

        const now = performance.now();
        if (now - ds.lastSwapTs < 100) return;

        const list = graphsRef.current;
        const curIdx = list.findIndex(g => g.id === ds.graphId);
        if (curIdx < 0) return;

        const dragCenterY = clientY - ds.pointerOffsetInCard + ds.cardHeight / 2;
        let swapWithIdx = -1;

        if (curIdx > 0) {
            const prevEl = document.getElementById(`graph-card-${list[curIdx - 1].id}`);
            if (prevEl) {
                const prevRect = prevEl.getBoundingClientRect();
                if (dragCenterY < prevRect.top + prevRect.height * 0.58) {
                    swapWithIdx = curIdx - 1;
                }
            }
        }

        if (swapWithIdx < 0 && curIdx < list.length - 1) {
            const nextEl = document.getElementById(`graph-card-${list[curIdx + 1].id}`);
            if (nextEl) {
                const nextRect = nextEl.getBoundingClientRect();
                if (dragCenterY > nextRect.top + nextRect.height * 0.42) {
                    swapWithIdx = curIdx + 1;
                }
            }
        }

        if (swapWithIdx >= 0) {
            ds.lastSwapTs = now;
            const before = new Map<string, number>();
            for (const g of list) {
                const el = document.getElementById(`graph-card-${g.id}`);
                if (el) before.set(g.id, el.getBoundingClientRect().top);
            }
            flipBeforeRef.current = before;

            const nextList = [...list];
            const [moved] = nextList.splice(curIdx, 1);
            nextList.splice(swapWithIdx, 0, moved);
            graphsRef.current = nextList;
            setGraphs(nextList);

            try { navigator.vibrate?.(15); } catch { }
        }
    }, [applyDraggedTransform]);

    const activateDragState = useCallback(() => {
        const ds = dragStateRef.current;
        if (!ds || ds.active) return;
        if (ds.primeTimer !== null) { window.clearTimeout(ds.primeTimer); ds.primeTimer = null; }
        if (ds.activateTimer !== null) { window.clearTimeout(ds.activateTimer); ds.activateTimer = null; }

        const liveEl = document.getElementById(`graph-card-${ds.graphId}`);
        if (liveEl) {
            const liveRect = liveEl.getBoundingClientRect();
            ds.pointerOffsetInCard = ds.lastClientY - liveRect.top;
            ds.cardHeight = liveRect.height;
        }
        const overlay = document.getElementById('butler-graphs-overlay');
        if (overlay) {
            overlay.style.touchAction = 'none';
        }

        ds.active = true;
        setPressingId(null);
        setDraggingId(ds.graphId);
        applyDraggedTransform(ds.graphId, 0);
        try { navigator.vibrate?.(35); } catch { }

        const runAutoScrollLoop = () => {
            const cur = dragStateRef.current;
            if (!cur || !cur.active) return;

            const scroller = document.getElementById('butler-graphs-overlay');
            const topBound = scroller ? scroller.getBoundingClientRect().top : 0;
            const bottomBound = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight;
            const edgeZone = 88;

            let scrollDelta = 0;
            if (cur.lastClientY < topBound + edgeZone) {
                const ratio = Math.min(1, (topBound + edgeZone - cur.lastClientY) / edgeZone);
                scrollDelta = -Math.ceil(ratio * 14);
            } else if (cur.lastClientY > bottomBound - edgeZone) {
                const ratio = Math.min(1, (cur.lastClientY - (bottomBound - edgeZone)) / edgeZone);
                scrollDelta = Math.ceil(ratio * 14);
            }

            if (scrollDelta !== 0) {
                if (scroller) {
                    scroller.scrollTop += scrollDelta;
                } else {
                    window.scrollBy(0, scrollDelta);
                }
                updateDragPositionAndSwap(cur.lastClientY);
            }

            cur.autoScrollRaf = window.requestAnimationFrame(runAutoScrollLoop);
        };
        ds.autoScrollRaf = window.requestAnimationFrame(runAutoScrollLoop);
    }, [applyDraggedTransform, updateDragPositionAndSwap]);

    // CRITICAL FOR ANDROID WEBVIEW / CHROMIUM COMPOSITOR:
    // Register permanent non-passive touchmove + mouse pointer listeners on mount
    // BEFORE the user touches the screen so Chromium keeps `ev.cancelable === true`!
    useEffect(() => {
        const handleMoveCoords = (clientX: number, clientY: number, ev: Event) => {
            const ds = dragStateRef.current;
            if (!ds) return;
            ds.lastClientY = clientY;

            if (!ds.active) {
                const movedDist = Math.hypot(clientX - ds.startX, clientY - ds.startY);
                if (ds.fromGrip && movedDist > 5) {
                    activateDragState();
                    if (ev.cancelable) ev.preventDefault();
                    updateDragPositionAndSwap(clientY);
                    return;
                }
                if (movedDist > 18) {
                    stopActiveDrag(false);
                }
                return;
            }

            if (ev.cancelable) ev.preventDefault();
            updateDragPositionAndSwap(clientY);
        };

        const onTouchMove = (ev: TouchEvent) => {
            const ds = dragStateRef.current;
            if (!ds || !ds.isTouch) return;
            let matchedTouch: Touch | null = null;
            for (let i = 0; i < ev.touches.length; i++) {
                if (ev.touches[i].identifier === ds.touchId) {
                    matchedTouch = ev.touches[i];
                    break;
                }
            }
            if (!matchedTouch) matchedTouch = ev.touches[0] || null;
            if (!matchedTouch) return;
            handleMoveCoords(matchedTouch.clientX, matchedTouch.clientY, ev);
        };

        const onTouchEnd = () => {
            const ds = dragStateRef.current;
            if (!ds || !ds.isTouch) return;
            stopActiveDrag(true);
        };

        const onTouchCancel = () => {
            const ds = dragStateRef.current;
            if (!ds || !ds.isTouch) return;
            // If drag was already active, commit current order rather than silently losing work
            stopActiveDrag(ds.active);
        };

        const onPointerMove = (ev: PointerEvent) => {
            const ds = dragStateRef.current;
            if (!ds || ds.isTouch || ev.pointerId !== ds.pointerId) return;
            handleMoveCoords(ev.clientX, ev.clientY, ev);
        };

        const onPointerUp = (ev: PointerEvent) => {
            const ds = dragStateRef.current;
            if (!ds || ds.isTouch || ev.pointerId !== ds.pointerId) return;
            stopActiveDrag(true);
        };

        const onPointerCancel = (ev: PointerEvent) => {
            const ds = dragStateRef.current;
            if (!ds || ds.isTouch || ev.pointerId !== ds.pointerId) return;
            stopActiveDrag(false);
        };

        const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.key === 'Escape') {
                stopActiveDrag(false);
            }
        };

        window.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
        window.addEventListener('touchend', onTouchEnd, { capture: true });
        window.addEventListener('touchcancel', onTouchCancel, { capture: true });
        window.addEventListener('pointermove', onPointerMove, { passive: false });
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerCancel);
        window.addEventListener('keydown', onKeyDown);

        return () => {
            window.removeEventListener('touchmove', onTouchMove, { capture: true });
            window.removeEventListener('touchend', onTouchEnd, { capture: true });
            window.removeEventListener('touchcancel', onTouchCancel, { capture: true });
            window.removeEventListener('pointermove', onPointerMove);
            window.removeEventListener('pointerup', onPointerUp);
            window.removeEventListener('pointercancel', onPointerCancel);
            window.removeEventListener('keydown', onKeyDown);
            stopActiveDrag(false);
        };
    }, [activateDragState, stopActiveDrag, updateDragPositionAndSwap]);

    const beginDragWatch = useCallback((params: {
        graphId: string;
        fromGrip: boolean;
        isTouch: boolean;
        pointerId: number;
        touchId: number | null;
        clientX: number;
        clientY: number;
        target: HTMLElement | null;
    }) => {
        if (graphsRef.current.length < 2) return;
        if (!params.fromGrip && params.target && params.target.closest('button, a, input, select, textarea, iframe, .apexcharts-toolbar')) {
            return;
        }

        stopActiveDrag(false);

        const cardEl = document.getElementById(`graph-card-${params.graphId}`);
        if (!cardEl) return;
        const rect = cardEl.getBoundingClientRect();

        const state = {
            pointerId: params.pointerId,
            touchId: params.touchId,
            isTouch: params.isTouch,
            fromGrip: params.fromGrip,
            graphId: params.graphId,
            startX: params.clientX,
            startY: params.clientY,
            lastClientY: params.clientY,
            pointerOffsetInCard: params.clientY - rect.top,
            cardHeight: rect.height,
            currentOffsetY: 0,
            active: false,
            initialGraphs: [...graphsRef.current],
            primeTimer: null as number | null,
            activateTimer: null as number | null,
            autoScrollRaf: null as number | null,
            lastSwapTs: 0
        };
        dragStateRef.current = state;

        // Strictly grip-handle driven: lift immediately with zero delay and never interfere with chart body interaction!
        if (!params.fromGrip) return;
        activateDragState();
    }, [activateDragState, stopActiveDrag]);

    const handleCardTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>, graphId: string, fromGrip: boolean) => {
        if (e.touches.length !== 1) return;
        const t = e.touches[0];
        beginDragWatch({
            graphId,
            fromGrip,
            isTouch: true,
            pointerId: -1,
            touchId: t.identifier,
            clientX: t.clientX,
            clientY: t.clientY,
            target: e.target as HTMLElement | null
        });
    }, [beginDragWatch]);

    const handleCardPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>, graphId: string, fromGrip: boolean) => {
        // Touch is handled directly by the native TouchEvent stream above
        if (e.pointerType === 'touch') return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        beginDragWatch({
            graphId,
            fromGrip,
            isTouch: false,
            pointerId: e.pointerId,
            touchId: null,
            clientX: e.clientX,
            clientY: e.clientY,
            target: e.target as HTMLElement | null
        });
    }, [beginDragWatch]);

    return (
        <div style={{ padding: '16px', minHeight: '100vh', background: 'var(--bg-primary)' }}>
            <style>{`
                .butler-graph-card-pressing { transform: scale(0.985); }
                .butler-scrub-chart-wrap { touch-action: pan-y; }
                .butler-scrub-chart-wrap.butler-scrub-active { touch-action: none; }
                .butler-scrub-chart-wrap .apexcharts-canvas,
                .butler-scrub-chart-wrap .apexcharts-svg { pointer-events: none; }
                .butler-scrub-chart-wrap .apexcharts-toolbar,
                .butler-scrub-chart-wrap .apexcharts-legend { pointer-events: auto; }
            `}</style>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '16px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <button
                        onClick={onBack}
                        style={{
                            background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '8px',
                            padding: '8px 12px', color: 'var(--text-primary)', cursor: 'pointer'
                        }}
                    >
                        ← Terug
                    </button>
                    <h1 style={{ margin: 0, fontSize: '1.5rem' }}>📊 Grafieken</h1>
                    <span style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                        ({graphs.length}/{MAX_GRAPHS})
                    </span>
                    <span style={{ fontSize: '0.72rem', color: '#818cf8', background: 'rgba(99,102,241,0.14)', border: '1px solid rgba(99,102,241,0.3)', borderRadius: '999px', padding: '2px 8px', fontWeight: 600 }}>
                        {GRAPHS_APP_VERSION}
                    </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {undoCount > 0 && (
                        <button
                            onClick={handleUndo}
                            title={`Vorige grafieken-staat herstellen (${undoCount} snapshot${undoCount === 1 ? '' : 's'})`}
                            style={{
                                background: 'rgba(245, 158, 11, 0.14)',
                                border: '1px solid rgba(245, 158, 11, 0.38)',
                                borderRadius: '8px',
                                padding: '8px 11px',
                                color: '#fde68a',
                                fontSize: '0.8rem',
                                fontWeight: 600,
                                cursor: 'pointer'
                            }}
                        >
                            ↩️ Ongedaan maken
                        </button>
                    )}
                    {graphs.length > 0 && (
                        <button
                            onClick={() => setRefreshNonce(n => n + 1)}
                            title="Vernieuw live data"
                            style={{
                                background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '8px',
                                padding: '8px 12px', color: 'var(--text-primary)', cursor: 'pointer'
                            }}
                        >
                            ↻
                        </button>
                    )}
                </div>
            </div>

            {graphs.length === 0 && (
                <div style={{
                    textAlign: 'center', padding: '48px 24px',
                    background: 'var(--bg-card)', borderRadius: '16px', border: '1px solid var(--border)'
                }}>
                    <div style={{ fontSize: '3rem', marginBottom: '16px' }}>📈</div>
                    <h2 style={{ margin: '0 0 8px 0' }}>Nog geen grafieken</h2>
                    <p style={{ color: 'var(--text-secondary)', margin: 0, lineHeight: 1.55 }}>
                        Vraag Butler om <strong>elk soort grafiek</strong> te maken, bv.<br />
                        <em>&quot;Heatmap van mijn stroomverbruik per uur en dag van de week&quot;</em>,<br />
                        <em>&quot;Taartdiagram van mijn batterijniveaus&quot;</em> of <em>&quot;Spreidingsdiagram binnen- vs buitentemperatuur&quot;</em>
                    </p>
                </div>
            )}

            {graphs.length >= 2 && (
                <div style={{
                    fontSize: '0.76rem',
                    color: draggingId ? '#c7d2fe' : 'var(--text-secondary)',
                    marginBottom: '12px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    transition: 'color 180ms ease'
                }}>
                    <span>{draggingId ? '↕️ Sleep de grafiek naar de gewenste plek en laat los' : '💡 Sleep aan de ⋮⋮ handgreep om de volgorde van je grafieken aan te passen'}</span>
                </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                {graphs.map(graph => (
                    <GraphCard
                        key={graph.id}
                        graph={graph}
                        payload={chartPayloads[graph.id]}
                        entityStates={entityStates}
                        onDelete={deleteGraph}
                        loading={!!loading[graph.id]}
                        error={errors[graph.id]}
                        warning={warnings[graph.id]}
                        canReorder={graphs.length >= 2}
                        isPressing={pressingId === graph.id}
                        isDragging={draggingId === graph.id}
                        isAnyDragging={draggingId !== null}
                        onCardTouchStart={handleCardTouchStart}
                        onCardPointerDown={handleCardPointerDown}
                    />
                ))}
                <div style={{
                    marginTop: '24px', background: 'var(--bg-card)', borderRadius: '16px',
                    border: '1px solid var(--border)', height: '400px',
                    display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: 'var(--shadow-lg)'
                }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
                        <span style={{ fontSize: '1.2rem' }}>🤖</span>
                        <h3 style={{ margin: 0, fontSize: '1rem' }}>Vraag Butler over deze grafieken</h3>
                    </div>
                    <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                        <AIChat disableGlobalVoiceListeners />
                    </div>
                </div>
            </div>
        </div>
    );
}

export function addGraph(
    config: Omit<GraphConfig, 'id' | 'createdAt'>,
    setGraphs: React.Dispatch<React.SetStateAction<GraphConfig[]>>
) {
    appendGraphSync(config, { openPage: false });
    setGraphs(loadStoredGraphs());
}
