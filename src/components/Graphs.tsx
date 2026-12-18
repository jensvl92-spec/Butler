import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
    buildEntitySnapshotMap,
    buildSandboxedWidgetSrcDoc
} from '../utils/liveWidgetSandbox';
import { AIChat } from './AIChat';

export interface GraphSeries {
    entity_id: string;
    label: string;
    color?: string;
    yAxis?: 'left' | 'right';
    source?: 'history' | 'attribute' | 'weather';
    attribute_paths?: string[];
    time_key?: string;
    value_key?: string;
    weather_metric?: WeatherGraphMetric;
    latitude?: number;
    longitude?: number;
    location_name?: string;
    include_forecast?: boolean;
    formula?: string;
    unit?: string;
    decimals?: number;
}

export interface GraphConfig {
    id: string;
    title: string;
    period: '5m' | '15m' | '30m' | '1h' | '6h' | '12h' | '24h' | '48h' | '1d' | '3d' | '7d' | '10d' | '14d' | '30d' | string;
    series: GraphSeries[];
    chartType?: 'line' | 'stepline' | 'bar' | 'gauge' | 'widget';
    gaugeMin?: number;
    gaugeMax?: number;
    widgetHtml?: string;
    widgetHeight?: number;
    refreshIntervalMs?: number;
    highResolution?: boolean;
    showNowLine?: boolean;
    createdAt: number;
}

interface GraphsProps {
    onBack: () => void;
}

const STORAGE_KEY = 'butler_graphs';
const MAX_GRAPHS = 8;

// Default colors for series
const defaultColors = ['#6366f1', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6'];

class ChartErrorBoundary extends React.Component<{ children: React.ReactNode }, { hasError: boolean; error: Error | null }> {
    constructor(props: { children: React.ReactNode }) {
        super(props);
        this.state = { hasError: false, error: null };
    }

    static getDerivedStateFromError(error: any) {
        return { hasError: true, error };
    }

    componentDidCatch(error: any, errorInfo: any) {
        console.error("ApexCharts Error:", error, errorInfo);
    }

    render() {
        if (this.state.hasError) {
            return (
                <div style={{ height: 300, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#ef4444', textAlign: 'center', padding: '16px' }}>
                    <p style={{ fontWeight: 'bold' }}>⚠️ Graph Error</p>
                    <p style={{ fontSize: '0.8rem', marginTop: '8px' }}>{this.state.error?.message || 'Unknown render error'}</p>
                </div>
            );
        }
        return this.props.children;
    }
}

// SOTA Hardware-Accelerated 270° Live 1-Second Radial Gauge (with solar export & dynamic load zones)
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

    // Compute live current value (prefer real-time WebSocket entity state, fallback to latest history point)
    let currentVal: number | null = null;
    let lastTs = Date.now();
    if (liveEntity && liveEntity.state !== undefined) {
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
        const vals = points.map(p => p.y).filter(Number.isFinite);
        if (currentVal !== null && Number.isFinite(currentVal)) vals.push(currentVal);
        if (vals.length === 0) return null;
        const min = Math.min(...vals);
        const max = Math.max(...vals);
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        return { min, max, avg };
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
    const arcLength = circumference * 0.75; // 270° cockpit arc
    const dashOffset = arcLength * (1 - pct);
    const fmt = (n: number) => n.toFixed(decimals);
    const timeStr = new Date(lastTs).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    return (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '8px 0 4px' }}>
            <div style={{ position: 'relative', width: 232, height: 214, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <svg width="232" height="214" viewBox="0 0 232 214" style={{ overflow: 'visible' }}>
                    <g transform="rotate(135 116 116)">
                        <circle
                            cx="116"
                            cy="116"
                            r={radius}
                            fill="none"
                            stroke="rgba(148, 163, 184, 0.16)"
                            strokeWidth="16"
                            strokeDasharray={`${arcLength} ${circumference}`}
                            strokeLinecap="round"
                        />
                        <circle
                            cx="116"
                            cy="116"
                            r={radius}
                            fill="none"
                            stroke={arcColor}
                            strokeWidth="16"
                            strokeDasharray={`${arcLength} ${circumference}`}
                            strokeDashoffset={dashOffset}
                            strokeLinecap="round"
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
                        <span style={{ width: 7, height: 7, borderRadius: '50%', background: '#10b981', boxShadow: '0 0 6px #10b981' }} />
                        <span>{isExporting ? '☀️ Teruglevering' : 'Live 1s'} • {timeStr}</span>
                    </div>
                </div>
            </div>

            {stats && (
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

// SOTA Zero-Network Sandboxed Generative Live Widget (Butler designs & renders ANY custom live HTML/SVG/JS widget!)
const SandboxedLiveWidgetView = React.memo(({
    graph,
    entityStates
}: {
    graph: GraphConfig;
    entityStates: Record<string, any>;
}) => {
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const entityIds = useMemo(
        () => (graph.series || []).map(s => s.entity_id).filter(Boolean),
        [graph.series]
    );

    const initialSnapshotRef = useRef<Record<string, any> | null>(null);
    if (!initialSnapshotRef.current) {
        initialSnapshotRef.current = buildEntitySnapshotMap(entityIds, entityStates);
    }

    const srcDoc = useMemo(
        () => buildSandboxedWidgetSrcDoc(graph.widgetHtml || '', initialSnapshotRef.current || {}),
        [graph.id, graph.widgetHtml]
    );

    const entityVersionKey = entityIds
        .map(id => `${id}=${entityStates?.[id]?.state ?? ''}:${entityStates?.[id]?.last_updated ?? ''}`)
        .join('|');

    const pushSnapshot = useCallback(() => {
        const win = iframeRef.current?.contentWindow;
        if (!win) return;
        const entities = buildEntitySnapshotMap(entityIds, entityStates);
        try {
            win.postMessage({ type: 'butler_ha_update', timestamp: Date.now(), entities }, '*');
        } catch { }
    }, [entityIds, entityStates]);

    // Push instantly on every HA WebSocket state update (1-second precision for P1-meter!)
    useEffect(() => {
        pushSnapshot();
    }, [entityVersionKey, pushSnapshot]);

    const widgetHeight = Math.max(180, Math.min(520, Number(graph.widgetHeight) || 290));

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

// Memoized Graph Card Component to prevent unnecessary re-renders
const GraphCard = React.memo(({ graph, seriesData, entityStates, onDelete, loading, error, warning }: {
    graph: GraphConfig;
    seriesData: GraphPoint[][] | undefined;
    entityStates: Record<string, any>;
    onDelete: (id: string) => void;
    loading: boolean;
    error: string | undefined;
    warning?: string | undefined;
}) => {
    const isAttributeGraph = graph.series.some(s => s.source === 'attribute');
    const hasWeatherSeries = graph.series.some(s => s.source === 'weather');
    const hasFormula = graph.series.some(s => Boolean(s.formula && s.formula.trim()));
    const periodMs = resolvePeriodMs(graph.period);
    const isHighRes = Boolean(graph.highResolution || (!isAttributeGraph && periodMs <= 30 * 60 * 1000));

    // Build series array indexed by position (supports multiple series sharing the same entity_id)
    const series = useMemo(() => {
        if (!seriesData) return [];
        return graph.series.map((s, idx) => ({
            name: s.label,
            data: seriesData[idx] || []
        }));
    }, [graph, seriesData]);

    const { hasData, minDataX, maxDataX } = useMemo(() => {
        let found = false;
        let minX = Infinity;
        let maxX = -Infinity;
        for (const s of series) {
            for (const pt of s.data) {
                found = true;
                if (pt.x < minX) minX = pt.x;
                if (pt.x > maxX) maxX = pt.x;
            }
        }
        return {
            hasData: found,
            minDataX: found ? minX : undefined,
            maxDataX: found ? maxX : undefined
        };
    }, [series]);

    const apexType: 'line' | 'bar' = graph.chartType === 'bar' ? 'bar' : 'line';

    // Build ApexCharts options
    const options = useMemo<ApexOptions>(() => {
        const hasRightAxis = graph.series.some(s => s.yAxis === 'right');
        const now = Date.now();
        const hasFuturePoints = typeof maxDataX === 'number' && maxDataX > now + 60_000;
        const useDataRange = isAttributeGraph || hasFuturePoints;

        const minTime = useDataRange && typeof minDataX === 'number'
            ? minDataX
            : now - resolvePeriodMs(graph.period);
        const maxTime = useDataRange && typeof maxDataX === 'number'
            ? maxDataX
            : now;

        const showNowMarker = (graph.showNowLine !== false) &&
            useDataRange &&
            typeof minDataX === 'number' &&
            typeof maxDataX === 'number' &&
            now >= minDataX &&
            now <= maxDataX;

        const primaryUnit = graph.series.find(s => s.unit)?.unit;
        const primaryDecimals = graph.series.find(s => typeof s.decimals === 'number')?.decimals;

        const formatAxisValue = (val: number, unit?: string, decimals?: number) => {
            if (!Number.isFinite(val)) return '';
            const formatted = typeof decimals === 'number'
                ? val.toFixed(decimals)
                : Number(val.toFixed(1)).toString();
            return unit ? `${formatted} ${unit}` : formatted;
        };

        // SOTA Dual Y-Axis support for 2, 3, 4+ series (e.g. Indoor+Outdoor °C on left, Indoor+Outdoor % on right)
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

            yaxisConfig = graph.series.map(s => {
                const isRight = s.yAxis === 'right';
                if (isRight) {
                    const showAxis = !shownRight;
                    shownRight = true;
                    return {
                        seriesName: firstRight?.label || s.label,
                        opposite: true,
                        show: showAxis,
                        title: showAxis ? { text: rightUnit || 'Rechts' } : undefined,
                        labels: {
                            formatter: (v: number) => formatAxisValue(v, rightUnit, rightDec)
                        }
                    };
                }
                const showAxis = !shownLeft;
                shownLeft = true;
                return {
                    seriesName: firstLeft?.label || s.label,
                    opposite: false,
                    show: showAxis,
                    title: showAxis ? { text: leftUnit || 'Links' } : undefined,
                    labels: {
                        formatter: (v: number) => formatAxisValue(v, leftUnit, leftDec)
                    }
                };
            });
        } else {
            yaxisConfig = {
                labels: {
                    formatter: (val: number) => formatAxisValue(val, primaryUnit, primaryDecimals)
                }
            };
        }

        const hasBothIndoorAndWeather =
            hasWeatherSeries && graph.series.some(s => s.source !== 'weather');

        return {
            chart: {
                type: apexType,
                height: 300,
                background: 'transparent',
                toolbar: { show: true, tools: { download: false, zoom: false, selection: false, zoomin: true, zoomout: true, pan: false, reset: true } },
                zoom: { enabled: false },
                animations: { enabled: false }
            },
            theme: { mode: 'dark' },
            stroke: {
                curve: graph.chartType === 'stepline' ? 'stepline' : (isHighRes ? 'straight' : 'smooth'),
                width: apexType === 'bar' ? 0 : (isHighRes ? 1.8 : 2.2),
                // Dashed lines for outdoor weather when overlaid with solid indoor HA sensors -> instant visual clarity!
                dashArray: hasBothIndoorAndWeather
                    ? graph.series.map(s => (s.source === 'weather' ? 6 : 0))
                    : 0
            },
            dataLabels: { enabled: false },
            xaxis: {
                type: 'datetime',
                labels: {
                    datetimeUTC: false,
                    ...(isHighRes ? { format: 'HH:mm:ss' } : {})
                },
                min: minTime,
                max: maxTime,
                tooltip: { enabled: false }
            },
            yaxis: yaxisConfig,
            annotations: showNowMarker
                ? {
                    xaxis: [
                        {
                            x: now,
                            borderColor: '#f59e0b',
                            strokeDashArray: 4,
                            label: {
                                text: 'Nu',
                                orientation: 'horizontal',
                                style: {
                                    color: '#111827',
                                    background: '#f59e0b',
                                    fontSize: '11px',
                                    fontWeight: 700
                                }
                            }
                        }
                    ]
                }
                : undefined,
            tooltip: {
                x: { format: isHighRes ? 'HH:mm:ss' : 'dd MMM HH:mm' },
                y: {
                    formatter: (val: number, opts?: { seriesIndex?: number }) => {
                        if (!Number.isFinite(val)) return '-';
                        const sCfg = typeof opts?.seriesIndex === 'number' ? graph.series[opts.seriesIndex] : undefined;
                        const dec = typeof sCfg?.decimals === 'number' ? sCfg.decimals : primaryDecimals;
                        const unit = sCfg?.unit || primaryUnit || '';
                        const numText = typeof dec === 'number' ? val.toFixed(dec) : Number(val.toFixed(4)).toString();
                        return unit ? `${numText} ${unit}` : numText;
                    }
                }
            },
            legend: { position: 'top' },
            colors: graph.series.map((s, i) => s.color || defaultColors[i % defaultColors.length]),
            grid: { borderColor: 'var(--border)' }
        };
    }, [graph, apexType, isAttributeGraph, hasWeatherSeries, isHighRes, minDataX, maxDataX]);

    const isWidget = graph.chartType === 'widget' && Boolean(graph.widgetHtml);
    const isGauge = graph.chartType === 'gauge';
    const subtitleBadges = [
        isWidget ? '✨ Live Custom Widget' : isGauge ? '🎯 Live Teller' : (isAttributeGraph ? 'Live' : graph.period),
        (isWidget || isGauge || isHighRes) ? '⚡ Live 1s' : null,
        hasWeatherSeries ? 'Lokaal Weer' : null,
        !isWidget && !isGauge ? `${graph.series.length} ${graph.series.length === 1 ? 'reeks' : 'reeksen'}` : null,
        hasFormula ? 'Formule' : null
    ].filter(Boolean).join(' • ');

    return (
        <div
            id={`graph-card-${graph.id}`}
            style={{
                background: 'var(--bg-card)',
                borderRadius: '16px',
                border: '1px solid var(--border)',
                padding: '16px',
                position: 'relative',
                overflow: 'hidden'
            }}
        >
            {/* Graph Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', gap: '8px' }}>
                <div style={{ minWidth: 0 }}>
                    <h3 style={{ margin: 0, fontSize: '1.1rem', overflowWrap: 'break-word' }}>{graph.title}</h3>
                    <span style={{ color: 'var(--text-secondary)', fontSize: '0.8rem' }}>
                        {subtitleBadges}
                    </span>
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

            {/* Chart / Gauge / Sandboxed Live Widget */}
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
                    <span>Loading...</span>
                </div>
            ) : error ? (
                <div style={{
                    minHeight: 240,
                    padding: '16px',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    textAlign: 'center',
                    color: 'var(--text-secondary)',
                    maxWidth: '100%',
                    overflowWrap: 'anywhere',
                    wordBreak: 'break-word'
                }}>
                    <span style={{ fontSize: '2rem', marginBottom: '8px' }}>📉</span>
                    <span style={{ maxWidth: '100%', lineHeight: 1.45, fontSize: '0.9rem' }}>{error}</span>
                    <span style={{ fontSize: '0.8rem', marginTop: '8px', opacity: 0.8 }}>
                        Vraag Butler om de exacte sensor-ID&apos;s uit Home Assistant te controleren
                    </span>
                </div>
            ) : !hasData ? (
                <div style={{ height: 300, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)', textAlign: 'center', padding: '16px' }}>
                    <span style={{ fontSize: '2rem', marginBottom: '8px' }}>📊</span>
                    <span>Geen datapunten gevonden voor deze periode</span>
                </div>
            ) : (
                <ChartErrorBoundary>
                    <Chart
                        key={`${graph.id}-${apexType}-${seriesData ? 'loaded' : 'loading'}`}
                        options={options}
                        series={series}
                        type={apexType}
                        height={300}
                    />
                </ChartErrorBoundary>
            )}
        </div>
    );
});

// Main Component
export function Graphs({ onBack }: GraphsProps) {
    const { activeConnection, entityStates, haWebSocket } = useApp();
    const [graphs, setGraphs] = useState<GraphConfig[]>(() => {
        try {
            const stored = localStorage.getItem(STORAGE_KEY);
            const parsed = stored ? JSON.parse(stored) : [];
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
            console.error('Failed to parse stored graphs:', e);
            return [];
        }
    });
    const [chartData, setChartData] = useState<Record<string, GraphPoint[][]>>({});
    const [loading, setLoading] = useState<Record<string, boolean>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [warnings, setWarnings] = useState<Record<string, string>>({});
    const [refreshNonce, setRefreshNonce] = useState(0);

    // Stay in sync when a graph is created while Graphs view is already open, and scroll smoothly to it!
    useEffect(() => {
        const handleExternalUpdate = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (Array.isArray(detail)) {
                setGraphs(detail);
                const newest = detail[detail.length - 1];
                if (newest?.id) {
                    setTimeout(() => {
                        const el = document.getElementById(`graph-card-${newest.id}`);
                        if (el) {
                            el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        } else {
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                        }
                    }, 120);
                }
            }
        };
        window.addEventListener('butler-graphs-updated', handleExternalUpdate);
        return () => window.removeEventListener('butler-graphs-updated', handleExternalUpdate);
    }, []);

    // Save graphs to localStorage when they change
    useEffect(() => {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(graphs));
        } catch { }
    }, [graphs]);

    // Fetch live HA history/attribute time-series AND/OR local Open-Meteo weather series + evaluate any AI formulas
    const fetchGraphData = useCallback(async (graph: GraphConfig, signal?: AbortSignal) => {
        if (graph.chartType === 'widget') {
            setLoading(prev => ({ ...prev, [graph.id]: false }));
            return;
        }
        const hasHASeries = graph.series.some(s => s.source !== 'weather');
        if (hasHASeries && !activeConnection) return;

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

            // Deduplicate HA fetches when multiple series share the same entity_id (e.g. raw + formula)
            const liveStatePromises = new Map<string, Promise<{ stateObj: any | null; httpStatus?: number; error?: string }>>();
            const historyPromises = new Map<string, Promise<{ points: GraphPoint[]; httpStatus?: number; error?: string }>>();

            // Batch Open-Meteo weather series sharing the same coordinates & forecast mode into ONE single HTTP request!
            const weatherBuckets = new Map<string, { lat: number; lon: number; includeForecast: boolean; metrics: Set<WeatherGraphMetric> }>();
            for (const s of graph.series) {
                if (s.source !== 'weather') continue;
                const metric = normalizeWeatherMetric(s.weather_metric || s.entity_id.split('.').pop());
                if (!metric) continue;
                const lat = typeof s.latitude === 'number' && Number.isFinite(s.latitude) ? s.latitude : fallbackCoords.lat;
                const lon = typeof s.longitude === 'number' && Number.isFinite(s.longitude) ? s.longitude : fallbackCoords.lon;
                const incFc = Boolean(s.include_forecast);
                const key = `${lat.toFixed(3)},${lon.toFixed(3)},${incFc ? 1 : 0}`;
                if (!weatherBuckets.has(key)) {
                    weatherBuckets.set(key, { lat, lon, includeForecast: incFc, metrics: new Set() });
                }
                weatherBuckets.get(key)!.metrics.add(metric);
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
                            const res = await fetchWithTimeout(url, {
                                headers: { Authorization: `Bearer ${token}` }
                            }, 15000);
                            if (res.ok) {
                                const stateObj = await res.json();
                                return { stateObj };
                            }
                            if (res.status === 404) {
                                return { stateObj: null, httpStatus: 404 };
                            }
                            if (entityStates?.[entityId]) {
                                return { stateObj: entityStates[entityId] };
                            }
                            return { stateObj: null, httpStatus: res.status };
                        } catch (e: any) {
                            if (entityStates?.[entityId]) {
                                return { stateObj: entityStates[entityId] };
                            }
                            return { stateObj: null, error: e?.message || 'netwerkfout' };
                        }
                    })());
                }
                return liveStatePromises.get(entityId)!;
            };

            const isHighRes = Boolean(graph.highResolution || periodMs <= 30 * 60 * 1000);
            const historyTimeoutMs = periodMs >= 12 * 3600 * 1000 ? 35000 : 20000;

            const fetchRecorderStatisticsFallback = async (entityId: string): Promise<GraphPoint[]> => {
                if (!haWebSocket || typeof haWebSocket.sendMessage !== 'function') return [];
                try {
                    const statPeriod = periodMs <= 48 * 3600 * 1000 ? '5minute' : 'hour';
                    const res: any = await haWebSocket.sendMessage({
                        type: 'recorder/statistics_during_period',
                        start_time: startTime.toISOString(),
                        end_time: now.toISOString(),
                        statistic_ids: [entityId],
                        period: statPeriod,
                        types: ['mean', 'state']
                    });
                    const rows: any[] = Array.isArray(res?.[entityId]) ? res[entityId] : [];
                    return rows
                        .map((row: any) => {
                            const rawStart = row?.start;
                            const ts = typeof rawStart === 'number'
                                ? (rawStart > 1e12 ? rawStart : rawStart * 1000)
                                : new Date(rawStart).getTime();
                            const val = typeof row?.mean === 'number'
                                ? row.mean
                                : (typeof row?.state === 'number' ? row.state : Number(row?.mean ?? row?.state));
                            return { x: ts, y: val };
                        })
                        .filter((pt: GraphPoint) => Number.isFinite(pt.x) && Number.isFinite(pt.y));
                } catch {
                    return [];
                }
            };

            const getHistoryPoints = (entityId: string) => {
                if (!historyPromises.has(entityId)) {
                    historyPromises.set(entityId, (async () => {
                        try {
                            const historyPath = `/api/history/period/${encodeURIComponent(startTime.toISOString())}`;
                            const url = `${buildHAUrl(historyPath, activeConnection!.api_url)}?filter_entity_id=${encodeURIComponent(entityId)}&end_time=${encodeURIComponent(now.toISOString())}&minimal_response=1&no_attributes=1`;

                            const res = await fetchWithTimeout(url, {
                                headers: { Authorization: `Bearer ${token}` }
                            }, historyTimeoutMs);

                            if (!res.ok) {
                                if (periodMs >= 6 * 3600 * 1000) {
                                    const statPts = await fetchRecorderStatisticsFallback(entityId);
                                    if (statPts.length > 0) return { points: statPts };
                                }
                                return { points: [], httpStatus: res.status };
                            }

                            const data = await res.json();
                            const history = Array.isArray(data?.[0]) ? data[0] : [];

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
                                points = await fetchRecorderStatisticsFallback(entityId);
                            }

                            // Keep 100% full 1-second resolution on short high-res graphs (up to 1500 pts);
                            // apply LTTB downsampling on long windows (e.g. 86,400 P1 points over 24h -> 480 razor-sharp pts!)
                            const maxPts = isHighRes ? 1500 : 480;
                            if (points.length > maxPts) {
                                points = downsampleLTTB(points, maxPts);
                            }

                            return { points };
                        } catch (e: any) {
                            if (periodMs >= 6 * 3600 * 1000) {
                                const statPts = await fetchRecorderStatisticsFallback(entityId);
                                if (statPts.length > 0) return { points: statPts };
                            }
                            return { points: [], error: e?.message || 'netwerkfout' };
                        }
                    })());
                }
                return historyPromises.get(entityId)!;
            };

            const allSeriesPoints: GraphPoint[][] = new Array(graph.series.length).fill([]);
            let hasAnyData = false;
            const missingEntities: string[] = [];
            const formulaErrors: string[] = [];
            const networkFailedEntities: string[] = [];
            let lastFetchError = '';

            await Promise.all(graph.series.map(async (s, idx) => {
                if (signal?.aborted) return;
                try {
                    let rawPoints: GraphPoint[] = [];

                    if (s.source === 'weather') {
                        const metric = normalizeWeatherMetric(s.weather_metric || s.entity_id.split('.').pop());
                        if (!metric) {
                            networkFailedEntities.push(s.label || s.entity_id);
                            lastFetchError = `Onbekende weermetiek: ${s.weather_metric || s.entity_id}`;
                            allSeriesPoints[idx] = [];
                            return;
                        }
                        const lat = typeof s.latitude === 'number' && Number.isFinite(s.latitude) ? s.latitude : fallbackCoords.lat;
                        const lon = typeof s.longitude === 'number' && Number.isFinite(s.longitude) ? s.longitude : fallbackCoords.lon;
                        const incFc = Boolean(s.include_forecast);
                        const key = `${lat.toFixed(3)},${lon.toFixed(3)},${incFc ? 1 : 0}`;
                        const res = await weatherBatchPromises.get(key);
                        if (signal?.aborted) return;
                        if (res?.error) {
                            lastFetchError = res.error;
                            networkFailedEntities.push(s.label || WEATHER_GRAPH_METRICS[metric].defaultLabel);
                            allSeriesPoints[idx] = [];
                            return;
                        }
                        rawPoints = res?.seriesByMetric?.[metric] || [];
                    } else {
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
                                extendLastStep: graph.chartType === 'stepline'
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
                    } else if (s.source !== 'weather') {
                        const existsInHA = !hasKnownEntityMap || Boolean(entityStates[s.entity_id]);
                        if (!existsInHA && !missingEntities.includes(s.entity_id)) {
                            missingEntities.push(s.entity_id);
                        }
                    }
                } catch (e: any) {
                    if (signal?.aborted || e?.name === 'AbortError') return;
                    lastFetchError = e?.message || 'netwerkfout';
                    networkFailedEntities.push(s.label || s.entity_id);
                    allSeriesPoints[idx] = [];
                }
            }));

            if (signal?.aborted) return;
            setChartData(prev => ({ ...prev, [graph.id]: allSeriesPoints }));

            if (!hasAnyData) {
                let msg = 'Geen numerieke data beschikbaar voor deze periode';
                if (formulaErrors.length > 0) {
                    msg = `Formulefout: ${formulaErrors.join('; ')}`;
                } else if (missingEntities.length > 0) {
                    msg = `Sensoren bestaan niet in Home Assistant: ${missingEntities.join(', ')}`;
                } else if (networkFailedEntities.length > 0) {
                    msg = `Kon grafiekdata niet ophalen (${lastFetchError || 'verbindingsfout'})`;
                }
                setErrors(prev => ({ ...prev, [graph.id]: msg }));
            } else {
                const warnParts: string[] = [];
                if (missingEntities.length > 0) {
                    warnParts.push(`Niet gevonden in HA: ${missingEntities.join(', ')}`);
                }
                if (formulaErrors.length > 0) {
                    warnParts.push(`Formulefout: ${formulaErrors.join('; ')}`);
                }
                if (networkFailedEntities.length > 0) {
                    warnParts.push(`Kon deels niet laden: ${networkFailedEntities.join(', ')}`);
                }
                if (warnParts.length > 0) {
                    setWarnings(prev => ({ ...prev, [graph.id]: warnParts.join(' • ') }));
                }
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

    const graphSignature = graphs
        .map(g => `${g.id}:${g.period}:${g.highResolution ? 1 : 0}:${g.chartType || 'line'}:${(g.series || []).map(s => `${s.entity_id}@${s.source || 'history'}:${s.weather_metric || ''}:${s.latitude ?? ''},${s.longitude ?? ''}:${s.include_forecast ? 1 : 0}:${(s.attribute_paths || []).join('+')}:${s.formula || ''}`).join(',')}`)
        .join('|');

    // Live 1-second WebSocket point streaming for high-resolution graphs (e.g. 15m P1-meter!)
    const liveHighResVersion = useMemo(() => {
        const ids = new Set<string>();
        for (const g of graphs) {
            const pMs = resolvePeriodMs(g.period);
            if (!g.highResolution && pMs > 30 * 60 * 1000) continue;
            for (const s of g.series || []) {
                if ((s.source || 'history') === 'history' && s.entity_id) {
                    ids.add(s.entity_id);
                }
            }
        }
        return Array.from(ids)
            .sort()
            .map(id => `${id}=${entityStates?.[id]?.last_updated || ''}:${entityStates?.[id]?.state || ''}`)
            .join('|');
    }, [graphs, entityStates]);

    useEffect(() => {
        if (!liveHighResVersion) return;
        const nowMs = Date.now();
        setChartData(prev => {
            let changed = false;
            const next = { ...prev };
            for (const g of graphs) {
                const pMs = resolvePeriodMs(g.period);
                if (!g.highResolution && pMs > 30 * 60 * 1000) continue;
                const existingSeries = prev[g.id];
                if (!existingSeries) continue;

                const cutoff = nowMs - pMs;
                let graphChanged = false;
                const updatedSeries = existingSeries.map((pts, idx) => {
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
                    next[g.id] = updatedSeries;
                    changed = true;
                }
            }
            return changed ? next : prev;
        });
    }, [liveHighResVersion, graphs, entityStates]);

    // Automatically re-render live attribute-based graphs whenever HA pushes an updated state over WebSocket
    const liveAttributeVersion = useMemo(() => {
        const attrIds = new Set<string>();
        for (const g of graphs) {
            for (const s of g.series || []) {
                if (s.source === 'attribute' && s.entity_id) {
                    attrIds.add(s.entity_id);
                }
            }
        }
        return Array.from(attrIds)
            .sort()
            .map(id => `${id}=${entityStates?.[id]?.last_updated || ''}`)
            .join('|');
    }, [graphs, entityStates]);

    useEffect(() => {
        const controller = new AbortController();
        graphs.forEach(g => fetchGraphData(g, controller.signal));
        return () => controller.abort();
    }, [graphSignature, activeConnection?.id, activeConnection?.api_url, liveAttributeVersion, refreshNonce]);

    const deleteGraph = (id: string) => {
        setGraphs(prev => prev.filter(g => g.id !== id));
    };

    return (
        <div style={{ padding: '16px', minHeight: '100vh', background: 'var(--bg-primary)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '16px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                    <button
                        onClick={onBack}
                        style={{
                            background: 'var(--bg-card)',
                            border: '1px solid var(--border)',
                            borderRadius: '8px',
                            padding: '8px 12px',
                            color: 'var(--text-primary)',
                            cursor: 'pointer'
                        }}
                    >
                        ← Terug
                    </button>
                    <h1 style={{ margin: 0, fontSize: '1.5rem' }}>📊 Grafieken</h1>
                    <span style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                        ({graphs.length}/{MAX_GRAPHS})
                    </span>
                </div>
                {graphs.length > 0 && (
                    <button
                        onClick={() => setRefreshNonce(n => n + 1)}
                        title="Vernieuw live data"
                        style={{
                            background: 'var(--bg-card)',
                            border: '1px solid var(--border)',
                            borderRadius: '8px',
                            padding: '8px 12px',
                            color: 'var(--text-primary)',
                            cursor: 'pointer'
                        }}
                    >
                        ↻
                    </button>
                )}
            </div>

            {graphs.length === 0 && (
                <div style={{
                    textAlign: 'center',
                    padding: '48px 24px',
                    background: 'var(--bg-card)',
                    borderRadius: '16px',
                    border: '1px solid var(--border)'
                }}>
                    <div style={{ fontSize: '3rem', marginBottom: '16px' }}>📈</div>
                    <h2 style={{ margin: '0 0 8px 0' }}>Nog geen grafieken</h2>
                    <p style={{ color: 'var(--text-secondary)', margin: 0 }}>
                        Vraag Butler om een grafiek te maken, bv.<br />
                        <em>"Toon een grafiek van de woonkamertemperatuur van de laatste 24 uur"</em>
                    </p>
                </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                {graphs.map(graph => (
                    <GraphCard
                        key={graph.id}
                        graph={graph}
                        seriesData={chartData[graph.id]}
                        entityStates={entityStates}
                        onDelete={deleteGraph}
                        loading={!!loading[graph.id]}
                        error={errors[graph.id]}
                        warning={warnings[graph.id]}
                    />
                ))}
                <div style={{
                    marginTop: '24px',
                    background: 'var(--bg-card)',
                    borderRadius: '16px',
                    border: '1px solid var(--border)',
                    height: '400px',
                    display: 'flex',
                    flexDirection: 'column',
                    overflow: 'hidden',
                    boxShadow: 'var(--shadow-lg)'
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

// Export helper to add graphs from outside (e.g., from App.tsx action handler)
export function addGraph(
    config: Omit<GraphConfig, 'id' | 'createdAt'>,
    setGraphs: React.Dispatch<React.SetStateAction<GraphConfig[]>>
) {
    const newGraph: GraphConfig = {
        ...config,
        id: `graph_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        createdAt: Date.now()
    };

    setGraphs(prev => {
        // Remove oldest if at max
        const updated = prev.length >= MAX_GRAPHS
            ? [...prev.slice(1), newGraph]
            : [...prev, newGraph];

        // Save to localStorage immediately
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
        return updated;
    });
}
