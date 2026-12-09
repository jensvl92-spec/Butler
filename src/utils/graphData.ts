/**
 * Generic, declarative graph data engine:
 * - Period duration parser (1h, 6h, 24h, 48h, 7d, 30d, etc.)
 * - Safe, zero-eval recursive-descent math expression parser & evaluator
 *   (supports x, hour, minute, day, is_weekend, month, arithmetic, comparisons,
 *    boolean logic, ternary ? :, and safe math helpers min/max/abs/round/floor/ceil/clamp)
 * - Generic Home Assistant attribute time-series extractor
 *   (works with any HA integration: object arrays, timestamp->value maps,
 *    or plain numeric arrays such as today/tomorrow without any provider hardcoding)
 */

export interface GraphPoint {
    x: number;
    y: number;
}

export interface FormulaVariables {
    x: number;
    hour: number;
    minute: number;
    day: number;
    is_weekend: number;
    month: number;
    [key: string]: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const DEFAULT_PERIOD_MS = DAY_MS;

const periodToMs: Record<string, number> = {
    '1h': 1 * HOUR_MS,
    '6h': 6 * HOUR_MS,
    '12h': 12 * HOUR_MS,
    '24h': 24 * HOUR_MS,
    '48h': 48 * HOUR_MS,
    '1d': 1 * DAY_MS,
    '2d': 2 * DAY_MS,
    '3d': 3 * DAY_MS,
    '7d': 7 * DAY_MS,
    '10d': 10 * DAY_MS,
    '14d': 14 * DAY_MS,
    '30d': 30 * DAY_MS,
};

export function resolvePeriodMs(period?: string): number {
    if (!period) return DEFAULT_PERIOD_MS;
    const key = period.trim().toLowerCase();
    if (periodToMs[key]) return periodToMs[key];
    const match = key.match(/^(\d+)\s*([hd])$/);
    if (match) {
        const amount = Number(match[1]);
        if (Number.isFinite(amount) && amount > 0) {
            return amount * (match[2] === 'h' ? HOUR_MS : DAY_MS);
        }
    }
    return DEFAULT_PERIOD_MS;
}

// ============================================================================
// 1. Safe Recursive-Descent Formula Parser (Zero eval / Zero Function())
// ============================================================================

type TokenType = 'number' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma' | 'question' | 'colon' | 'eof';

interface Token {
    type: TokenType;
    value: string;
}

const MAX_FORMULA_LENGTH = 500;
const MAX_PARSE_DEPTH = 40;

const ALLOWED_VARIABLES = new Set([
    'x', 'hour', 'minute', 'day', 'is_weekend', 'month', 'true', 'false', 'pi'
]);

const ALLOWED_FUNCTIONS: Record<string, (...args: number[]) => number> = {
    min: (...args) => (args.length > 0 ? Math.min(...args) : NaN),
    max: (...args) => (args.length > 0 ? Math.max(...args) : NaN),
    abs: (a) => Math.abs(a),
    floor: (a) => Math.floor(a),
    ceil: (a) => Math.ceil(a),
    round: (a, decimals = 0) => {
        if (!Number.isFinite(a)) return NaN;
        const d = Number.isFinite(decimals) ? Math.max(0, Math.min(8, Math.trunc(decimals))) : 0;
        const factor = Math.pow(10, d);
        return Math.round(a * factor) / factor;
    },
    clamp: (v, lo, hi) => Math.min(hi, Math.max(lo, v)),
};

function tokenize(expr: string): Token[] {
    if (expr.length > MAX_FORMULA_LENGTH) {
        throw new Error(`Formule is te lang (max ${MAX_FORMULA_LENGTH} tekens).`);
    }
    const tokens: Token[] = [];
    let i = 0;

    while (i < expr.length) {
        const ch = expr[i];
        if (/\s/.test(ch)) {
            i++;
            continue;
        }

        // Numbers (including decimal .5 or 0.115)
        if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < expr.length && /[0-9]/.test(expr[i + 1]))) {
            let numStr = '';
            let seenDot = false;
            while (i < expr.length && (/[0-9]/.test(expr[i]) || (!seenDot && expr[i] === '.'))) {
                if (expr[i] === '.') seenDot = true;
                numStr += expr[i++];
            }
            tokens.push({ type: 'number', value: numStr });
            continue;
        }

        // Identifiers (variables / functions)
        if (/[a-zA-Z_]/.test(ch)) {
            let id = '';
            while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i])) {
                id += expr[i++];
            }
            tokens.push({ type: 'ident', value: id });
            continue;
        }

        // Two-character operators
        const two = expr.slice(i, i + 2);
        if (['<=', '>=', '==', '!=', '&&', '||', '**'].includes(two)) {
            tokens.push({ type: 'op', value: two });
            i += 2;
            continue;
        }

        // Single-character punctuation & operators
        if (ch === '(') { tokens.push({ type: 'lparen', value: ch }); i++; continue; }
        if (ch === ')') { tokens.push({ type: 'rparen', value: ch }); i++; continue; }
        if (ch === ',') { tokens.push({ type: 'comma', value: ch }); i++; continue; }
        if (ch === '?') { tokens.push({ type: 'question', value: ch }); i++; continue; }
        if (ch === ':') { tokens.push({ type: 'colon', value: ch }); i++; continue; }
        if (['+', '-', '*', '/', '%', '^', '<', '>', '!'].includes(ch)) {
            tokens.push({ type: 'op', value: ch });
            i++;
            continue;
        }

        throw new Error(`Onbekend teken "${ch}" in formule op positie ${i + 1}.`);
    }

    tokens.push({ type: 'eof', value: '' });
    return tokens;
}

class FormulaParser {
    private tokens: Token[];
    private pos = 0;
    private vars: FormulaVariables;
    private depth = 0;

    constructor(tokens: Token[], vars: FormulaVariables) {
        this.tokens = tokens;
        this.vars = vars;
    }

    private peek(): Token {
        return this.tokens[this.pos] || { type: 'eof', value: '' };
    }

    private consume(): Token {
        return this.tokens[this.pos++] || { type: 'eof', value: '' };
    }

    private enter() {
        this.depth++;
        if (this.depth > MAX_PARSE_DEPTH) {
            throw new Error('Formule is te diep genest.');
        }
    }

    private leave() {
        this.depth--;
    }

    public parse(): number {
        const result = this.parseTernary();
        if (this.peek().type !== 'eof') {
            throw new Error(`Onverwacht token "${this.peek().value}" in formule.`);
        }
        return result;
    }

    private parseTernary(): number {
        this.enter();
        try {
            const cond = this.parseOr();
            if (this.peek().type === 'question') {
                this.consume();
                const whenTrue = this.parseTernary();
                if (this.peek().type !== 'colon') {
                    throw new Error('Verwacht ":" in ternaire expressie (? :).');
                }
                this.consume();
                const whenFalse = this.parseTernary();
                return cond ? whenTrue : whenFalse;
            }
            return cond;
        } finally {
            this.leave();
        }
    }

    private parseOr(): number {
        let left = this.parseAnd();
        while (this.peek().type === 'op' && this.peek().value === '||') {
            this.consume();
            const right = this.parseAnd();
            left = (left !== 0 || right !== 0) ? 1 : 0;
        }
        return left;
    }

    private parseAnd(): number {
        let left = this.parseEquality();
        while (this.peek().type === 'op' && this.peek().value === '&&') {
            this.consume();
            const right = this.parseEquality();
            left = (left !== 0 && right !== 0) ? 1 : 0;
        }
        return left;
    }

    private parseEquality(): number {
        let left = this.parseComparison();
        while (this.peek().type === 'op' && (this.peek().value === '==' || this.peek().value === '!=')) {
            const op = this.consume().value;
            const right = this.parseComparison();
            left = op === '==' ? (left === right ? 1 : 0) : (left !== right ? 1 : 0);
        }
        return left;
    }

    private parseComparison(): number {
        let left = this.parseAdditive();
        while (this.peek().type === 'op' && ['<', '<=', '>', '>='].includes(this.peek().value)) {
            const op = this.consume().value;
            const right = this.parseAdditive();
            if (op === '<') left = left < right ? 1 : 0;
            else if (op === '<=') left = left <= right ? 1 : 0;
            else if (op === '>') left = left > right ? 1 : 0;
            else left = left >= right ? 1 : 0;
        }
        return left;
    }

    private parseAdditive(): number {
        let left = this.parseMultiplicative();
        while (this.peek().type === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
            const op = this.consume().value;
            const right = this.parseMultiplicative();
            left = op === '+' ? left + right : left - right;
        }
        return left;
    }

    private parseMultiplicative(): number {
        let left = this.parsePower();
        while (this.peek().type === 'op' && (this.peek().value === '*' || this.peek().value === '/' || this.peek().value === '%')) {
            const op = this.consume().value;
            const right = this.parsePower();
            if (op === '*') left = left * right;
            else if (op === '/') left = right === 0 ? NaN : left / right;
            else left = right === 0 ? NaN : left % right;
        }
        return left;
    }

    private parsePower(): number {
        const base = this.parseUnary();
        if (this.peek().type === 'op' && (this.peek().value === '^' || this.peek().value === '**')) {
            this.consume();
            const exp = this.parsePower();
            return Math.pow(base, exp);
        }
        return base;
    }

    private parseUnary(): number {
        if (this.peek().type === 'op' && ['+', '-', '!'].includes(this.peek().value)) {
            const op = this.consume().value;
            const val = this.parseUnary();
            if (op === '+') return +val;
            if (op === '-') return -val;
            return val === 0 ? 1 : 0;
        }
        return this.parsePrimary();
    }

    private parsePrimary(): number {
        const tok = this.peek();

        if (tok.type === 'number') {
            this.consume();
            return Number(tok.value);
        }

        if (tok.type === 'ident') {
            this.consume();
            const name = tok.value.toLowerCase();

            // Function call
            if (this.peek().type === 'lparen') {
                const fn = ALLOWED_FUNCTIONS[name];
                if (!fn) {
                    throw new Error(`Onbekende functie "${tok.value}" in formule.`);
                }
                this.consume(); // '('
                const args: number[] = [];
                if (this.peek().type !== 'rparen') {
                    args.push(this.parseTernary());
                    while (this.peek().type === 'comma') {
                        this.consume();
                        args.push(this.parseTernary());
                    }
                }
                if (this.peek().type !== 'rparen') {
                    throw new Error(`Verwacht ")" na argumenten van ${tok.value}().`);
                }
                this.consume(); // ')'
                return fn(...args);
            }

            if (name === 'true') return 1;
            if (name === 'false') return 0;
            if (name === 'pi') return Math.PI;
            if (name in this.vars) return this.vars[name];
            if (ALLOWED_VARIABLES.has(name)) return 0;

            throw new Error(`Onbekende variabele "${tok.value}" in formule. Gebruik x, hour, minute, day, is_weekend of month.`);
        }

        if (tok.type === 'lparen') {
            this.consume();
            const val = this.parseTernary();
            if (this.peek().type !== 'rparen') {
                throw new Error('Ontbrekend sluitend haakje ")" in formule.');
            }
            this.consume();
            return val;
        }

        throw new Error(`Onverwacht token "${tok.value || 'einde'}" in formule.`);
    }
}

export function buildFormulaVars(timestampMs: number, value: number): FormulaVariables {
    const d = new Date(timestampMs);
    const day = d.getDay(); // 0 = Sunday, 6 = Saturday
    return {
        x: value,
        hour: d.getHours(),
        minute: d.getMinutes(),
        day,
        is_weekend: day === 0 || day === 6 ? 1 : 0,
        month: d.getMonth() + 1,
    };
}

export function evaluateFormula(formula: string, vars: FormulaVariables): number {
    const trimmed = (formula || '').trim();
    if (!trimmed) return vars.x;
    const tokens = tokenize(trimmed);
    const parser = new FormulaParser(tokens, vars);
    return parser.parse();
}

export function validateFormula(formula: string): { valid: boolean; error?: string } {
    const trimmed = (formula || '').trim();
    if (!trimmed) return { valid: true };
    try {
        const sampleVars: FormulaVariables = {
            x: 0.25,
            hour: 12,
            minute: 0,
            day: 1,
            is_weekend: 0,
            month: 6,
        };
        const out = evaluateFormula(trimmed, sampleVars);
        if (!Number.isFinite(out)) {
            return { valid: false, error: 'Formule levert geen geldig eindig getal op (NaN/Infinity).' };
        }
        return { valid: true };
    } catch (e: any) {
        return { valid: false, error: e?.message || 'Ongeldige formule-syntaxis.' };
    }
}

export function applyFormulaToPoints(
    points: GraphPoint[],
    formula?: string,
    decimals?: number
): GraphPoint[] {
    const trimmed = (formula || '').trim();
    const hasDecimals = typeof decimals === 'number' && Number.isFinite(decimals) && decimals >= 0 && decimals <= 8;
    const factor = hasDecimals ? Math.pow(10, Math.trunc(decimals!)) : 0;

    let tokens: Token[] | null = null;
    if (trimmed) {
        tokens = tokenize(trimmed);
    }

    const result: GraphPoint[] = [];
    for (const pt of points) {
        let y = pt.y;
        if (tokens) {
            const parser = new FormulaParser(tokens, buildFormulaVars(pt.x, pt.y));
            y = parser.parse();
        }
        if (!Number.isFinite(y)) continue;
        if (hasDecimals) {
            y = Math.round(y * factor) / factor;
        }
        result.push({ x: pt.x, y });
    }
    return result;
}

// ============================================================================
// 2. Generic Home Assistant Attribute Time-Series Extractor
// ============================================================================

const COMMON_TIME_KEYS = [
    'from', 'start', 'startsAt', 'readingDate', 'datetime',
    'timestamp', 'time', 'date', 'period_start', 'begin'
];

const COMMON_END_KEYS = [
    'till', 'until', 'end', 'endsAt', 'period_end', 'to'
];

const COMMON_VALUE_KEYS = [
    'price', 'value', 'total', 'state', 'amount',
    'temperature', 'pv_estimate', 'power', 'energy'
];

const AUTO_DISCOVERY_ATTR_PAIRS: string[][] = [
    ['prices'],
    ['raw_today', 'raw_tomorrow'],
    ['today', 'tomorrow'],
    ['forecast'],
    ['detailedHourly'],
    ['detailedForecast'],
    ['hourly'],
    ['data'],
];

function parseNumeric(raw: any): number {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
    if (typeof raw === 'string') {
        const s = raw.trim();
        if (!s) return NaN;
        const n = Number(s);
        return Number.isFinite(n) ? n : NaN;
    }
    return NaN;
}

function parseTimestamp(raw: any): number {
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw)) return NaN;
        // Unix seconds vs milliseconds
        return raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : NaN;
    }
    if (typeof raw === 'string') {
        const s = raw.trim();
        if (!s) return NaN;
        const t = Date.parse(s);
        return Number.isFinite(t) ? t : NaN;
    }
    return NaN;
}

function getValueAtPath(obj: Record<string, any> | undefined, path: string): any {
    if (!obj || typeof obj !== 'object') return undefined;
    if (path in obj) return obj[path];
    const parts = path.split('.').filter(Boolean);
    let cur: any = obj;
    for (const part of parts) {
        if (cur && typeof cur === 'object' && part in cur) {
            cur = cur[part];
        } else {
            return undefined;
        }
    }
    return cur;
}

export interface AttributeExtractionOptions {
    attributePaths?: string[];
    timeKey?: string;
    valueKey?: string;
    extendLastStep?: boolean;
}

export interface AttributeExtractionResult {
    points: GraphPoint[];
    usedPaths: string[];
    hasFuturePoints: boolean;
}

function extractFromSingleAttribute(
    rawVal: any,
    attrPath: string,
    timeKey?: string,
    valueKey?: string
): { points: GraphPoint[]; lastEndMs?: number } {
    const points: GraphPoint[] = [];
    let lastEndMs: number | undefined;

    if (rawVal === undefined || rawVal === null) {
        return { points };
    }

    // Case A: Array
    if (Array.isArray(rawVal)) {
        if (rawVal.length === 0) return { points };

        // Case A1: Array of plain numbers (e.g. today: [0.21, 0.19, ...], tomorrow: [...])
        const allPlainNumbers = rawVal.every(item => typeof item === 'number' || (typeof item === 'string' && Number.isFinite(parseNumeric(item))));
        if (allPlainNumbers) {
            const isTomorrow = /tomorrow|morgen/i.test(attrPath);
            const midnight = new Date();
            midnight.setHours(0, 0, 0, 0);
            if (isTomorrow) midnight.setDate(midnight.getDate() + 1);
            const stepMs = Math.round(DAY_MS / rawVal.length);

            rawVal.forEach((item, idx) => {
                const y = parseNumeric(item);
                if (Number.isFinite(y)) {
                    const x = midnight.getTime() + idx * stepMs;
                    points.push({ x, y });
                    lastEndMs = x + stepMs;
                }
            });
            return { points, lastEndMs };
        }

        // Case A2: Array of objects (e.g. [{ from, till, price }], [{ start, end, value }], [{ datetime, temperature }])
        for (const item of rawVal) {
            if (!item || typeof item !== 'object') continue;

            // Find timestamp
            let x = NaN;
            if (timeKey && timeKey in item) {
                x = parseTimestamp(item[timeKey]);
            } else {
                for (const k of COMMON_TIME_KEYS) {
                    if (k in item) {
                        x = parseTimestamp(item[k]);
                        if (Number.isFinite(x)) break;
                    }
                }
            }
            if (!Number.isFinite(x)) continue;

            // Find numeric value
            let y = NaN;
            if (valueKey && valueKey in item) {
                y = parseNumeric(item[valueKey]);
            } else {
                for (const k of COMMON_VALUE_KEYS) {
                    if (k in item) {
                        y = parseNumeric(item[k]);
                        if (Number.isFinite(y)) break;
                    }
                }
                if (!Number.isFinite(y)) {
                    // Fallback: if object has numeric non-time fields, pick the first one
                    for (const [k, v] of Object.entries(item)) {
                        if (COMMON_TIME_KEYS.includes(k) || COMMON_END_KEYS.includes(k)) continue;
                        const candidate = parseNumeric(v);
                        if (Number.isFinite(candidate)) {
                            y = candidate;
                            break;
                        }
                    }
                }
            }
            if (!Number.isFinite(y)) continue;

            points.push({ x, y });

            // Track end timestamp of slot for clean stepline closing
            for (const ek of COMMON_END_KEYS) {
                if (ek in item) {
                    const endTs = parseTimestamp(item[ek]);
                    if (Number.isFinite(endTs) && endTs > x) {
                        lastEndMs = endTs;
                        break;
                    }
                }
            }
        }
        return { points, lastEndMs };
    }

    // Case B: Plain object mapping ISO timestamp strings -> number or nested object
    if (typeof rawVal === 'object') {
        for (const [key, val] of Object.entries(rawVal)) {
            const x = parseTimestamp(key);
            if (!Number.isFinite(x)) continue;

            let y = parseNumeric(val);
            if (!Number.isFinite(y) && val && typeof val === 'object') {
                if (valueKey && valueKey in val) {
                    y = parseNumeric((val as any)[valueKey]);
                } else {
                    for (const k of COMMON_VALUE_KEYS) {
                        if (k in val) {
                            y = parseNumeric((val as any)[k]);
                            if (Number.isFinite(y)) break;
                        }
                    }
                }
            }
            if (Number.isFinite(y)) {
                points.push({ x, y });
            }
        }
        return { points };
    }

    return { points };
}

export function extractAttributeTimeSeries(
    attributes: Record<string, any> | undefined,
    options: AttributeExtractionOptions = {}
): AttributeExtractionResult {
    if (!attributes || typeof attributes !== 'object') {
        return { points: [], usedPaths: [], hasFuturePoints: false };
    }

    const explicitPaths = Array.isArray(options.attributePaths)
        ? options.attributePaths.map(p => String(p || '').trim()).filter(Boolean)
        : [];

    const pathGroupsToTry: string[][] = explicitPaths.length > 0
        ? [explicitPaths]
        : [
            ...AUTO_DISCOVERY_ATTR_PAIRS,
            // Final fallback: any array/object attribute on the entity
            ...Object.keys(attributes)
                .filter(k => {
                    const v = attributes[k];
                    return Array.isArray(v) || (v && typeof v === 'object');
                })
                .map(k => [k])
        ];

    for (const paths of pathGroupsToTry) {
        const byTimestamp = new Map<number, number>();
        const usedPaths: string[] = [];
        let maxEndMs: number | undefined;

        for (const p of paths) {
            const rawVal = getValueAtPath(attributes, p);
            if (rawVal === undefined || rawVal === null) continue;
            const extracted = extractFromSingleAttribute(rawVal, p, options.timeKey, options.valueKey);
            if (extracted.points.length > 0) {
                usedPaths.push(p);
                for (const pt of extracted.points) {
                    byTimestamp.set(pt.x, pt.y);
                }
                if (extracted.lastEndMs !== undefined && (maxEndMs === undefined || extracted.lastEndMs > maxEndMs)) {
                    maxEndMs = extracted.lastEndMs;
                }
            }
        }

        if (byTimestamp.size > 0) {
            const sorted = Array.from(byTimestamp.entries())
                .sort((a, b) => a[0] - b[0])
                .map(([x, y]) => ({ x, y }));

            if (options.extendLastStep && sorted.length > 0) {
                const last = sorted[sorted.length - 1];
                let endMs = maxEndMs;
                if (endMs === undefined && sorted.length >= 2) {
                    const prevStep = last.x - sorted[sorted.length - 2].x;
                    if (prevStep > 0 && prevStep <= DAY_MS) {
                        endMs = last.x + prevStep;
                    }
                }
                if (endMs !== undefined && endMs > last.x) {
                    sorted.push({ x: endMs, y: last.y });
                }
            }

            const now = Date.now();
            const hasFuturePoints = sorted.some(pt => pt.x > now + 60_000);
            return { points: sorted, usedPaths, hasFuturePoints };
        }
    }

    return { points: [], usedPaths: [], hasFuturePoints: false };
}

/**
 * Inspects an entity's attributes and returns a summary of attribute keys
 * that contain extractable time-series data (helpful for LLM discovery).
 */
export function listTimeSeriesAttributeKeys(attributes: Record<string, any> | undefined): string[] {
    if (!attributes || typeof attributes !== 'object') return [];
    const keys: string[] = [];
    for (const [k, v] of Object.entries(attributes)) {
        if (v === null || v === undefined || typeof v !== 'object') continue;
        const { points } = extractFromSingleAttribute(v, k);
        if (points.length >= 2) {
            keys.push(k);
        }
    }
    return keys;
}
