import { callAI } from '../chatService';
import { translateWithReflection, detectDomain } from '../../../../services/ai/translationService';
import { getCombinedGlossary } from '../../../../data/glossary';

export async function executeAITranslate(text, targetLang = 'Chinese', signal) {
    const systemPrompt = `You are a professional translator.
1. Translate directly
2. Polish for naturalness
3. Return ONLY the final translation`;

    const result = await callAI(
        [{ role: 'user', content: `Translate into ${targetLang}:\n${text}` }],
        { systemPrompt, maxTokens: 1000, temperature: 0.3, ...(signal ? { signal } : {}) }
    );
    signal?.throwIfAborted?.();
    return result || '[Translation Failed]';
}

export async function executeGrammarCheck(text, signal) {
    if (!text) return '[Grammar Check Error] No text provided';

    const systemPrompt = `You are a professional grammar checker and writing coach.
Analyze the provided text for:
1. Grammar errors (subject-verb agreement, tense issues, etc.)
2. Spelling mistakes
3. Punctuation errors
4. Style improvements (clarity, conciseness, word choice)

For each issue found:
- Quote the problematic text
- Provide the correction
- Briefly explain why

If no issues found, simply confirm: "No grammar issues found. The text looks good!"

Format your response clearly with markdown.`;

    try {
        const result = await callAI(
            [{ role: 'user', content: text }],
            { systemPrompt, maxTokens: 600, temperature: 0.2, ...(signal ? { signal } : {}) }
        );
        signal?.throwIfAborted?.();
        return `## Grammar Check Results

${result}`;
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        console.error('[Grammar Check Error]', error);
        return `[Grammar Check Error] ${error.message}`;
    }
}

export async function executeDataAnalysis(args, signal) {
    const { data, type = 'general' } = args;
    if (!data) return '[Data Analysis Error] No data provided';

    const systemPrompt = `You are a data analyst. Analyze the provided data and provide:
1. Summary statistics (count, average, min, max if numeric)
2. Key patterns or trends
3. Notable observations
4. Suggestions for further analysis

Format your response clearly with markdown. Be concise but thorough.`;

    try {
        const dataStr = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
        const result = await callAI(
            [{ role: 'user', content: `Analyze this ${type} data:\n${dataStr}` }],
            { systemPrompt, maxTokens: 800, temperature: 0.3, ...(signal ? { signal } : {}) }
        );
        signal?.throwIfAborted?.();
        return `## Data Analysis Results

${result}`;
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        console.error('[Data Analysis Error]', error);
        return `[Data Analysis Error] ${error.message}`;
    }
}

export async function executeImmersiveTranslate(args, signal) {
    const { text, targetLang = 'Chinese', domain, context } = args;

    if (!text) {
        return '[Translation Error] No text provided. Please provide text to translate.';
    }

    try {
        console.log('[ImmersiveTranslate] Starting translation...');

        const detectedDomain = domain || detectDomain(text);
        const glossary = getCombinedGlossary(detectedDomain, targetLang === 'Chinese' ? 'zh' : 'en');

        const result = await translateWithReflection(text, {
            targetLang,
            domain: detectedDomain,
            glossary,
            context,
            ...(signal ? { signal } : {}),
        });
        signal?.throwIfAborted?.();

        const domainLabels = {
            technical: '技术文档 (Technical)',
            literary: '文学作品 (Literary)',
            general: '通用文本 (General)',
            bilingual: '双语混合 (Bilingual)',
        };

        return `📚 **沉浸式翻译完成** | Immersive Translation Complete

🏷️ **检测领域**: ${domainLabels[result.domain] || result.domain}
📝 **术语约束**: ${glossary.length} 个术语已应用

---

### Step 1: 直译 (Literal Translation)
> ${result.step1}

---

### Step 2: 润色 (Polished Translation)
> ${result.step2}

---

💡 *Step 2 是推荐的最终译文*`;
    } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        console.error('[ImmersiveTranslate] Error:', error);
        return `[Translation Error] ${error.message}

请检查：
1. API 密钥是否已配置
2. 网络连接是否正常
3. 输入文本是否有效`;
    }
}

export function detectContentDomain(text) {
    if (!text) {
        return '[Domain Detection Error] No text provided.';
    }

    const domain = detectDomain(text);

    const descriptions = {
        technical: '**技术文档** - 检测到代码、API术语或Markdown格式。将保留代码块和技术术语不翻译。',
        literary: '**文学作品** - 检测到叙事性内容、对话或情感表达。将注重文化适配和情感传递。',
        general: '**通用文本** - 未检测到明显特征。将使用平衡的翻译策略。',
    };

    return `🔍 **内容领域检测** | Content Domain Detection

检测结果: ${descriptions[domain]}

---

📊 **推荐翻译策略**:
- 领域: \`${domain}\`
- 专家: ${domain === 'technical' ? '技术文档专家' : domain === 'literary' ? '文学意译专家' : '通用翻译专家'}

💡 您可以在翻译时指定 \`domain\` 参数来覆盖自动检测。`;
}
