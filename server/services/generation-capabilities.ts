import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { toolExecutions } from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { ToolExecutionStatus } from '../../shared/contracts/enums.js';
import { ActionEnvelopeSchema } from '../runtime/actions/envelope.js';
import { resolveWeatherState } from '../runtime/prompts/compiler.js';
import { fetchWeather } from '../capabilities/index.js';
import { createChatCompletion, type ChatCompletionResult } from './model-gateway.js';
import {
  parseCompletionBubbles,
  parseEnvelopeObject,
  SEND_MESSAGE_TOOLS,
  type SendMessageBubble,
  uniqueReplyBubbles,
} from './generation-replies.js';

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
      // Authorization rejection: the model may record what it observed,
      // but never decide who else may see it.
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
  // Duplicates are quiet drops (去重), not rejections (拒绝).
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

/** Audit row per §11: every capability attempt is provable. */
async function recordWeatherExecution(
  db: Database,
  input: {
    conversationId: string;
    humanActorId: string;
    city: string | null;
    permissionState: ToolExecutionStatus;
    result: Record<string, unknown> | null;
  },
): Promise<string> {
  const id = newId<string>();
  await db.insert(toolExecutions).values({
    id,
    requestingActorId: input.humanActorId,
    targetHumanActorId: input.humanActorId,
    conversationId: input.conversationId,
    toolName: WEATHER_TOOL_NAME,
    arguments: { city: input.city },
    permissionState: input.permissionState,
    ...(input.result ? { result: input.result } : {}),
  });
  return id;
}

async function completeWeatherExecution(
  db: Database,
  id: string,
  update: {
    result: Record<string, unknown>;
    permissionState: ToolExecutionStatus;
  },
): Promise<void> {
  await db
    .update(toolExecutions)
    .set({
      result: update.result,
      completedAt: new Date(),
      permissionState: update.permissionState,
    })
    .where(eq(toolExecutions.id, id));
}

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
  },
): Promise<SendMessageBubble[] | null> {
  const weatherRequest = findWeatherRequest(input.completion);
  if (!weatherRequest) return null;

  const weatherState = await resolveWeatherState(db, input.conversationId);
  const requestedCity =
    typeof weatherRequest.arguments.city === 'string' &&
    weatherRequest.arguments.city.trim().length > 0
      ? weatherRequest.arguments.city.trim()
      : null;

  let toolResult: Record<string, unknown>;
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
      await recordWeatherExecution(db, {
        conversationId: input.conversationId,
        humanActorId: weatherState.humanActorId,
        city: requestedCity,
        permissionState: ToolExecutionStatus.Requested,
        result: toolResult,
      });
    }
  } else {
    const city = requestedCity ?? weatherState.defaultCity;
    const executionId = await recordWeatherExecution(db, {
      conversationId: input.conversationId,
      humanActorId: weatherState.humanActorId!,
      city,
      permissionState: ToolExecutionStatus.Confirmed,
      result: null,
    });
    try {
      const weather = await fetchWeather({
        city: city ?? undefined,
      });
      toolResult = { status: 'ok', weather };
      toolSucceeded = true;
      await completeWeatherExecution(db, executionId, {
        result: { ...weather },
        permissionState: ToolExecutionStatus.Succeeded,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      toolResult = { status: 'error', detail };
      await completeWeatherExecution(db, executionId, {
        result: { error: detail },
        permissionState: ToolExecutionStatus.Failed,
      });
    }
  }

  const toolPrompt = [
    input.prompt,
    '# Tool result (weather)',
    JSON.stringify(toolResult),
    toolSucceeded ? WEATHER_TOOL_HINT_ENABLED : WEATHER_TOOL_HINT_BLOCKED,
  ].join('\n');

  try {
    const followUp = await createChatCompletion({
      model: input.model,
      system: input.system,
      prompt: toolPrompt,
      maxTokens: 2048,
      tools: SEND_MESSAGE_TOOLS,
    });
    return parseCompletionBubbles(followUp);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'unknown';
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'weather_tool_followup_failed',
        detail,
      }),
    );
    return null;
  }
}

export interface ResolvedCompletionReply {
  bubbles: SendMessageBubble[];
  memoryPatches: MemoryPatchExtraction;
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
  },
): Promise<ResolvedCompletionReply> {
  const memoryPatches = extractMemoryPatches(input.completion.content);
  const weatherBubbles = await resolveWeatherToolReply(db, {
    conversationId: input.conversationId,
    completion: input.completion,
    system: input.system,
    prompt: input.prompt,
    model: input.model,
  });
  const bubbles = weatherBubbles?.length
    ? weatherBubbles
    : parseCompletionBubbles(input.completion);
  return { bubbles: uniqueReplyBubbles(bubbles, input.burstContents), memoryPatches };
}
