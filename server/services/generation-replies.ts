/** Convert model replies into the chat bubbles used by the generation service. */
import { z } from 'zod';
import type { ChatCompletionResult } from './model-gateway.js';

interface EnvelopeMessages {
  messages?: unknown;
  /** Some models put the whole reply here instead of messages[]. */
  message?: unknown;
}

interface EnvelopeMessageEntry {
  text?: unknown;
  content?: unknown;
}

/**
 * Parse the (optionally fenced) JSON envelope object out of a completion.
 * Returns null when the content is not a JSON object envelope. Shared by
 * reply bubble parsing, tool-request extraction, and memory-patch extraction.
 */
export function parseEnvelopeObject(content: string): Record<string, unknown> | null {
  const trimmed = content.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1]! : trimmed;
  if (!candidate.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Split one long plain-text reply into multiple chat bubbles, the way a
 * real person texts: blank-line separated thoughts become their own
 * bubbles; a single wall-of-text is split at sentence boundaries into at
 * most 3 parts. Short replies stay untouched.
 */
export function splitPlainReplyIntoBubbles(text: string): string[] {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (paragraphs.length <= 1) {
    const single = paragraphs[0] ?? text.trim();
    // One dense block: split at sentence enders only when it reads long.
    if (single.length <= 44) return single.length > 0 ? [single] : [];
    const sentences = single.match(/[^。！？!?～….]+[。！？!?～….]+\s*|[^。！？!?～….]+$/g) ?? [single];
    if (sentences.length < 2) return [single];
    const parts: string[] = [];
    let current = '';
    for (const sentence of sentences) {
      if (current && (current + sentence).length > 44) {
        parts.push(current.trim());
        current = sentence;
      } else {
        current += sentence;
      }
    }
    if (current.trim()) parts.push(current.trim());
    return parts.slice(0, 3);
  }
  return paragraphs.slice(0, 4);
}

/**
 * Best-effort parse of the JSON envelope the output schema requests.
 * Accepts `{text}` or `{content}` string fields per message; anything
 * not matching falls back to plain text split into chat bubbles.
 */
/** Exact legacy silence marker is an intentional no-reply result, not
 * an empty/failed provider response. Do not honor it over native bubbles. */
export function intentionalSilence(completion: ChatCompletionResult): boolean {
  return completion.content.trim() === '[SILENCE]' && !completion.toolCalls?.length;
}

export function parseReplyContent(content: string): string[] {
  const parsed = parseEnvelopeObject(content) as EnvelopeMessages | null;
  if (parsed) {
    if (Array.isArray(parsed.messages)) {
      const texts = parsed.messages
        .filter(
          (m): m is string | EnvelopeMessageEntry =>
            typeof m === 'string' ||
            (typeof m === 'object' &&
              m !== null &&
              (typeof (m as EnvelopeMessageEntry).text === 'string' ||
                typeof (m as EnvelopeMessageEntry).content === 'string')),
        )
        .map((m) => {
          if (typeof m === 'string') return m;
          const t =
            typeof m.text === 'string'
              ? m.text
              : typeof m.content === 'string'
                ? m.content
                : '';
          return t.trim();
        })
        .filter((t) => t.length > 0);
      if (texts.length > 0) return texts;
    }
    if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
      return [parsed.message.trim()];
    }
    // A recognized envelope with no displayable messages is not itself a
    // chat bubble (it may contain memory patches or tool arguments).
    if ('messages' in parsed || 'message' in parsed || 'tool_requests' in parsed || 'memory_patches' in parsed) return [];
  }
  if (content.trim() === '[SILENCE]') return [];
  return splitPlainReplyIntoBubbles(content.trim());
}

/**
 * Drop model replies that exactly echo a message already in the burst.
 * Some models restate the user's line as the first envelope entry.
 */
export function filterEchoedReplies(
  texts: string[],
  burstContents: string[],
): string[] {
  const seen = new Set(burstContents.map((c) => c.trim()));
  return texts.filter((t) => !seen.has(t.trim()));
}

/* --------------------- send_message tool (§7.4) ----------------------- */

/** Tool name for the model-visible reply path. */
export const SEND_MESSAGE_TOOL_NAME = 'send_message';

/** Per-bubble text ceiling (code points). */
export const MAX_SEND_MESSAGE_TEXT_CHARS = 2000;

/** Inclusive bounds of the typing-rhythm hint. */
export const MAX_SEND_DELAY_MS = 3000;

/** Upper bound of tool-called bubbles per turn (mirrors the envelope's
 *  messages cap of 8). */
const MAX_BUBBLES_PER_TURN = 8;

/**
 * The model-visible `send_message` tool. One call = one chat bubble; a
 * reply may call it several times. The runtime re-validates every call
 * (schema is a politeness contract, not a security boundary).
 */
export const SEND_MESSAGE_TOOL = {
  type: 'function',
  function: {
    name: SEND_MESSAGE_TOOL_NAME,
    description:
      'Send one chat bubble to the conversation. Prefer 1-3 short bubbles per turn; call the tool once per bubble.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SEND_MESSAGE_TEXT_CHARS,
          description:
            "The bubble text, in the user's language. At most 2000 characters.",
        },
        send_delay_ms: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_SEND_DELAY_MS,
          description:
            'Optional typing-rhythm hint in milliseconds (0-3000). The runtime only uses it to pace bubble timestamps; it never blocks the transaction.',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
} as const;

/** Tool definitions forwarded with every generation request. */
export const SEND_MESSAGE_TOOLS: ReadonlyArray<unknown> = [SEND_MESSAGE_TOOL];

const SendMessageArgsSchema = z.object({
  text: z.string(),
  send_delay_ms: z.number().optional(),
});

export interface SendMessageBubble {
  text: string;
  /** Clamped typing-rhythm hint (0-3000ms). */
  sendDelayMs: number;
}

function clampBubbleText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  const chars = Array.from(trimmed);
  if (chars.length <= MAX_SEND_MESSAGE_TEXT_CHARS) return trimmed;
  return `${chars.slice(0, MAX_SEND_MESSAGE_TEXT_CHARS - 1).join('')}…`;
}

function clampSendDelayMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.min(MAX_SEND_DELAY_MS, Math.max(0, Math.round(raw)));
}

/**
 * Server-authoritative parsing of native `send_message` tool calls.
 * Malformed arguments skip that one bubble; oversized text is truncated;
 * out-of-range delays are clamped. Never throws.
 */
export function parseSendMessageToolCalls(
  completion: ChatCompletionResult,
): SendMessageBubble[] {
  const calls = completion.toolCalls ?? [];
  const bubbles: SendMessageBubble[] = [];
  for (const call of calls) {
    if (call.name !== SEND_MESSAGE_TOOL_NAME) continue;
    let args: unknown;
    try {
      args = JSON.parse(call.arguments.length > 0 ? call.arguments : '{}');
    } catch {
      continue;
    }
    const parsed = SendMessageArgsSchema.safeParse(args);
    if (!parsed.success) continue;
    const text = clampBubbleText(parsed.data.text);
    if (!text || text.includes('\u0000')) continue;
    bubbles.push({
      text,
      sendDelayMs: clampSendDelayMs(parsed.data.send_delay_ms),
    });
  }
  return bubbles.slice(0, MAX_BUBBLES_PER_TURN);
}

/** A native tool reply takes precedence over the legacy envelope or plain text. */
export function parseCompletionBubbles(completion: ChatCompletionResult): SendMessageBubble[] {
  const native = parseSendMessageToolCalls(completion);
  if (native.length > 0) return native;
  // JSON/plain legacy replies must obey the same persistence budget as
  // native send_message calls, not create thousands of message/event rows.
  return parseReplyContent(completion.content)
    .slice(0, MAX_BUBBLES_PER_TURN)
    .map((text) => ({ text: clampBubbleText(text), sendDelayMs: 0 }))
    .filter(bubble => bubble.text && !bubble.text.includes('\u0000'));
}

/** Suppress burst echoes and repeated bubbles while keeping the first typing delay. */
export function uniqueReplyBubbles(
  bubbles: SendMessageBubble[],
  burstContents: string[],
): SendMessageBubble[] {
  const seen = new Set(burstContents.map((text) => text.trim()));
  return bubbles.filter((bubble) => {
    const text = bubble.text.trim();
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}

/**
 * Last-resort one-liner so an empty model reply never strands the user.
 * Language follows the trigger burst (CJK → Chinese; default Chinese,
 * the product's primary locale).
 */
export function fallbackReplyText(burstContents: string[]): string {
  const hasCjk = burstContents.some((c) => /[\u3400-\u9fff\uf900-\ufaff]/.test(c));
  return hasCjk
    ? '抱歉，我刚才走了一下神，你能再说一遍吗？'
    : 'Sorry, my mind went blank for a second — could you say that again?';
}
