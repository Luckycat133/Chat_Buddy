import { executeTool } from '../../features/chat/services/toolService';
import { assertToolAuthorized } from '../../features/chat/services/toolAuthorization';
import { assertPostModelToolBudget } from './AIToolRouter';

export async function executeAuthorizedToolCall(
    pipeline,
    chatId,
    ai,
    toolName,
    args,
    {
        personas = [],
        delegationDepth,
        turnContext = {},
        checkModelBudget = false,
        emitToolEvents = true,
        isTurnAborted,
    } = {}
) {
    const signal = turnContext.signal;
    signal?.throwIfAborted?.();
    let toolMsgId = null;
    try {
        if (checkModelBudget) {
            assertPostModelToolBudget(toolName, turnContext);
        }
        assertToolAuthorized(ai, toolName);
        if (emitToolEvents) {
            toolMsgId = pipeline.callbacks.onToolStart?.(chatId, ai.id, toolName, args) ?? null;
        }
        const extras = {
            personas,
            requesterId: ai.id,
            ...(delegationDepth !== undefined ? { delegationDepth } : {}),
            ...(signal ? { signal } : {}),
        };
        const output = await executeTool(toolName, args, extras);
        if (signal?.aborted) {
            throw signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
        }
        if (emitToolEvents) {
            pipeline.callbacks.onToolEnd?.(chatId, toolMsgId, output, null);
        }
        return { ok: true, output };
    } catch (error) {
        if (isTurnAborted(signal, error)) throw error;
        const errorMessage = error?.message || String(error);
        if (emitToolEvents) {
            pipeline.callbacks.onToolEnd?.(chatId, toolMsgId, null, errorMessage);
        }
        return { ok: false, error, errorMessage };
    }
}

export async function runPreflightToolCall(pipeline, chatId, ai, plan, personas, turnContext, maxToolResultChars) {
    const execution = await pipeline._executeAuthorizedTool(chatId, ai, plan.name, plan.args, {
        personas,
        delegationDepth: 0,
        turnContext,
        checkModelBudget: false,
        emitToolEvents: true,
    });
    turnContext.preplannedTool = plan.name;
    if (execution.ok) {
        turnContext.lastToolOutput = String(execution.output || '');
        turnContext.lastToolName = plan.name;
        return {
            role: 'user',
            content: `[PRECOMPUTED TOOL RESULT: ${plan.name}]\n${turnContext.lastToolOutput.slice(0, maxToolResultChars)}\n\nUse this result directly. Do not call another tool.`,
        };
    }
    return {
        role: 'user',
        content: `[PRECOMPUTED TOOL ERROR: ${plan.name}] ${execution.errorMessage}. Explain the limitation without retrying.`,
    };
}
