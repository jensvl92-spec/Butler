/**
 * Web Search - Supabase Edge Function (SOTA Multi-Tier Live Google Search)
 *
 * Keeps SERPER_API_KEY strictly server-side, eliminates mobile/desktop CORS issues,
 * and delivers real-time Google Search + Google News results with automatic freshness
 * filtering and zero-key server-side fallbacks (Google News RSS + Wikipedia).
 */

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { verifyRequestAuth, CORS_HEADERS } from "../_shared/auth.ts";
import { verifyAppCheck } from "../_shared/appCheck.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const SERPER_API_KEY = (Deno.env.get("SERPER_API_KEY") || "").trim();

function json(data: unknown, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
    });
}

function resolveLocale(language: string, region: string): { gl: string; hl: string; ceid: string } {
    const langLow = (language || "nl-BE").toLowerCase();
    const regLow = (region || "").toLowerCase();

    let gl = "be";
    if (/nederland|netherlands|\bnl\b/.test(regLow)) gl = "nl";
    else if (/belgi|vlaanderen|antwerp|brussel|gent|leuven|\bbe\b/.test(regLow)) gl = "be";
    else if (/frankrijk|france|\bfr\b/.test(regLow)) gl = "fr";
    else if (/duitsland|germany|\bde\b/.test(regLow)) gl = "de";
    else if (/uk|verenigd koninkrijk|london/.test(regLow)) gl = "gb";
    else if (/us|usa|amerika|united states/.test(regLow)) gl = "us";
    else if (langLow.includes("nl-nl")) gl = "nl";
    else if (langLow.includes("en-us")) gl = "us";
    else if (langLow.includes("en-gb")) gl = "gb";
    else if (langLow.includes("fr-fr")) gl = "fr";

    let hl = "nl";
    if (langLow.startsWith("en")) hl = "en";
    else if (langLow.startsWith("fr")) hl = "fr";
    else if (langLow.startsWith("de")) hl = "de";

    const ceid = `${gl.toUpperCase()}:${hl}`;
    return { gl, hl, ceid };
}

function isTimeSensitiveQuery(query: string): boolean {
    return /\b(vandaag|morgen|gisteren|actueel|actuele|huidig|huidige|nu|laatste|nieuws|prijs|prijzen|diesel|benzine|euro\s*95|e10|b7|brandstof|stroomprijs|gasprijs|belpex|epex|koers|aandeel|bitcoin|uitslag|stand|wedstrijd|file|verkeer|staking|openingsuren|weer|2025|2026|today|tomorrow|latest|news|price|current|live)\b/i.test(query);
}

function decodeXmlEntities(str: string): string {
    return (str || "")
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
        .replace(/<[^>]+>/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/\s+/g, " ")
        .trim();
}

async function fetchSerper(endpoint: "search" | "news", payload: Record<string, unknown>) {
    if (!SERPER_API_KEY) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 11000);
    try {
        const res = await fetch(`https://google.serper.dev/${endpoint}`, {
            method: "POST",
            headers: {
                "X-API-KEY": SERPER_API_KEY,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(payload),
            signal: ctrl.signal
        });
        if (!res.ok) {
            const errTxt = await res.text().catch(() => "");
            console.warn(`[web-search] Serper /${endpoint} HTTP ${res.status}: ${errTxt.slice(0, 160)}`);
            return null;
        }
        return await res.json();
    } catch (e: any) {
        console.warn(`[web-search] Serper /${endpoint} error:`, e?.message || e);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function fetchGoogleNewsRss(query: string, gl: string, hl: string, ceid: string) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
        const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${hl}-${gl.toUpperCase()}&gl=${gl.toUpperCase()}&ceid=${encodeURIComponent(ceid)}`;
        const res = await fetch(url, {
            headers: { "User-Agent": "Mozilla/5.0 (compatible; ButlerAI/1.0)" },
            signal: ctrl.signal
        });
        if (!res.ok) return [];
        const xml = await res.text();
        const items: Array<{ title: string; date?: string; source?: string; url: string }> = [];
        const itemRe = /<item>([\s\S]*?)<\/item>/gi;
        let match: RegExpExecArray | null;
        while ((match = itemRe.exec(xml)) !== null && items.length < 6) {
            const block = match[1];
            const title = decodeXmlEntities((block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || "");
            const link = decodeXmlEntities((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || "");
            const pubDate = decodeXmlEntities((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1] || "");
            const source = decodeXmlEntities((block.match(/<source[^>]*>([\s\S]*?)<\/source>/i) || [])[1] || "");
            if (title && link) {
                items.push({ title, date: pubDate || undefined, source: source || undefined, url: link });
            }
        }
        return items;
    } catch {
        return [];
    } finally {
        clearTimeout(timer);
    }
}

async function fetchWikipediaSummary(query: string, hl: string) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
        const lang = ["nl", "en", "fr", "de"].includes(hl) ? hl : "nl";
        const url = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=3&format=json`;
        const res = await fetch(url, {
            headers: { "User-Agent": "ButlerAI/1.0" },
            signal: ctrl.signal
        });
        if (!res.ok) return [];
        const data = await res.json();
        const hits: any[] = Array.isArray(data?.query?.search) ? data.query.search : [];
        return hits.map(h => ({
            title: String(h.title || ""),
            snippet: decodeXmlEntities(String(h.snippet || "")),
            url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(h.title || "").replace(/\s+/g, "_"))}`
        })).filter(h => h.title);
    } catch {
        return [];
    } finally {
        clearTimeout(timer);
    }
}

serve(async (req) => {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

    const appCheck = await verifyAppCheck(req);
    if (!appCheck.valid) return json({ error: appCheck.error || "App Check failed" }, 403);

    const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const auth = await verifyRequestAuth(req, supabaseAdmin, { allowServiceOrCron: true });
    if (!auth.authorized) {
        return json({ error: auth.error || "Unauthorized" }, auth.status || 401);
    }

    try {
        const body = await req.json().catch(() => ({}));
        const query = String(body?.query || "").trim();
        if (!query) return json({ error: "Geen zoekopdracht opgegeven." }, 400);

        const language = String(body?.language || "nl-BE");
        const region = String(body?.region || "");
        const { gl, hl, ceid } = resolveLocale(language, region);
        const timeSensitive = isTimeSensitiveQuery(query);
        const nowIso = new Date().toISOString();
        const dateStr = new Date().toLocaleDateString("nl-BE", {
            weekday: "long",
            year: "numeric",
            month: "long",
            day: "numeric"
        });

        // TIER 1: Real Live Google Search via Serper.dev (Web + optional parallel News for fresh queries!)
        if (SERPER_API_KEY) {
            const webPayload: Record<string, unknown> = {
                q: query,
                gl,
                hl,
                num: 6,
                ...(timeSensitive ? { tbs: "qdr:m" } : {})
            };

            const [webDataInitial, newsData] = await Promise.all([
                fetchSerper("search", webPayload),
                timeSensitive ? fetchSerper("news", { q: query, gl, hl, num: 4 }) : Promise.resolve(null)
            ]);

            // If recency filter returned too few organic hits, widen cleanly to full web index
            let webData = webDataInitial;
            if (timeSensitive && (!webData?.organic || webData.organic.length < 2)) {
                const wider = await fetchSerper("search", { q: query, gl, hl, num: 6 });
                if (wider?.organic && wider.organic.length > (webData?.organic?.length || 0)) {
                    webData = wider;
                }
            }

            const organic = Array.isArray(webData?.organic)
                ? webData.organic.slice(0, 6).map((o: any) => ({
                    title: String(o.title || ""),
                    snippet: String(o.snippet || ""),
                    date: o.date ? String(o.date) : undefined,
                    url: String(o.link || "")
                })).filter((o: any) => o.title && o.url)
                : [];

            const news = Array.isArray(newsData?.news)
                ? newsData.news.slice(0, 4).map((n: any) => ({
                    title: String(n.title || ""),
                    source: n.source ? String(n.source) : undefined,
                    date: n.date ? String(n.date) : undefined,
                    snippet: String(n.snippet || ""),
                    url: String(n.link || "")
                })).filter((n: any) => n.title && n.url)
                : [];

            const answerBox = webData?.answerBox || null;
            const knowledgeGraph = webData?.knowledgeGraph
                ? {
                    title: webData.knowledgeGraph.title,
                    type: webData.knowledgeGraph.type,
                    description: webData.knowledgeGraph.description,
                    attributes: webData.knowledgeGraph.attributes
                }
                : null;

            if (organic.length > 0 || news.length > 0 || answerBox || knowledgeGraph) {
                const seenUrls = new Set<string>();
                const sources: Array<{ title: string; url: string }> = [];
                for (const item of [...organic, ...news]) {
                    if (item.url && !seenUrls.has(item.url)) {
                        seenUrls.add(item.url);
                        sources.push({ title: item.title, url: item.url });
                        if (sources.length >= 6) break;
                    }
                }

                const lines: string[] = [];
                if (answerBox?.answer || answerBox?.snippet) {
                    lines.push(`Direct antwoord: ${answerBox.answer || answerBox.snippet}`);
                }
                if (knowledgeGraph?.description) {
                    lines.push(`${knowledgeGraph.title || "Info"}: ${knowledgeGraph.description}`);
                }
                if (news.length > 0) {
                    lines.push("Recente nieuwsberichten:");
                    for (const n of news) {
                        lines.push(`- ${n.title}${n.source ? ` (${n.source}` : ""}${n.date ? `${n.source ? ", " : " ("}${n.date})` : n.source ? ")" : ""}: ${n.snippet}`);
                    }
                }
                if (organic.length > 0) {
                    lines.push("Google zoekresultaten:");
                    for (const o of organic) {
                        lines.push(`- ${o.title}${o.date ? ` [${o.date}]` : ""}: ${o.snippet}`);
                    }
                }

                return json({
                    engine: "Google Search (Serper Live)",
                    date: dateStr,
                    fetched_at: nowIso,
                    query,
                    locale: { gl, hl },
                    answer_box: answerBox,
                    knowledge_graph: knowledgeGraph,
                    results: organic,
                    news,
                    answer: lines.join("\n").trim(),
                    sources
                });
            }
        }

        // TIER 2 (Zero-Key Server Fallback): Google News RSS + Wikipedia in parallel
        const [rssNews, wikiHits] = await Promise.all([
            fetchGoogleNewsRss(query, gl, hl, ceid),
            fetchWikipediaSummary(query, hl)
        ]);

        if (rssNews.length > 0 || wikiHits.length > 0) {
            const lines: string[] = [];
            const sources: Array<{ title: string; url: string }> = [];
            if (rssNews.length > 0) {
                lines.push("Recente Google Nieuws-resultaten:");
                for (const n of rssNews) {
                    lines.push(`- ${n.title}${n.source ? ` (${n.source})` : ""}${n.date ? ` [${n.date}]` : ""}`);
                    sources.push({ title: n.title, url: n.url });
                }
            }
            if (wikiHits.length > 0) {
                lines.push("Wikipedia-resultaten:");
                for (const w of wikiHits) {
                    lines.push(`- ${w.title}: ${w.snippet}`);
                    if (sources.length < 6) sources.push({ title: w.title, url: w.url });
                }
            }
            return json({
                engine: "Google News RSS & Wikipedia (Server Fallback)",
                date: dateStr,
                fetched_at: nowIso,
                query,
                locale: { gl, hl },
                results: wikiHits,
                news: rssNews,
                answer: lines.join("\n").trim(),
                sources: sources.slice(0, 6)
            });
        }

        return json({
            error: `Geen live zoekresultaten gevonden voor "${query}".`,
            query,
            date: dateStr
        }, 404);
    } catch (e: any) {
        return json({ error: e?.message || "Interne zoekfout" }, 500);
    }
});
