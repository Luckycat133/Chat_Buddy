/**
 * Tool Service — Authorization-gated dispatcher routing AI tool calls to
 * focused domain tool modules.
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
    generate_quiz: (args) => generateQuizTool(args.topic),
    track_progress: (args) => trackProgressTool(args.topic, args.status, args.misconception),

    // Programming Tools
    run_code: (args) => executeInSandbox(args.code, args.language || 'javascript'),
    search_docs: (args) => mockSearchDocs(args.query),
    analyze_code: (args) => mockAnalyzeCode(args.code),

    // Writing & Immersive Translation Tools
    check_grammar: (args) => executeGrammarCheck(args.text),
    translate: (args) => executeAITranslate(args.text, args.targetLanguage),
    immersive_translate: (args) => executeImmersiveTranslate(args),
    detect_content_domain: (args) => detectContentDomain(args.text),

    // Research & Tavily Tools
    web_search: (args) => executeTavilyWebSearch(args.query, args.options),
    tavily_search: (args) => executeTavilyWebSearch(args.query, args),
    tavily_news: (args) => executeTavilyNewsSearch(args.query, args),
    analyze_data: (args) => executeDataAnalysis(args),
    sonar_search: (args) => executeSonarSearch(args.query, args.domains, args.recency),
    deep_research: (args) => executeDeepResearch(args.query, args.depth),
    fact_check: (args) => executeFactCheck(args.claim),
    cite_sources: (args) => executeCiteSources(args.sources, args.format),

    // Emotional Tools
    breathing_exercise: () =>
        "Let's take a deep breath in... [hold for 4s]... and breathe out... [hold for 4s]. Repeat 3 times.",
    mood_tracking: (args) => 'Mood logged: ' + (args.mood || 'Neutral'),

    // Creative & Multi-Agent Tools
    generate_image: (args) => executeGenerateImage(args),
    color_palette: (args) => executeColorPalette(args),
    MEMORY_REQUEST: (args, extras) =>
        executeMemoryRequest(args, extras.personas || [], extras.requesterId || '__unknown__'),
    delegate_task: (args, extras) =>
        executeDelegateTask(args, extras.personas || [], extras.delegationDepth || 0),
};

/**
 * Execute a named tool with provided arguments.
 * @param {string} toolName
 * @param {Object} args
 * @param {Object} [extras]
 * @returns {Promise<string>} Tool output
 */
export async function executeTool(toolName, args = {}, extras = {}) {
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
        console.error(`[ToolService] Error executing ${toolName}:`, error);
        return `Error: ${error.message}`;
    }
}

export default executeTool;
