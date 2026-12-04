import {
    tavilySearch,
    tavilyNewsSearch,
    formatTavilyResults,
    isTavilyConfigured,
} from '../../../../services/tavilyService';

export async function executeTavilyWebSearch(query, options = {}, signal) {
    if (!query) return '[Web Search Error] 请提供搜索查询。';

    if (!isTavilyConfigured()) {
        return [
            '[Web Search] Tavily API 未配置。',
            '请在 .env 文件中设置 VITE_TAVILY_API_KEY。',
            '',
            '您可以在 https://tavily.com 免费注册获取 API 密钥。',
        ].join('\n');
    }

    try {
        console.log(`[ToolService] Tavily web search: "${query.substring(0, 60)}"`);
        const searchResponse = await tavilySearch(query, {
            maxResults: options.maxResults || 5,
            relevanceThreshold: options.relevanceThreshold || 0.3,
            searchDepth: options.searchDepth || 'basic',
            includeAnswer: true,
            includeDomains: options.includeDomains || [],
            excludeDomains: options.excludeDomains || [],
            topic: options.topic || 'general',
            ...(signal ? { signal } : {}),
        });
        return formatTavilyResults(searchResponse);
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        console.error('[ToolService] Tavily search error:', error);
        return [
            `[Web Search Error] ${error.message}`,
            '',
            '请检查：',
            '1. VITE_TAVILY_API_KEY 是否正确配置在 .env 中',
            '2. 网络连接是否正常',
            '3. 是否超出每日搜索配额',
        ].join('\n');
    }
}

export async function executeTavilyNewsSearch(query, options = {}, signal) {
    if (!query) return '[News Search Error] 请提供搜索查询。';

    if (!isTavilyConfigured()) {
        return '[News Search] Tavily API 未配置。请在 .env 文件中设置 VITE_TAVILY_API_KEY。';
    }

    try {
        console.log(`[ToolService] Tavily news search: "${query.substring(0, 60)}"`);
        const searchResponse = await tavilyNewsSearch(query, {
            maxResults: options.maxResults || 5,
            days: options.days || 7,
            includeAnswer: true,
            ...(signal ? { signal } : {}),
        });
        return formatTavilyResults(searchResponse);
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        console.error('[ToolService] Tavily news search error:', error);
        return `[News Search Error] ${error.message}`;
    }
}

export function mapScholarDomains(domains = 'general', query = '') {
    switch (domains?.toLowerCase()) {
        case 'official': {
            const explicitDomain = String(query).match(/(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i)?.[1];
            if (explicitDomain) return [explicitDomain.toLowerCase()];
            const officialDomains = {
                openrouter: 'openrouter.ai',
                openai: 'openai.com',
                github: 'github.com',
                react: 'react.dev',
                vite: 'vite.dev',
                tavily: 'docs.tavily.com',
            };
            const normalized = String(query).toLowerCase();
            const matchedBrand = Object.keys(officialDomains).find((brand) => normalized.includes(brand));
            return matchedBrand ? [officialDomains[matchedBrand]] : [];
        }
        case 'academic':
            return ['arxiv.org', 'nature.com', 'sciencedirect.com', 'ieee.org'];
        case 'news':
            return ['reuters.com', 'apnews.com', 'bbc.com'];
        case 'tech':
            return ['github.com', 'developer.mozilla.org', 'stackoverflow.com'];
        default:
            return [];
    }
}

function recencyToDays(recency) {
    return {
        hour: 1,
        day: 1,
        week: 7,
        month: 30,
        year: 365,
    }[recency] || undefined;
}

export function filterOpenRouterFreeComparisonResults(results = []) {
    return results.filter((item) =>
        /\/routing\/model-variants\/free|\/routing\/routers\/free-router|\/openrouter\/free\/?$/i.test(item?.url || '')
    );
}

export async function executeSonarSearch(query, domains = 'general', recency = null, signal) {
    if (!query) {
        return '[Sonar Search Error] 请提供搜索查询。';
    }

    try {
        console.log(`[ToolService] Scholar search: "${query}" | domains: ${domains} | recency: ${recency}`);
        const topic = domains === 'news' || recency ? 'news' : 'general';
        const result = await tavilySearch(query, {
            searchDepth: 'basic',
            maxResults: domains === 'official' ? 3 : 4,
            includeAnswer: false,
            includeRawContent: false,
            includeDomains: mapScholarDomains(domains, query),
            topic,
            days: topic === 'news' ? recencyToDays(recency) : undefined,
            ...(signal ? { signal } : {}),
        });
        const isOpenRouterFreeComparison = /openrouter\/free/i.test(query) && /:free/i.test(query);
        const resultForSynthesis = isOpenRouterFreeComparison
            ? {
                ...result,
                results: filterOpenRouterFreeComparisonResults(result.results),
            }
            : result;
        const evidenceRule = isOpenRouterFreeComparison
            ? '[SYNTHESIS LIMIT] Compare only model selection: openrouter/free chooses from the free-model pool; :free fixes the requested model family. Use exactly two bullets plus full source URLs. Do not discuss rate-limit numbers, provider routing, or add example model IDs.\n\n'
            : '';
        return evidenceRule + formatTavilyResults(resultForSynthesis, {
            includeSnippets: true,
            includeUrls: true,
            maxSnippetChars: isOpenRouterFreeComparison ? 160 : 180,
        });
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        console.error('[ToolService] Scholar search error:', error);
        return `[Search Error] ${error.message}

请检查：
1. Tavily API 密钥是否已在 .env 中配置
2. 网络连接是否正常
3. 查询是否有效`;
    }
}

export async function executeDeepResearch(query, depth = 2, signal) {
    if (!query) {
        return '[Deep Research Error] 请提供研究问题。';
    }

    try {
        console.log(`[ToolService] Deep research: "${query}" | depth: ${depth}`);
        const result = await tavilySearch(query, {
            searchDepth: 'advanced',
            maxResults: Math.min(6, Math.max(4, (parseInt(depth, 10) || 1) * 4)),
            includeAnswer: false,
            includeRawContent: false,
            includeDomains: mapScholarDomains('academic'),
            topic: 'general',
            ...(signal ? { signal } : {}),
        });
        return `📖 **深度检索素材** | Query: "${query}"

${formatTavilyResults(result, { includeSnippets: true, includeUrls: true, maxSnippetChars: 220 })}`;
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        console.error('[ToolService] Deep research error:', error);
        return `[Deep Research Error] ${error.message}`;
    }
}

export async function executeFactCheck(claim, signal) {
    if (!claim) {
        return '[Fact Check Error] 请提供需要验证的声明。';
    }

    try {
        console.log(`[ToolService] Fact check: "${claim}"`);
        const result = await tavilySearch(claim, {
            searchDepth: 'basic',
            maxResults: 4,
            includeAnswer: false,
            includeRawContent: false,
            ...(signal ? { signal } : {}),
        });
        return `🔬 **事实核查证据** | Claim: "${claim}"
请仅依据以下来源判定为“已验证 / 存在争议 / 无法验证”，并说明置信度：

${formatTavilyResults(result, { includeSnippets: true, includeUrls: true, maxSnippetChars: 180 })}`;
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        console.error('[ToolService] Fact check error:', error);
        return `[Fact Check Error] ${error.message}`;
    }
}

export function executeCiteSources(sources, format = 'apa') {
    if (!sources || sources.length === 0) {
        return `[Citation Generator] 
        
请在对话中先使用 \`sonar_search\` 或 \`deep_research\` 获取来源，
然后我会自动生成引用。

示例查询:
- "帮我搜索近期关于AI的研究，然后生成APA引用"
- "深度研究量子计算的最新进展，并生成MLA格式引用"`;
    }

    const formatUpper = format?.toUpperCase() || 'APA';
    let output = `📝 **学术引用 (${formatUpper} 格式)**\n\n`;

    sources.forEach((source, i) => {
        const { title = 'Untitled source', url = '', date } = source || {};
        let domain = 'Unknown source';
        try {
            domain = new URL(url).hostname;
        } catch {
            // Keep malformed source data visible instead of throwing.
        }
        const accessDate = new Date().toLocaleDateString('en-US', {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
        });

        if (formatUpper === 'APA') {
            output += `[${i + 1}] ${title}. (${date || 'n.d.'}). ${domain}. Retrieved ${accessDate}, from ${url}\n\n`;
        } else {
            output += `[${i + 1}] "${title}." *${domain}*, ${date || 'n.d.'} Web. ${accessDate}. <${url}>\n\n`;
        }
    });

    return output;
}
