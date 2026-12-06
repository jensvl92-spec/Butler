/**
 * SOTA Hybrid End-of-Turn Detector & Background-Speech Filter (Dutch / Flemish & English).
 *
 * Solves the classic voice-assistant tradeoff:
 * - Short complete commands ("Doe het licht in de keuken uit.") finish snappily (~550-650ms).
 * - Longer multi-clause commands with natural breathing/thinking pauses ("Zet morgen om...
 *   zeven uur de verwarming aan en...") get an extended window (~2.3s) so they are NEVER cut off.
 * - Background TV / nearby conversations are rejected using primary-speaker diarization lock
 *   paired with near-field microphone energy.
 */

export type STTProviderPreference = 'deepgram' | 'native';

export interface STTConfig {
    provider: STTProviderPreference;
    backgroundFilter: boolean;
}

export function getSTTConfig(): STTConfig {
    try {
        const raw = localStorage.getItem('butler.stt_provider');
        const provider: STTProviderPreference = raw === 'native' ? 'native' : 'deepgram';
        const bgRaw = localStorage.getItem('butler.stt_background_filter');
        const backgroundFilter = bgRaw !== 'false';
        return { provider, backgroundFilter };
    } catch {
        return { provider: 'deepgram', backgroundFilter: true };
    }
}

export function saveSTTConfig(partial: Partial<STTConfig>): STTConfig {
    const current = getSTTConfig();
    const next: STTConfig = { ...current, ...partial };
    try {
        if (partial.provider !== undefined) {
            localStorage.setItem('butler.stt_provider', partial.provider);
        }
        if (partial.backgroundFilter !== undefined) {
            localStorage.setItem('butler.stt_background_filter', String(partial.backgroundFilter));
        }
    } catch { }
    return next;
}

export interface DeepgramWord {
    word: string;
    punctuated_word?: string;
    speaker?: number;
    confidence?: number;
}

export interface SpeakerLockState {
    primarySpeakers: Set<number>;
}

export function createSpeakerLockState(): SpeakerLockState {
    return { primarySpeakers: new Set<number>() };
}

/**
 * Filters Deepgram diarized words against the primary (near-field) speaker.
 *
 * Safeguard: when `isNearFieldActive` is true, we NEVER drop the user's own speech —
 * if Deepgram assigns a new cluster ID to the close-mic speaker after a long pause,
 * we adopt it into `primarySpeakers`. Background speakers are only rejected when
 * near-field energy is NOT active (i.e. distant TV / another person across the room).
 */
export function filterTranscriptByPrimarySpeaker(
    words: DeepgramWord[] | undefined,
    rawTranscript: string,
    lock: SpeakerLockState,
    isNearFieldActive: boolean,
    backgroundFilterEnabled: boolean
): { text: string; accepted: boolean } {
    const trimmedRaw = (rawTranscript || '').trim();
    if (!trimmedRaw) return { text: '', accepted: false };

    if (!backgroundFilterEnabled || !Array.isArray(words) || words.length === 0) {
        return { text: trimmedRaw, accepted: true };
    }

    const taggedWords = words.filter(w => typeof w.speaker === 'number');
    if (taggedWords.length === 0) {
        return { text: trimmedRaw, accepted: true };
    }

    // Count words per speaker in this chunk
    const counts = new Map<number, number>();
    for (const w of taggedWords) {
        const spk = w.speaker!;
        counts.set(spk, (counts.get(spk) || 0) + 1);
    }

    let dominantSpeaker = taggedWords[0].speaker!;
    let dominantCount = 0;
    counts.forEach((cnt, spk) => {
        if (cnt > dominantCount) {
            dominantCount = cnt;
            dominantSpeaker = spk;
        }
    });

    // Lock primary speaker on first speech (or adopt cluster if clearly near-field close-mic speech)
    if (lock.primarySpeakers.size === 0) {
        if (!isNearFieldActive) {
            // Very low-confidence ambient snippet before user has ever spoken closely
            const avgConf = taggedWords.reduce((acc, w) => acc + (w.confidence ?? 0.9), 0) / taggedWords.length;
            if (avgConf < 0.72) {
                return { text: '', accepted: false };
            }
        }
        lock.primarySpeakers.add(dominantSpeaker);
        return { text: trimmedRaw, accepted: true };
    }

    if (isNearFieldActive) {
        // User is actively speaking close to the mic — adopt dominant speaker so long pauses never drop them
        lock.primarySpeakers.add(dominantSpeaker);
        return { text: trimmedRaw, accepted: true };
    }

    // Near-field is NOT active -> likely background TV or another person in the room.
    // Keep only words belonging to the locked primary speaker(s).
    const kept = words.filter(w => w.speaker === undefined || lock.primarySpeakers.has(w.speaker));
    if (kept.length === 0) {
        return { text: '', accepted: false };
    }
    if (kept.length === words.length) {
        return { text: trimmedRaw, accepted: true };
    }

    const rebuilt = kept
        .map(w => (w.punctuated_word || w.word || '').trim())
        .filter(Boolean)
        .join(' ')
        .trim();

    return { text: rebuilt, accepted: rebuilt.length > 0 };
}

// Words that almost NEVER end a finished sentence (even if STT inserts a period on a pause)
const STRICT_DANGLING_WORDS = new Set([
    // Dutch conjunctions & subordinators
    'en', 'of', 'maar', 'want', 'omdat', 'doordat', 'zodat', 'terwijl', 'wanneer', 'als',
    'indien', 'hoewel', 'ofschoon', 'tenzij', 'voordat', 'nadat', 'totdat', 'zodra',
    'welke', 'welk', 'waarmee', 'waarop',
    // Dutch pure prepositions (not separable verb endings)
    'met', 'naar', 'van', 'tussen', 'tegen', 'zonder', 'tot', 'sinds', 'vanaf', 'rond', 'om', 'langs', 'naast',
    // Dutch non-pronoun articles / determiners
    'de', 'een', 'mijn', 'jouw', 'onze', 'elke', 'elk', 'iedere', 'sommige', 'geen',
    // Dutch fillers / hesitation / discourse markers
    'eh', 'uh', 'uhm', 'euh', 'euhm', 'hmm', 'hm', 'nou', 'effe', 'wacht',
    'dus', 'toen', 'echter', 'trouwens', 'eigenlijk', 'namelijk', 'bijvoorbeeld',
    'zoals', 'inclusief', 'behalve', 'daarnaast', 'bovendien', 'daarna', 'tenslotte',
    'heel', 'erg', 'zeer',
    // Common Dutch command starters mid-phrase
    'kun', 'kan', 'zou', 'wil', 'moet', 'mag', 'zet', 'doe', 'maak', 'stuur', 'geef', 'zeg', 'speel',
    // English conjunctions, pure prepositions, articles & fillers
    'and', 'or', 'but', 'because', 'so', 'which', 'while', 'when', 'if', 'unless', 'until',
    'with', 'to', 'from', 'for', 'at', 'by', 'about', 'into', 'through', 'between', 'without',
    'the', 'a', 'an', 'my', 'your', 'our', 'their', 'these', 'those',
    'um', 'actually', 'wait', 'also', 'then', 'could', 'would', 'can'
]);

// Words that can validly end a punctuated question/sentence ("Hoe laat is het?", "Wat is dat?"),
// but usually signal an unfinished noun phrase when unpunctuated ("Zet het...", "Doe dat...").
const UNPUNCTUATED_DANGLING_WORDS = new Set([
    'het', 'dat', 'dit', 'deze', 'zijn', 'haar', 'ons', 'jullie', 'hun', 'alle',
    'that', 'this'
]);

// Common abbreviations ending with '.' that do NOT mark end-of-sentence
const NON_TERMINAL_ABBREVS = new Set([
    'bv.', 'bijv.', 'nr.', 'st.', 'dr.', 'mr.', 'mevr.', 'dhr.', 'ca.', 'ong.', 'min.', 'max.',
    'o.a.', 'enz.', 'etc.', 'e.d.', 't.o.v.', 'i.p.v.', 'a.u.b.', 'z.s.m.', 'vs.', 'mrs.', 'ms.'
]);

export type TurnState = 'empty' | 'incomplete' | 'complete_short' | 'complete_long' | 'neutral_short' | 'neutral_long';

export function analyzeTurnCompleteness(transcript: string): TurnState {
    const text = (transcript || '').trim();
    if (!text) return 'empty';

    const tokens = text.split(/\s+/).filter(Boolean);
    const wordCount = tokens.length;
    if (wordCount === 0) return 'empty';

    const lastTokenRaw = tokens[wordCount - 1];
    const lastTokenLower = lastTokenRaw.toLowerCase();

    // Explicit incomplete punctuation (comma, colon, semicolon, dash, ellipsis)
    if (/[,;:\-–—]$/.test(text) || /\.{2,}$/.test(text) || text.endsWith('…')) {
        return 'incomplete';
    }

    // Trailing abbreviation like "bv." or "nr."
    if (NON_TERMINAL_ABBREVS.has(lastTokenLower)) {
        return 'incomplete';
    }

    const hasTerminalPunctuation = /[.?!]$/.test(text);
    const cleanLastWord = lastTokenLower.replace(/^[^a-z0-9à-ÿ]+|[^a-z0-9à-ÿ]+$/gi, '');

    // Ends on a strict dangling word (e.g. "en", "omdat", "naar", "de", "eh") even if STT dropped a period
    if (cleanLastWord && STRICT_DANGLING_WORDS.has(cleanLastWord)) {
        return 'incomplete';
    }

    // Ends on an ambiguous determiner/pronoun without terminal punctuation (e.g. "Zet het", "Open dit")
    if (!hasTerminalPunctuation && cleanLastWord && UNPUNCTUATED_DANGLING_WORDS.has(cleanLastWord)) {
        return 'incomplete';
    }

    // Ends on a bare number preceded by a preposition like "om 7" / "op 21" / "over 15"
    // (speaker is almost certainly about to say "uur", "graden", "minuten")
    if (/^\d+([.,]\d+)?$/.test(cleanLastWord) && wordCount >= 2) {
        const prevWord = tokens[wordCount - 2].toLowerCase().replace(/[^a-zà-ÿ]/gi, '');
        if (['om', 'op', 'over', 'na', 'voor', 'van', 'tot', 'rond', 'met', 'at', 'to', 'in', 'for'].includes(prevWord)) {
            return 'incomplete';
        }
    }

    // Very short fragment without terminal punctuation (e.g. "Zet de", "Ik wil")
    if (wordCount <= 2 && !hasTerminalPunctuation) {
        return 'incomplete';
    }

    if (hasTerminalPunctuation) {
        return wordCount <= 10 ? 'complete_short' : 'complete_long';
    }

    return wordCount <= 10 ? 'neutral_short' : 'neutral_long';
}

export interface EndOfTurnContext {
    transcript: string;
    speechFinal: boolean;
    utteranceEnd: boolean;
    /** Whether we are running on native Android SpeechRecognizer fallback (already delayed by Android VAD) */
    isNativeFallback?: boolean;
}

/**
 * Computes the optimal post-speech wait window (ms) before finalizing & submitting the command.
 */
export function computeEndOfTurnDelayMs(ctx: EndOfTurnContext): number {
    const state = analyzeTurnCompleteness(ctx.transcript);

    if (state === 'empty') {
        return 12000;
    }

    if (ctx.isNativeFallback) {
        // Android SpeechRecognizer already waited ~1s before firing stopped; only extend on incomplete phrases
        return state === 'incomplete' ? 1800 : 500;
    }

    switch (state) {
        case 'incomplete':
            // User paused mid-thought ("en...", "omdat...", "om 7...") — generous thinking window
            return ctx.utteranceEnd ? 1700 : 2400;

        case 'complete_short':
            // Crisp, complete short command ("Doe het licht in de keuken uit.") -> snappy!
            if (ctx.utteranceEnd) return 250;
            return ctx.speechFinal ? 550 : 700;

        case 'complete_long':
            // Longer multi-clause instruction ending on '.' / '?' — slightly softer breath window
            // so user can comfortably add a follow-up sentence ("En doe daarna ook...")
            if (ctx.utteranceEnd) return 550;
            return ctx.speechFinal ? 1000 : 1200;

        case 'neutral_short':
            // 3-10 words without terminal punctuation yet
            if (ctx.utteranceEnd) return 450;
            return ctx.speechFinal ? 900 : 1150;

        case 'neutral_long':
            // >10 words without terminal punctuation — likely continuing a detailed thought
            if (ctx.utteranceEnd) return 800;
            return ctx.speechFinal ? 1300 : 1550;
    }
}
