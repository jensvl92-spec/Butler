/**
 * SOTA Sandboxed Generative Live Widget Runtime (`liveWidgetSandbox.ts`)
 *
 * Allows Butler AI to design and build ANY custom live-updating HTML/SVG/CSS/JS
 * visual widget on its own (radial kW gauges, 3-phase power meters, solar flow diagrams,
 * live KPI cockpits, custom dials, etc.) bound to real Home Assistant entities at 1s resolution.
 *
 * SECURITY GUARANTEES:
 * 1. Rendered inside `<iframe sandbox="allow-scripts">` (NO allow-same-origin, NO top-nav,
 *    NO cookies/localStorage/tokens access).
 * 2. Enforces strict zero-network Content-Security-Policy (`default-src 'none'`; inline CSS/JS + data: images only)
 *    so generated widget code CANNOT make external network calls or exfiltrate sensor data.
 * 3. Host pushes ONLY the explicitly bound HA entities into the iframe via `postMessage`.
 */

export interface LiveWidgetEntitySnapshot {
    entity_id: string;
    state: string;
    numeric: number | null;
    unit: string;
    friendly_name: string;
    attributes: Record<string, any>;
    last_updated: string;
}

export interface LiveWidgetPayload {
    type: 'butler_ha_update';
    timestamp: number;
    entities: Record<string, LiveWidgetEntitySnapshot>;
}

const DISALLOWED_PATTERNS: Array<{ re: RegExp; reason: string }> = [
    { re: /<meta[^>]+http-equiv\s*=\s*["']?refresh/i, reason: 'meta refresh is niet toegestaan' },
    { re: /<iframe\b/i, reason: 'geneste iframes zijn niet toegestaan' },
    { re: /\bdocument\.cookie\b/i, reason: 'cookie-toegang is niet toegestaan' },
    { re: /\bwindow\.top\b|\bwindow\.parent\.location\b/i, reason: 'parent navigatie is niet toegestaan' },
    { re: /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b/i, reason: 'externe netwerkcalls vanuit widgets zijn geblokkeerd; gebruik window.onButlerData()' }
];

export function validateLiveWidgetHtml(html: string): { valid: boolean; error?: string } {
    const trimmed = (html || '').trim();
    if (!trimmed) return { valid: false, error: 'Widget HTML mag niet leeg zijn.' };
    if (trimmed.length > 60000) return { valid: false, error: 'Widget HTML is te groot (max 60 KB).' };
    for (const rule of DISALLOWED_PATTERNS) {
        if (rule.re.test(trimmed)) {
            return { valid: false, error: `Ongeldige widget-code: ${rule.reason}.` };
        }
    }
    return { valid: true };
}

/**
 * Wraps Butler-generated widget markup into a self-contained, strict-CSP HTML document
 * with the live `window.onButlerData(cb)`, `window.BUTLER_ENTITIES`, and static `window.BUTLER_DATA` bridge.
 */
export function buildSandboxedWidgetSrcDoc(
    widgetHtml: string,
    initialEntities: Record<string, LiveWidgetEntitySnapshot>,
    initialDataset?: any
): string {
    const safeInitialJson = JSON.stringify(initialEntities || {})
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026');

    const safeDatasetJson = JSON.stringify(initialDataset === undefined ? null : initialDataset)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026');

    const csp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:;";

    return `<!DOCTYPE html>
<html lang="nl">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: transparent;
    color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  #butler-widget-root {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
  }
</style>
<script>
  (function() {
    var listeners = [];
    window.BUTLER_ENTITIES = ${safeInitialJson};
    window.BUTLER_DATA = ${safeDatasetJson};
    window.BUTLER_LAST_TS = Date.now();
    window.onButlerData = function(fn) {
      if (typeof fn !== 'function') return;
      listeners.push(fn);
      try { fn(window.BUTLER_ENTITIES, { timestamp: window.BUTLER_LAST_TS, initial: true, data: window.BUTLER_DATA }); } catch (e) {}
    };
    window.addEventListener('message', function(ev) {
      var d = ev && ev.data;
      if (!d || d.type !== 'butler_ha_update' || !d.entities) return;
      window.BUTLER_ENTITIES = d.entities;
      window.BUTLER_LAST_TS = d.timestamp || Date.now();
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](d.entities, { timestamp: window.BUTLER_LAST_TS, initial: false, data: window.BUTLER_DATA }); } catch (e) {}
      }
    });
  })();
</script>
</head>
<body>
<div id="butler-widget-root">
${widgetHtml}
</div>
</body>
</html>`;
}

export function buildEntitySnapshotMap(
    entityIds: string[],
    entityStates: Record<string, any> | undefined
): Record<string, LiveWidgetEntitySnapshot> {
    const out: Record<string, LiveWidgetEntitySnapshot> = {};
    for (const eid of entityIds) {
        const st = entityStates?.[eid];
        const rawState = st?.state !== undefined ? String(st.state) : 'unknown';
        const num = Number(rawState.trim());
        // Pass safe subset of scalar attributes (avoid shipping massive multi-MB raw arrays every 1s)
        const rawAttrs = st?.attributes || {};
        const slimAttrs: Record<string, any> = {};
        for (const [k, v] of Object.entries(rawAttrs)) {
            if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
                slimAttrs[k] = v;
            }
        }
        out[eid] = {
            entity_id: eid,
            state: rawState,
            numeric: Number.isFinite(num) ? num : null,
            unit: typeof rawAttrs.unit_of_measurement === 'string' ? rawAttrs.unit_of_measurement : '',
            friendly_name: typeof rawAttrs.friendly_name === 'string' ? rawAttrs.friendly_name : eid,
            attributes: slimAttrs,
            last_updated: st?.last_updated || st?.last_changed || new Date().toISOString()
        };
    }
    return out;
}
