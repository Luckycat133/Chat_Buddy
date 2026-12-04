/**
 * Tavily Web Search Service
 */

const TAVILY_BASE_URL = 'https://api.tavily.com';
const TAVILY_SEARCH_ENDPOINT = '/search';
const DEFAULT_RELEVANCE_THRESHOLD = 0.3;
const DEFAULT_MAX_RESULTS = 5;
const API_MAX_RESULTS = 10;
const RATE_LIMIT_RPS = 5;
const RATE_LIMIT_WINDOW_MS = 1000;
const DAILY_SOFT_LIMIT = 950;

const _rl = {
    requestsInWindow: 0,
    windowStart: Date.now(),
    dailyCount: 0,
    dailyDate: new Date().toDateString(),
};

function waitCancellable(ms, signal) {
    signal?.throwIfAborted?.();
    if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

async function checkRateLimit(signal) {
    signal?.throwIfAborted?.();
    const now = Date.now();

    if (now - _rl.windowStart >= RATE_LIMIT_WINDOW_MS) {
        _rl.requestsInWindow = 0;
        _rl.windowStart = now;
    }

    const today = new Date().toDateString();
    if (today !== _rl.dailyDate) {
        _rl.dailyCount = 0;
        _rl.dailyDate = today;
    }

    if (_rl.requestsInWindow >= RATE_LIMIT_RPS) {
        const waitMs = RATE_LIMIT_WINDOW_MS - (now - _rl.windowStart) + 10;
        console.warn(`[TavilyService] Rate limit reached, waiting ${waitMs}ms…`);
        await waitCancellable(waitMs, signal);
        return checkRateLimit(signal);
    }

    if (_rl.dailyCount >= DAILY_SOFT_LIMIT) {
        console.warn(`[TavilyService] ⚠️  Approaching daily limit (${_rl.dailyCount} requests today)`);
    }

    _rl.requestsInWindow++;
    _rl.dailyCount++;
}

function getTavilyApiKey() {
    const key = import.meta.env.VITE_TAVILY_API_KEY || '';
    if (!key || key.startsWith('tvly-xxxx')) {
        throw new Error(
            '[TavilyService] API key not configured. ' +
            'Add VITE_TAVILY_API_KEY=tvly-... to your .env file.'
        );
    }
    return key;
}

async function tavilyPost(body, retriesLeft = 0, signal) {
    signal?.throwIfAborted?.();
    const apiKey = getTavilyApiKey();
    const url = `${TAVILY_BASE_URL}${TAVILY_SEARCH_ENDPOINT}`;

    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', forwardAbort, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
        });

        if ((response.status === 429 || response.status >= 500) && retriesLeft > 0) {
            const backoffMs = 1000 + Math.random() * 500;
            console.warn(`[TavilyService] HTTP ${response.status}, retrying in ${Math.round(backoffMs)}ms…`);
            if (response.body) void response.body.cancel().catch(() => {});
            await waitCancellable(backoffMs, signal);
            return tavilyPost(body, retriesLeft - 1, signal);
        }

        if (!response.ok) {
            const errBody = await response.json().catch(() => ({}));
            throw new Error(
                errBody?.detail || errBody?.message || `HTTP ${response.status} from Tavily`
            );
        }

        return await response.json();
    } catch (err) {
        if (signal?.aborted) {
            throw signal.reason || Object.assign(new Error('Tavily search cancelled'), { name: 'AbortError' });
        }
        if (err.name === 'AbortError') {
            throw new Error('[TavilyService] Request timed out after 15 s', { cause: err });
        }
        if (retriesLeft > 0 && err.name !== 'AbortError') {
            console.warn(`[TavilyService] Network error (${err.message}), retrying…`);
            await waitCancellable(1000, signal);
            return tavilyPost(body, retriesLeft - 1, signal);
        }
        throw err;
    } finally {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', forwardAbort);
    }
}

function filterResults(results, threshold) {
    if (!Array.isArray(results)) return [];

    const seen = new Set();
    return results
        .filter(r => {
            const score = typeof r.score === 'number' ? r.score : 0;
            if (score < threshold) return false;
            if (seen.has(r.url)) return false;
            seen.add(r.url);
            return true;
        })
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

export async function tavilySearch(query, options = {}) {
    if (!query || typeof query !== 'string' || !query.trim()) {
        throw new Error('[TavilyService] Search query must be a non-empty string');
    }

    const {
        searchDepth = 'basic',
        maxResults = DEFAULT_MAX_RESULTS,
        relevanceThreshold = DEFAULT_RELEVANCE_THRESHOLD,
        includeAnswer = true,
        includeRawContent = false,
        includeDomains = [],
        excludeDomains = [],
        topic = 'general',
        days,
        signal,
    } = options;

    await checkRateLimit(signal);

    const clampedMax = Math.max(1, Math.min(API_MAX_RESULTS, maxResults));
    const requestBody = {
        query: query.trim(),
        search_depth: searchDepth,
        max_results: clampedMax,
        include_answer: includeAnswer,
        include_raw_content: includeRawContent,
        topic,
    };

    if (includeDomains.length > 0) requestBody.include_domains = includeDomains;
    if (excludeDomains.length > 0) requestBody.exclude_domains = excludeDomains;
    if (topic === 'news' && days) requestBody.days = days;

    console.log(`[TavilyService] Search: "${query.substring(0, 60)}" | depth=${searchDepth} | topic=${topic}`);

    const raw = await tavilyPost(requestBody, 0, signal);
    const filteredResults = filterResults(raw.results, relevanceThreshold);

    return {
        query: raw.query || query,
        answer: raw.answer || '',
        results: filteredResults,
        images: raw.images || [],
        responseTime: raw.response_time || 0,
        _meta: {
            rawResultCount: (raw.results || []).length,
            filteredResultCount: filteredResults.length,
            searchDepth,
            relevanceThreshold,
            dailyRequestCount: _rl.dailyCount,
        },
    };
}

export async function tavilyNewsSearch(query, options = {}) {
    return tavilySearch(query, {
        ...options,
        topic: 'news',
        days: options.days ?? 7,
        searchDepth: options.searchDepth ?? 'basic',
    });
}

export function formatTavilyResults(searchResponse, options = {}) {
    const { includeSnippets = true, includeUrls = true, maxSnippetChars = 300 } = options;
    const { query, answer, results } = searchResponse;

    if (!results || results.length === 0) {
        return `[网络搜索] 未找到关于"${query}"的相关结果。`;
    }

    const parts = [`🔍 **网络搜索结果** | Query: "${query}"\n`];
    if (answer) {
        parts.push(`**直接回答:**\n${answer}\n`);
        parts.push('---\n');
    }

    parts.push(`**搜索来源 (${results.length} 条):**\n`);
    results.forEach((r, i) => {
        const scoreLabel = typeof r.score === 'number'
            ? `相关度 ${Math.round(r.score * 100)}%`
            : '相关度未知';
        const date = r.publishedDate ? ` (${r.publishedDate.slice(0, 10)})` : '';

        parts.push(`[${i + 1}] ${scoreLabel} — **${r.title || 'Untitled'}**${date}`);
        if (includeUrls) parts.push(`    ${r.url}`);
        if (includeSnippets && r.content) {
            const cap = Math.max(80, Math.min(Number(maxSnippetChars) || 300, 600));
            const snippet = buildRelevantSnippet(r.content, query, cap);
            parts.push(`    ${snippet}`);
        }
        parts.push('');
    });

    return parts.join('\n');
}

function buildRelevantSnippet(content, query, cap) {
    const cleaned = String(content || '')
        .replace(/> ## Documentation Index[\s\S]*?exploring further\.\s*/i, '')
        .replace(/Favicon for openrouter/gi, '')
        .replace(/OpenRouter \| Documentation home page(?:light logo)?(?:dark logo)?/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (cleaned.length <= cap) return cleaned;

    const queryTerms = [...new Set(
        String(query || '')
            .toLocaleLowerCase()
            .match(/[a-z0-9][a-z0-9:/.-]{2,}/g) || []
    )].filter(term => !['versus', 'official', 'documentation'].includes(term));

    const segments = cleaned
        .split(/(?<=[.!?。！？])\s+|\s+(?=#+\s)|\s+(?=##\s)/)
        .map(segment => segment.trim())
        .filter(segment => segment.length >= 24);
    const scored = segments.map((segment, index) => {
        const lower = segment.toLocaleLowerCase();
        const score = queryTerms.reduce(
            (sum, term) => sum + (lower.includes(term) ? 1 : 0),
            0
        );
        return { segment, index, score };
    });
    const relevant = scored
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, 2)
        .map(item => item.segment)
        .join(' ');
    const selected = relevant || cleaned;
    return selected.length > cap ? `${selected.slice(0, cap - 1)}…` : selected;
}

export function analyzeSearchIntent(message) {
    if (!message || typeof message !== 'string') {
        return { shouldSearch: false, suggestedQuery: null, reason: 'empty_message' };
    }

    const text = message.toLowerCase().trim();

    const TEMPORAL_PATTERNS = [
        /\b(today|tonight|yesterday|this week|this month|this year)\b/,
        /\b(latest|recent|current|now|right now|at the moment)\b/,
        /\b(breaking|live|just happened|just announced)\b/,
        /\b(\d{4})\b/,
        /\b(news|update|announcement|release)\b/,
    ];

    const SEARCH_INTENT_PATTERNS = [
        /\b(search for|look up|find out|google|tell me about|what is|who is|where is)\b/,
        /\b(how (much|many|long|far|old|tall)|what (time|date|day|year))\b/,
        /\b(price of|cost of|rate of|value of)\b/,
    ];

    const REAL_TIME_PATTERNS = [
        /\b(stock|crypto|bitcoin|market|exchange rate|forex)\b/,
        /\b(weather|temperature|forecast|rain|snow)\b/,
        /\b(score|result|match|game|tournament|standings)\b/,
        /\b(election|vote|poll|president|prime minister|chancellor)\b/,
        /\b(covid|pandemic|epidemic|outbreak|virus)\b/,
    ];

    const allPatterns = [...TEMPORAL_PATTERNS, ...SEARCH_INTENT_PATTERNS, ...REAL_TIME_PATTERNS];
    const matchedPatterns = allPatterns.filter(p => p.test(text));

    if (matchedPatterns.length === 0) {
        return { shouldSearch: false, suggestedQuery: null, reason: 'no_search_signal' };
    }

    const cleanedQuery = message
        .replace(/^(please|can you|could you|would you|help me)\s+/i, '')
        .replace(/[?!]+$/, '')
        .trim()
        .slice(0, 200);

    return {
        shouldSearch: true,
        suggestedQuery: cleanedQuery,
        reason: `matched_patterns: ${matchedPatterns.length}`,
    };
}

export function getTavilyUsageStats() {
    return {
        dailyCount: _rl.dailyCount,
        dailyDate: _rl.dailyDate,
        windowCount: _rl.requestsInWindow,
    };
}

export function isTavilyConfigured() {
    try {
        getTavilyApiKey();
        return true;
    } catch (e) {
        console.warn('[tavilyService] API key check failed:', e?.message);
        return false;
    }
}

export default {
    tavilySearch,
    tavilyNewsSearch,
    formatTavilyResults,
    analyzeSearchIntent,
    getTavilyUsageStats,
    isTavilyConfigured,
};
