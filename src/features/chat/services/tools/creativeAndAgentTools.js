import { callAI } from '../chatService';
import { generateMomentsImage, isMiniMaxConfigured } from '../../../../services/minimaxService';
import { cloudEnabled, getCloud } from '../../../../api/cloud-adapter';
import { requestMemory } from '../../../../core/memory/MemoryExchange';

export async function executeInSandbox(code, language = 'javascript') {
    if (!code) return 'Error: No code provided';
    return `[Code Execution Disabled]\n${language} code is not executed in the browser. Use a trusted, isolated runtime outside Chat Buddy.`;
}

export function mockSearchDocs(query) {
    return `[Documentation Search for "${query}"]
1. Official Guide: ${query} usage and parameters
2. API Reference: Method signatures for ${query}`;
}

export function mockAnalyzeCode(_code) {
    return `[Static Analysis]
- Complexity: Low
- Maintainability: High
- Potential Issues: None detected`;
}

export async function executeGenerateImage(args, signal) {
    const { prompt } = args;
    if (!prompt) return '[Image Generation Error] No prompt provided';
    signal?.throwIfAborted?.();

    if (cloudEnabled()) {
        try {
            const result = await getCloud().generateImage({
                prompt,
                ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
            });
            signal?.throwIfAborted?.();
            const image = result.images?.[0];
            if (!image) throw new Error('Cloud image provider returned no image');
            return `[IMG:${image}]`;
        } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') throw err;
            return `[Image Generation Error] ${err?.message || String(err)}`;
        }
    }

    if (isMiniMaxConfigured()) {
        try {
            const result = await generateMomentsImage(
                prompt,
                { id: 'agent-pixel', name: 'Pixel', style: args.style || 'creative' },
                null,
                { aspectRatio: args.aspectRatio || '1:1', promptOptimizer: true }
            );
            signal?.throwIfAborted?.();
            return `[IMG:${result.imageUrl}]`;
        } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') throw err;
            return `[Image Generation Error] ${err?.message || String(err)}`;
        }
    }

    return '[Image Generation Error] No image provider is configured.';
}

export function executeColorPalette(args) {
    const { mood, baseColor, count = 5 } = args;

    const palettes = {
        warm: ['#FF6B6B', '#FF8E53', '#FFCD56', '#FFD93D', '#FFC857'],
        cool: ['#4ECDC4', '#44A08D', '#96C93D', '#00B4DB', '#0083B0'],
        dark: ['#2C3E50', '#34495E', '#7F8C8D', '#95A5A6', '#BDC3C7'],
        pastel: ['#FFB3BA', '#FFDFBA', '#FFFFBA', '#BAFFC9', '#BAE1FF'],
        vibrant: ['#FF006E', '#FB5607', '#FFBE0B', '#8338EC', '#3A86FF'],
        nature: ['#2D5016', '#538D22', '#73A942', '#AAD576', '#D4F1AC'],
        ocean: ['#006D77', '#83C5BE', '#EDF6F9', '#FFDDD2', '#E29578'],
        sunset: ['#FF595E', '#FFCA3A', '#8AC926', '#1982C4', '#6A4C93'],
    };

    const safeCount = Math.max(1, Math.min(Number(count) || 5, 8));
    const normalizedBase = /^#[0-9a-f]{6}$/i.test(baseColor || '')
        ? baseColor.toUpperCase()
        : null;
    const selected = [...(palettes[mood] || palettes.warm)];
    if (normalizedBase) selected[0] = normalizedBase;

    const roles = ['主色', '辅助色', '强调色', '浅背景', '深色文字', '次要强调', '边框', '状态色'];
    const colors = selected.slice(0, safeCount);
    while (colors.length < safeCount) {
        colors.push(selected[colors.length % selected.length]);
    }

    return `## ${mood || 'warm'} 配色方案

${colors.map((color, index) => `${index + 1}. **${roles[index]}**: ${color}`).join('\n')}

快速复制：${colors.join(', ')}

建议先用主色、浅背景和深色文字搭建层级，再用强调色控制在关键操作上。`;
}

export async function executeMemoryRequest(args, personas, requesterId = '__unknown__') {
    const { target, topic } = args;
    if (!target || !topic) {
        return '[MEMORY_REQUEST Error] Missing required fields: target and topic.';
    }
    return requestMemory(requesterId, target, topic, personas);
}

export async function executeDelegateTask(args, personas, depth = 0, signal) {
    const { agentId, prompt } = args;

    if (!agentId || !prompt) {
        return '[Delegate Error] Missing required fields: agentId and prompt.';
    }
    if (depth >= 2) {
        return '[Delegate Error] Maximum delegation depth reached (2). Cannot delegate further.';
    }

    const targetAgent = personas.find((p) => p.id === agentId);
    if (!targetAgent) {
        return `[Delegate Error] Agent "${agentId}" not found.`;
    }

    console.log(`[ToolService] Delegating to ${targetAgent.name}: "${prompt.slice(0, 80)}..."`);

    try {
        const systemPrompt = targetAgent.systemPrompt ||
            `You are ${targetAgent.name}, a specialized AI assistant. ${targetAgent.personality || ''}`;

        const result = await callAI(
            [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: prompt },
            ],
            { agentId, maxTokens: 800, temperature: 0.7, ...(signal ? { signal } : {}) }
        );
        signal?.throwIfAborted?.();
        if (!result) return `[Delegate Error] ${targetAgent.name} did not respond.`;

        return `[Delegated response from ${targetAgent.name}]\n${result}`;
    } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError') throw e;
        return `[Delegate Error] ${targetAgent.name} failed: ${e.message}`;
    }
}
