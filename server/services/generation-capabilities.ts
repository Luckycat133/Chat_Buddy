import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { ToolExecutionStatus } from '../../shared/contracts/enums.js';
import { ActionEnvelopeSchema } from '../runtime/actions/envelope.js';
import { resolveWeatherState } from '../runtime/prompts/compiler.js';
import { fetchWeather } from '../capabilities/index.js';
import { createChatCompletion, type ChatCompletionResult } from './model-gateway.js';
import {
  intentionalSilence,
  parseCompletionBubbles,
  parseEnvelopeObject,
  SEND_MESSAGE_TOOLS,
  type SendMessageBubble,
  uniqueReplyBubbles,
} from './generation-replies.js';
import { completeToolExecution, insertToolExecution } from './tool-execution-audit.js';
import { abortableReplyWork, ReplyRevokedError } from './reply-turn-registry.js';

const ToolRequestsSchema = z.object({
  tool_requests: z
    .array(
      z.object({
        toolName: z.string().min(1).max(64),
        arguments: z.record(z.string(), z.unknown()).default({}),
      }),
    )
    .max(8)
    .optional(),
});

/**
 * Best-effort extraction of the model's tool requests from a completion.
 * Never throws: a completion without a parsable JSON envelope simply has
 * no tool requests (plain-text replies stay the dominant path).
 */
export function extractToolRequests(
  content: string,
): Array<{ toolName: string; arguments: Record<string, unknown> }> {
  const envelope = parseEnvelopeObject(content);
  if (!envelope) return [];
  try {
    const parsed = ToolRequestsSchema.parse(envelope);
    return parsed.tool_requests ?? [];
  } catch {
    return [];
  }
}

/** Element schema of the shared §7.5 action envelope (single source of
 *  truth for patch validation). */
const MemoryPatchSchema = ActionEnvelopeSchema.shape.memory_patches.element;
export type MemoryPatchInput = z.infer<typeof MemoryPatchSchema>;

export interface MemoryPatchExtraction {
  accepted: MemoryPatchInput[];
  /** Patches dropped by schema validation or authorization. */
  rejected: number;
}

function proposesOwnPolicy(policy: Record<string, unknown> | undefined): boolean {
  return policy !== undefined && Object.keys(policy).length > 0;
}

/**
 * Extract `memory_patches` from a completion's JSON envelope. Each patch
 * is validated against the shared ActionEnvelopeSchema element; patches
 * that try to bring their own share/visibility policy are REJECTED
 * (§4.19: widening memory access is a human-owner decision, never a
 * model decision). Duplicates within one reply collapse by normalized
 * objective fact. Never throws.
 */
export function extractMemoryPatches(content: string): MemoryPatchExtraction {
  const envelope = parseEnvelopeObject(content);
  const raw = envelope?.['memory_patches'];
  if (!Array.isArray(raw)) return { accepted: [], rejected: 0 };

  const accepted: MemoryPatchInput[] = [];
  let rejected = 0;
  for (const candidate of raw.slice(0, 16)) {
    const parsed = MemoryPatchSchema.safeParse(candidate);
    if (!parsed.success) {
      rejected += 1;
      continue;
    }
    if (
      proposesOwnPolicy(parsed.data.sharePolicy) ||
      proposesOwnPolicy(parsed.data.visibilityPolicy)
    ) {
      rejected += 1;
      continue;
    }
    accepted.push(parsed.data);
  }

  const seen = new Set<string>();
  const deduped = accepted.filter((patch) => {
    const key = patch.objectiveFact.trim().replace(/\s+/g, ' ').toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { accepted: deduped, rejected };
}

/** Tool name for the §19 weather capability. */
const WEATHER_TOOL_NAME = 'weather';

function findWeatherRequest(
  completion: ChatCompletionResult,
): { toolName: string; arguments: Record<string, unknown> } | null {
  const fromEnvelope = extractToolRequests(completion.content).find(
    (r) => r.toolName.toLowerCase() === WEATHER_TOOL_NAME,
  );
  if (fromEnvelope) return fromEnvelope;
  const native = (completion.toolCalls ?? []).find(
    (c) => c.name.toLowerCase() === WEATHER_TOOL_NAME,
  );
  if (!native) return null;
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(
      native.arguments.length > 0 ? native.arguments : '{}',
    );
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    // Empty arguments are valid (server falls back to the default city).
  }
  return { toolName: native.name, arguments: args };
}

const WEATHER_TOOL_HINT_ENABLED =
  "Use this real tool result to answer the user's latest message now, in character. Never invent data that is not in the result.";

const WEATHER_TOOL_HINT_BLOCKED =
  "The weather tool could not provide data. Answer naturally in character: acknowledge it briefly and, when the capability is not enabled, invite the user to enable the weather capability in this app's settings (and to tell you their default city). Never invent weather data and never send the user to a system or third-party weather app.";

/**
 * One bounded weather tool round (WEB_IMPLEMENTATION §19).
 */
export async function resolveWeatherToolReply(
  db: Database,
  input: {
    conversationId: string;
    completion: ChatCompletionResult;
    system: string;
    prompt: string;
    model: string;
    signal?: AbortSignal;
    assertCurrent?: () => Promise<void>;
  },
): Promise<SendMessageBubble[] | null> {
  const weatherRequest = findWeatherRequest(input.completion);
  if (!weatherRequest) return null;

  const ensureCurrent = async () => {
    input.signal?.throwIfAborted();
    await input.assertCurrent?.();
    input.signal?.throwIfAborted();
  };
  await ensureCurrent();
  const weatherState = await resolveWeatherState(db, input.conversationId);
  const ensureConsent = async () => {
    await ensureCurrent();
    const current = await resolveWeatherState(db, input.conversationId);
    if (!current.authorized || current.humanActorId !== weatherState.humanActorId ||
        current.consentVersion !== weatherState.consentVersion) throw new ReplyRevokedError();
    input.signal?.throwIfAborted();
  };
  const requestedCity =
    typeof weatherRequest.arguments.city === 'string' &&
    weatherRequest.arguments.city.trim().length > 0
      ? weatherRequest.arguments.city.trim()
      : null;

  let toolResult: Record<string, unknown> = { status: 'error', detail: 'Weather result not confirmed' };
  let toolSucceeded = false;
  if (weatherState.authorized && weatherState.requiresExplicitCity && !requestedCity) {
    toolResult = {
      status: 'city_needed',
      detail: 'Ask which city to look up in this conversation.',
    };
  } else if (!weatherState.authorized) {
    toolResult = {
      status: 'not_enabled',
      detail: 'The user has not enabled the weather capability, so no weather data was fetched.',
    };
    if (weatherState.humanActorId) {
      await ensureCurrent();
      await insertToolExecution(db, {
        actorId: weatherState.humanActorId,
        conversationId: input.conversationId,
        toolName: WEATHER_TOOL_NAME,
        arguments: { city: requestedCity },
        permissionState: ToolExecutionStatus.Requested,
        result: toolResult,
      });
    }
  } else {
    const city = requestedCity ?? weatherState.defaultCity;
    await ensureConsent();
    const executionId = await insertToolExecution(db, {
      actorId: weatherState.humanActorId!,
      conversationId: input.conversationId,
      toolName: WEATHER_TOOL_NAME,
      arguments: { city },
      permissionState: ToolExecutionStatus.Confirmed,
    });
    const recordUnconfirmed = async () => completeToolExecution(db, executionId, {
      result: { error: 'reply_cancelled_or_revoked' },
      permissionState: ToolExecutionStatus.Failed,
    });
    try {
      await ensureConsent();
    } catch (err) {
      await recordUnconfirmed();
      throw err;
    }
    let observation: Awaited<ReturnType<typeof fetchWeather>> | null = null;
    try {
      observation = await abortableReplyWork(input.signal, () => fetchWeather({ city: city ?? undefined }, input.signal));
    } catch (err) {
      if (input.signal?.aborted || err instanceof ReplyRevokedError) {
        // The request may already have reached its provider; record that
        // the result is unconfirmed, not that the external call never ran.
        await recordUnconfirmed();
        throw err;
      }
      const detail = err instanceof Error ? err.message : String(err);
      toolResult = { status: 'error', detail };
      await completeToolExecution(db, executionId, {
        result: { error: detail },
        permissionState: ToolExecutionStatus.Failed,
      });
    }
    if (observation) {
      // A failed authority read is never mislabeled as a provider failure
      // or followed by a successful audit of withdrawn private data.
      try { await ensureConsent(); } catch (err) {
        await recordUnconfirmed();
        throw err;
      }
      toolResult = { status: 'ok', weather: observation };
      toolSucceeded = true;
      await completeToolExecution(db, executionId, {
        result: { ...observation },
        permissionState: ToolExecutionStatus.Succeeded,
      });
    }
  }

  await ensureCurrent();
  if (weatherState.authorized) await ensureConsent();
  const toolPrompt = [
    input.prompt,
    '# Tool result (weather)',
    JSON.stringify(toolResult),
    toolSucceeded ? WEATHER_TOOL_HINT_ENABLED : WEATHER_TOOL_HINT_BLOCKED,
  ].join('\n');

  const followUp = await abortableReplyWork(input.signal, () => createChatCompletion({
    model: input.model, system: input.system, prompt: toolPrompt, maxTokens: 2048,
    tools: SEND_MESSAGE_TOOLS, signal: input.signal,
    beforeAttempt: weatherState.authorized ? ensureConsent : ensureCurrent,
  }));
  await ensureCurrent();
  if (weatherState.authorized) await ensureConsent();
  if (intentionalSilence(followUp)) return [];
  const bubbles = parseCompletionBubbles(followUp);
  // Never fall back to unverified draft weather content, nor execute the
  // same tool again just because the post-tool provider answer was empty.
  if (!bubbles.length) throw new Error('Weather follow-up did not provide a reply');
  return bubbles;
}

export interface ResolvedCompletionReply {
  bubbles: SendMessageBubble[];
  memoryPatches: MemoryPatchExtraction;
  silent?: boolean;
  toolRoundUsed?: boolean;
}

/**
 * Turn one completion into final reply bubbles plus its proposed memory
 * patches, running at most one authorization-gated weather tool round.
 */
export async function resolveReplyFromCompletion(
  db: Database,
  input: {
    conversationId: string;
    completion: ChatCompletionResult;
    system: string;
    prompt: string;
    model: string;
    burstContents: string[];
    signal?: AbortSignal;
    assertCurrent?: () => Promise<void>;
  },
): Promise<ResolvedCompletionReply> {
  const memoryPatches = extractMemoryPatches(input.completion.content);
  const weatherBubbles = await resolveWeatherToolReply(db, {
    conversationId: input.conversationId,
    completion: input.completion,
    system: input.system,
    prompt: input.prompt,
    model: input.model,
    signal: input.signal,
    assertCurrent: input.assertCurrent,
  });
  if (weatherBubbles?.length === 0) return { bubbles: [], memoryPatches: { accepted: [], rejected: 0 }, silent: true };
  const bubbles = weatherBubbles ?? parseCompletionBubbles(input.completion);
  return { bubbles: uniqueReplyBubbles(bubbles, input.burstContents), memoryPatches, toolRoundUsed: weatherBubbles !== null };
}
