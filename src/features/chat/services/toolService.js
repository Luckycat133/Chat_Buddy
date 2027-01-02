/**
 * Tool Service — Authorization-gated dispatcher routing AI tool calls to
 * focused domain tool modules with AbortSignal propagation.
 */

import { assertToolAuthorized } from './toolAuthorization';
import {
    checkPrerequisitesTool,
    executeMathTool,
    generateQuizTool,
    trackProgressTool,
} from './tools/educationTools';
import {
    executeCiteSources,
    executeDeepResearch,
    executeFactCheck,
    executeSonarSearch,
    executeTavilyNewsSearch,
    executeTavilyWebSearch,
    filterOpenRouterFreeComparisonResults,
} from './tools/researchTools';
import {
    detectContentDomain,
    executeAITranslate,
    executeDataAnalysis,
    executeGrammarCheck,
    executeImmersiveTranslate,
} from './tools/writingTools';
import {
    executeColorPalette,
    executeDelegateTask,
    executeGenerateImage,
    executeInSandbox,
    executeMemoryRequest,
    mockAnalyzeCode,
    mockSearchDocs,
} from './tools/creativeAndAgentTools';

export { filterOpenRouterFreeComparisonResults } from './tools/researchTools';

const TOOL_HANDLERS = {
    // Sensei Education Tools
    check_prerequisites: (args) => checkPrerequisitesTool(args.topic),
    execute_math: (args) => executeMathTool(args.expression),
    generate_quiz: (args, extras) => generateQuizTool(args.topic, extras.signal),
    track_progress: (args, extras) => trackProgressTool(args.topic, args.status, args.misconception, extras.signal),

    // Programming Tools
    run_code: (args) => executeInSandbox(args.code, args.language || 'javascript'),
    search_docs: (args) => mockSearchDocs(args.query),
    analyze_code: (args) => mockAnalyzeCode(args.code),

    // Writing & Immersive Translation Tools
    check_grammar: (args, extras) => executeGrammarCheck(args.text, extras.signal),
    translate: (args, extras) => executeAITranslate(args.text, args.targetLanguage, extras.signal),
    immersive_translate: (args, extras) => executeImmersiveTranslate(args, extras.signal),
    detect_content_domain: (args) => detectContentDomain(args.text),

    // Research & Tavily Tools
    web_search: (args, extras) => executeTavilyWebSearch(args.query, args.options, extras.signal),
    tavily_search: (args, extras) => executeTavilyWebSearch(args.query, args, extras.signal),
    tavily_news: (args, extras) => executeTavilyNewsSearch(args.query, args, extras.signal),
    analyze_data: (args, extras) => executeDataAnalysis(args, extras.signal),
    sonar_search: (args, extras) => executeSonarSearch(args.query, args.domains, args.recency, extras.signal),
    deep_research: (args, extras) => executeDeepResearch(args.query, args.depth, extras.signal),
    fact_check: (args, extras) => executeFactCheck(args.claim, extras.signal),
    cite_sources: (args) => executeCiteSources(args.sources, args.format),

    // Emotional Tools
    breathing_exercise: () =>
        "Let's take a deep breath in... [hold for 4s]... and breathe out... [hold for 4s]. Repeat 3 times.",
    mood_tracking: (args) => 'Mood logged: ' + (args.mood || 'Neutral'),

    // Creative & Multi-Agent Tools
    generate_image: (args, extras) => executeGenerateImage(args, extras.signal),
    color_palette: (args) => executeColorPalette(args),
    MEMORY_REQUEST: (args, extras) =>
        executeMemoryRequest(args, extras.personas || [], extras.requesterId || '__unknown__'),
    delegate_task: (args, extras) =>
        executeDelegateTask(args, extras.personas || [], extras.delegationDepth || 0, extras.signal),
};

export async function executeTool(toolName, args = {}, extras = {}) {
    extras.signal?.throwIfAborted?.();
    const requester = (extras.personas || []).find((persona) => persona.id === extras.requesterId);
    assertToolAuthorized(requester, toolName);

    console.log(`[ToolService] Executing ${toolName} with args:`, args);

    const handler = TOOL_HANDLERS[toolName];
    if (!handler) {
        return `Error: Tool '${toolName}' not found.`;
    }

    try {
        return await handler(args, extras);
    } catch (error) {
        if (extras.signal?.aborted || error?.name === 'AbortError') {
            throw error;
        }
        console.error(`[ToolService] Error executing ${toolName}:`, error);
        return `Error: ${error.message}`;
    }
}

export default executeTool;
