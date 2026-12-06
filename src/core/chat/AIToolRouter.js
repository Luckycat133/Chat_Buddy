export * from './AIToolIntent';
export * from './AIToolResponseFormatter';
import { assertPostModelToolBudget } from './AIToolIntent';


/**
 * Execute one parsed ReAct tool turn (native tool_calls, inline [TOOL_CALL],
 * or [MEMORY_REQUEST]) and return the next pipeline action.
 */
export async function executeReActToolTurn({
    chatId,
    ai,
    depth,
    personas,
    turnContext,
    nativeToolCalls,
    toolMatch,
    memReqMatch,
    maxToolResultChars = 6000,
    executeAuthorizedTool,
    onToolEnd,
    logFn,
    isAbortedError,
}) {
    if (nativeToolCalls && nativeToolCalls.length > 0) {
        const toolHistory = [];
        let nativeToolError = null;

        for (const toolCall of nativeToolCalls) {
            logFn(`[Native Tool Call] ${toolCall.name}`, toolCall.args);
            toolHistory.push({
                role: 'assistant',
                content: `[TOOL_CALL: ${toolCall.name} ${JSON.stringify(toolCall.args)}]`,
            });
            const execution = await executeAuthorizedTool(chatId, ai, toolCall.name, toolCall.args, {
                personas,
                delegationDepth: depth,
                turnContext,
                checkModelBudget: true,
                emitToolEvents: true,
            });
            if (execution.ok) {
                turnContext.lastToolOutput = execution.output;
                turnContext.lastToolName = toolCall.name;
                toolHistory.push({
                    role: 'user',
                    content: `[TOOL_RESULT for ${toolCall.name}]\n${String(execution.output || '').slice(0, maxToolResultChars)}\n\n`
                        + 'Treat the expression and result as authoritative. Quote the full value after `Result:` at least once, without rounding or changing digits; if `Simplified:` is present, preserve that exact symbolic form too. '
                        + 'A rounded approximation may appear only after the exact value. Preserve the exact operation and any units; do not relabel it as a different formula. '
                        + 'For geometry, explicitly distinguish area, circumference, and volume. If the real-world meaning is ambiguous, state only the verified arithmetic result. '
                        + 'Answer the user using this result. Do not call another tool.',
                });
            } else {
                logFn('[Native Tool Error]', execution.error);
                turnContext.lastToolOutput = `工具执行失败：${execution.errorMessage}`;
                nativeToolError = turnContext.lastToolOutput;
                toolHistory.push({ role: 'user', content: `[TOOL_ERROR]: ${execution.errorMessage}` });
            }
        }

        if (nativeToolError) {
            return { action: 'final', response: nativeToolError };
        }
        return { action: 'continue', toolHistory };
    }

    if (toolMatch) {
        const [, toolName, argsStr] = toolMatch;
        logFn(`[Tool Call] ${toolName}`, argsStr);
        try {
            const args = JSON.parse(argsStr);
            const execution = await executeAuthorizedTool(chatId, ai, toolName, args, {
                personas,
                delegationDepth: depth,
                turnContext,
                checkModelBudget: true,
                emitToolEvents: true,
            });
            if (!execution.ok) {
                logFn('[Tool Error]', execution.error);
                turnContext.lastToolOutput = `工具执行失败：${execution.errorMessage}`;
                return { action: 'final', response: turnContext.lastToolOutput };
            }
            turnContext.lastToolOutput = execution.output;
            turnContext.lastToolName = toolName;
            return { action: 'final', response: execution.output };
        } catch (error) {
            if (isAbortedError(error)) throw error;
            logFn('[Tool Error]', error);
            onToolEnd?.(chatId, null, null, error.message);
            turnContext.lastToolOutput = `工具执行失败：${error.message}`;
            return { action: 'final', response: turnContext.lastToolOutput };
        }
    }

    if (memReqMatch) {
        const targetName = memReqMatch[1].trim();
        const topic = memReqMatch[2].trim();
        logFn(`[Memory Request] ${ai.name} → ${targetName} about "${topic}"`);

        const execution = await executeAuthorizedTool(
            chatId,
            ai,
            'MEMORY_REQUEST',
            { target: targetName, topic },
            {
                personas,
                turnContext,
                checkModelBudget: false,
                emitToolEvents: false,
            }
        );
        if (!execution.ok) {
            logFn('[Memory Request Error]', execution.error);
            turnContext.lastToolOutput = `记忆请求失败：${execution.errorMessage}`;
            return { action: 'final', response: turnContext.lastToolOutput };
        }
        turnContext.lastToolOutput = execution.output;
        return { action: 'final', response: execution.output };
    }

    return null;
}
