import { executeTool } from '../../features/chat/services/toolService';
import { getMemoryConsent, memoryEpochsCurrent } from '../memory/memoryConsent';
import { assertToolAuthorized } from '../../features/chat/services/toolAuthorization';
import { assertPostModelToolBudget } from './AIToolRouter';

const TOOL_CREDENTIAL_REDACT_RE =
    /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{12,}|tvly-[A-Za-z0-9_-]{10,})\b/gi;

function sanitizeToolErrorMessage(raw) {
    const text = typeof raw === 'string' ? raw : String(raw ?? 'Tool execution failed');
    return text.replace(TOOL_CREDENTIAL_REDACT_RE, (match) =>
        /^bearer\s+/i.test(match) ? 'Bearer [REDACTED]' : '[REDACTED]'
    );
}

function defaultIsTurnAborted(signal, error) {
    return Boolean(
        signal?.aborted ||
            error?.name === 'AbortError' ||
            error?.code === 'ABORT_ERR'
    );
}

function memoryToolEpochs(ai, toolName, args, personas) {
    if (toolName !== 'MEMORY_REQUEST' || typeof args?.target !== 'string') return null;
    const target = personas.filter(persona => typeof persona.name === 'string' && persona.name.toLowerCase() === args.target.toLowerCase());
    if (target.length !== 1 || target[0].id === ai.id) return null;
    const requester = getMemoryConsent(ai.id), other = getMemoryConsent(target[0].id);
    if (!requester || !other?.share) return null;
    return new Map([[ai.id, requester.epoch], [target[0].id, other.epoch]]);
}
function requireCurrentMemory(epochs) {
    if (!memoryEpochsCurrent(epochs)) throw Object.assign(new Error('memory_scope_revoked'), { name: 'AbortError' });
}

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
        isTurnAborted = defaultIsTurnAborted,
    } = {}
) {
    const signal = turnContext.signal;
    const callbacks = turnContext.callbacks || pipeline.callbacks;
    signal?.throwIfAborted?.();
    let toolMsgId = null;
    try {
        if (checkModelBudget) {
            assertPostModelToolBudget(toolName, turnContext);
        }
        assertToolAuthorized(ai, toolName);
        requireCurrentMemory(turnContext.memoryEpochs);
        const memoryReceipt = memoryToolEpochs(ai, toolName, args, personas);
        if (emitToolEvents) {
            toolMsgId = callbacks.onToolStart?.(chatId, ai.id, toolName, args) ?? null;
            signal?.throwIfAborted?.();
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
        requireCurrentMemory(turnContext.memoryEpochs);
        if (memoryReceipt) {
            requireCurrentMemory(memoryReceipt);
            // Keep the original consent for any previous memory output. A
            // second tool cannot overwrite an older revoked admission.
            const epochs = new Map([...(turnContext.memoryEpochs || []), ...memoryReceipt]);
            requireCurrentMemory(epochs);
            turnContext.memoryEpochs = epochs;
        }
        // Existing local education commands can return an honest domain
        // refusal instead of a storage receipt. Mark the actual tool card
        // failed, while preserving the direct user-visible result without
        // asking a provider to reattempt the refused write.
        const educationRefusal =
            (toolName === 'track_progress' && output?.startsWith?.('[Progress Not Saved]')) ||
            (toolName === 'check_prerequisites' && output?.startsWith?.('[Prerequisites Not Checked]'));
        if (educationRefusal) {
            if (emitToolEvents) callbacks.onToolEnd?.(chatId, toolMsgId, null, output);
            return { ok: false, directResult: true, output, errorMessage: output };
        }
        if (emitToolEvents) {
            callbacks.onToolEnd?.(chatId, toolMsgId, output, null);
        }
        return { ok: true, output };
    } catch (error) {
        if (isTurnAborted(signal, error)) throw error;
        const errorMessage = sanitizeToolErrorMessage(error?.message || String(error));
        if (emitToolEvents) {
            callbacks.onToolEnd?.(chatId, toolMsgId, null, errorMessage);
        }
        return { ok: false, error, errorMessage };
    }
}

export async function runPreflightToolCall(pipeline, chatId, ai, plan, personas, turnContext, maxToolResultChars) {
    const safeLimit = Number.isFinite(maxToolResultChars) && maxToolResultChars > 0
        ? maxToolResultChars
        : 4000;
    const execution = await pipeline._executeAuthorizedTool(chatId, ai, plan.name, plan.args, {
        personas,
        delegationDepth: 0,
        turnContext,
        checkModelBudget: false,
        emitToolEvents: true,
    });
    turnContext.preplannedTool = plan.name;
    if (execution.directResult) {
        turnContext.lastToolOutput = String(execution.output || '');
        turnContext.lastToolName = plan.name;
        return { role: 'user',content: `[PRECOMPUTED TOOL ERROR: ${plan.name}] ${execution.errorMessage}` };
    }
    if (execution.ok) {
        turnContext.lastToolOutput = String(execution.output || '');
        turnContext.lastToolName = plan.name;
        return {
            role: 'user',
            content: `[PRECOMPUTED TOOL RESULT: ${plan.name}]\n${turnContext.lastToolOutput.slice(0, safeLimit)}\n\nUse this result directly. Do not call another tool.`,
        };
    }
    return {
        role: 'user',
        content: `[PRECOMPUTED TOOL ERROR: ${plan.name}] ${execution.errorMessage}. Explain the limitation without retrying.`,
    };
}
