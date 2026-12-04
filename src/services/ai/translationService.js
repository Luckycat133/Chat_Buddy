/**
 * Advanced Translation Service - Implements YAML-based reflective translation
 */

import { callAI } from '../../features/chat/services/chatService';
import { buildExpertPrompt } from '../../data/translationExperts';
import { buildTermsPrompt, findMatchingTerms } from '../../data/glossary';

export function detectDomain(text) {
    if (!text || typeof text !== 'string') return 'general';

    const technicalPatterns = [
        /```[\s\S]*?```/,
        /`[^`]+`/,
        /\b(function|const|let|var|import|export|class|interface)\b/,
        /\b(API|SDK|HTTP|JSON|XML|CSS|HTML|DOM|URL)\b/i,
        /\b(npm|yarn|pip|git|docker|kubernetes)\b/i,
        /\b(useState|useEffect|onClick|props|component)\b/,
        /\b(async|await|promise|callback|observable)\b/i,
        /\b(repository|commit|branch|merge|deploy)\b/i,
        /\[\w+\]\([^)]+\)/,
        /<\/?[a-z][\s\S]*?>/i,
    ];

    const literaryPatterns = [
        /"[^"]{20,}"/,
        /\b(whispered|murmured|exclaimed|sighed)\b/i,
        /\b(heart|soul|tears|love|fear|hope|dream)\b/i,
        /\b(chapter|story|novel|poem|verse)\b/i,
        /\b(once upon|happily ever|the end)\b/i,
        /[.!?]["']\s/,
        /—|–|\.{3}/,
    ];

    let technicalScore = 0;
    let literaryScore = 0;
    technicalPatterns.forEach(pattern => { if (pattern.test(text)) technicalScore++; });
    literaryPatterns.forEach(pattern => { if (pattern.test(text)) literaryScore++; });

    if (technicalScore >= 3) return 'technical';
    if (literaryScore >= 3) return 'literary';
    if (technicalScore > literaryScore) return 'technical';
    if (literaryScore > technicalScore) return 'literary';
    return 'general';
}

function buildYAMLRequest(text, options = {}) {
    const id = options.id || '0';
    const context = options.context || '';

    const escapedText = text
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n');
    const escapedContext = context
        ? context
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')
            .replace(/\n/g, '\\n')
        : '';

    let yaml = `- id: "${id}"\n  source: "${escapedText}"`;
    if (escapedContext) {
        yaml += `\n  context: "${escapedContext}"`;
    }
    return yaml;
}

function parseYAMLResponse(response) {
    if (!response) {
        throw new Error('Empty response from translation API');
    }

    let yamlContent = response;
    const yamlMatch = response.match(/```ya?ml\s*([\s\S]*?)```/i);
    if (yamlMatch) {
        yamlContent = yamlMatch[1].trim();
    }

    const step1Match = yamlContent.match(/step1:\s*["']?([\s\S]*?)["']?\s*(?=step2:|$)/i);
    const step2Match = yamlContent.match(/step2:\s*["']?([\s\S]*?)["']?\s*(?=$|\n-\s)/i);

    if (step1Match && step2Match) {
        return {
            step1: cleanYAMLValue(step1Match[1]),
            step2: cleanYAMLValue(step2Match[1]),
        };
    }

    const chineseMatch = response.match(/[\u4e00-\u9fa5]+[^]*?[\u4e00-\u9fa5]+/);
    if (chineseMatch) {
        console.warn('[TranslationService] YAML parsing failed, using fallback extraction');
        return {
            step1: chineseMatch[0],
            step2: chineseMatch[0],
        };
    }

    console.warn('[TranslationService] Could not parse YAML response, returning raw');
    return {
        step1: response,
        step2: response,
    };
}

function cleanYAMLValue(value) {
    if (!value) return '';
    return value
        .replace(/^["']+|["']+$/g, '')
        .replace(/\\n/g, '\n')
        .replace(/\\"/g, '"')
        .replace(/\\'/g, "'")
        .trim();
}

export async function translateWithReflection(text, options = {}) {
    if (!text || typeof text !== 'string') {
        throw new Error('Invalid text input for translation');
    }
    options.signal?.throwIfAborted?.();

    const targetLang = options.targetLang || 'Chinese';
    const domain = options.domain || detectDomain(text);
    console.log(`[TranslationService] Detected domain: ${domain}`);

    const glossaryTerms = options.glossary || findMatchingTerms(text, domain, targetLang);
    const termsPrompt = buildTermsPrompt(glossaryTerms);
    console.log(`[TranslationService] Found ${glossaryTerms.length} glossary terms`);

    const systemPrompt = buildExpertPrompt(domain, {
        targetLang,
        sourceLang: options.sourceLang || 'English',
        termsPrompt,
    });

    const yamlRequest = buildYAMLRequest(text, { context: options.context });
    const userMessage = `Translate using your two-step workflow and return YAML only:

${yamlRequest}`;

    console.log('[TranslationService] Calling LLM for translation...');
    const response = await callAI(
        [{ role: 'user', content: userMessage }],
        {
            systemPrompt,
            maxTokens: 2000,
            temperature: 0.3,
            agentId: 'muse-translation',
            ...(options.signal ? { signal: options.signal } : {}),
        }
    );
    options.signal?.throwIfAborted?.();

    if (!response) {
        throw new Error('Translation API returned no response');
    }

    const parsed = parseYAMLResponse(response);
    return {
        ...parsed,
        domain,
        rawResponse: response,
    };
}

export async function translateSimple(text, targetLang = 'Chinese', signal) {
    const systemPrompt = `You are a professional ${targetLang} translator. Return only the translated text.`;
    const response = await callAI(
        [{ role: 'user', content: text }],
        {
            systemPrompt,
            maxTokens: 1000,
            temperature: 0.3,
            agentId: 'muse-translation-fast',
            ...(signal ? { signal } : {}),
        }
    );
    signal?.throwIfAborted?.();
    return response || text;
}

export async function translateBatch(texts, options = {}) {
    if (!Array.isArray(texts) || texts.length === 0) return [];

    const concurrency = Math.max(1, Math.min(Number(options.concurrency) || 3, texts.length));
    const workerOptions = { ...options };
    delete workerOptions.concurrency;

    const results = new Array(texts.length);
    let cursor = 0;

    async function worker() {
        while (true) {
            options.signal?.throwIfAborted?.();
            const index = cursor++;
            if (index >= texts.length) return;
            results[index] = await translateWithReflection(texts[index], {
                ...workerOptions,
                id: String(index),
            });
        }
    }

    const workers = Array.from({ length: concurrency }, () => worker());
    await Promise.all(workers);
    return results;
}

export function getLanguageName(code) {
    const languages = {
        'zh': 'Chinese',
        'en': 'English',
        'ja': 'Japanese',
        'ko': 'Korean',
        'es': 'Spanish',
        'fr': 'French',
        'de': 'German',
        'ru': 'Russian',
    };
    return languages[code] || code;
}

export function detectSourceLanguage(text) {
    if (!text) return 'en';
    if (/[\u4e00-\u9fa5]/.test(text)) return 'zh';
    if (/[\u3040-\u309f\u30a0-\u30ff]/.test(text)) return 'ja';
    if (/[\uac00-\ud7af]/.test(text)) return 'ko';
    return 'en';
}

export default {
    translateWithReflection,
    translateSimple,
    translateBatch,
    detectDomain,
    getLanguageName,
    detectSourceLanguage,
};
