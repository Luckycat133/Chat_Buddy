import { requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Database } from '../../db/index.js';
import { z } from 'zod';
import { ModelGatewayError } from '../services/model-gateway.js';
import { fetchReplyResponse, MAX_REPLY_HTTP_BYTES, readBoundedReplyText } from '../services/reply-http.js';

/**
 * Raw chat-completion proxy for the legacy web pipeline.
 *
 * The web AIPipeline keeps its own tool-calling and prompt assembly (it is the
 * hosted behavior for the legacy demo), but the provider key must never reach
 * the browser bundle. This endpoint forwards an OpenAI-shaped request body to
 * the model gateway with the server-side key and returns the provider JSON
 * untouched (choices / usage / tool_calls), so `callAI` can parse it with the
 * exact same code paths it uses for direct provider responses.
 */

const MAX_MESSAGE_CONTENT_CHARS = 200_000;

const completionBodySchema = z.object({
  messages: z
    .array(z.object({
      role: z.enum(['system', 'user', 'assistant', 'tool']),
      content: z
        .union([z.string().max(MAX_MESSAGE_CONTENT_CHARS), z.null()])
        .optional(),
      tool_calls: z.array(z.unknown()).optional(),
      tool_call_id: z.string().optional(),
      name: z.string().optional(),
    }))
    .min(1)
    .max(64),
  maxTokens: z.number().int().min(16).max(8192).optional(),
  temperature: z.number().min(0).max(2).optional(),
  tools: z.array(z.unknown()).max(32).optional(),
  toolChoice: z.unknown().optional(),
});

interface GatewayEnv {
  MODEL_GATEWAY_URL: string;
  MODEL_GATEWAY_KEY: string;
  MODEL_GATEWAY_MODEL?: string;
  PUBLIC_WEB_URL?: string;
}

async function resolveEnv(): Promise<GatewayEnv> {
  const { serverEnv } = await import('../config.js');
  return serverEnv() as unknown as GatewayEnv;
}

export async function forwardChatCompletion(
  env: GatewayEnv,
  body: Record<string, unknown>,
  signal: AbortSignal = AbortSignal.timeout(60_000),
): Promise<Response> {
  const baseUrl = env.MODEL_GATEWAY_URL.endsWith('/')
    ? env.MODEL_GATEWAY_URL
    : `${env.MODEL_GATEWAY_URL}/`;
  const url = new URL('chat/completions', baseUrl);
  return fetchReplyResponse(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.MODEL_GATEWAY_KEY}`,
      'content-type': 'application/json',
      'http-referer': env.PUBLIC_WEB_URL || 'http://localhost:5173',
      'x-title': 'Chat_Buddy Cloud',
    },
    body: JSON.stringify({
      ...body,
      model: env.MODEL_GATEWAY_MODEL || 'openrouter/auto',
      reasoning: { exclude: true },
    }),
  }, signal);
}

function scrubSecret(value: string, secret: string): string {
  if (!secret) return value;
  return value.split(secret).join('[REDACTED]');
}

function scrubPayload(value: unknown, secret: string): unknown {
  if (!secret) return value;
  if (typeof value === 'string') return scrubSecret(value, secret);
  if (Array.isArray(value)) return value.map((item) => scrubPayload(item, secret));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = scrubPayload(v, secret);
    }
    return out;
  }
  return value;
}

export function registerAiRoutes(app: FastifyInstance): void {
  app.post(
    '/v1/ai/complete',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = completionBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ApiError(ApiErrorCodes.ValidationFailed, 'invalid request body');
      }
      const { messages, maxTokens, temperature, tools, toolChoice } =
        parsed.data;
      const env = await resolveEnv();
      if (!env.MODEL_GATEWAY_URL || !env.MODEL_GATEWAY_KEY) {
        throw new ApiError(
          ApiErrorCodes.ModelFailure,
          'model gateway is not configured',
        );
      }

      const upstreamBody: Record<string, unknown> = {
        messages,
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(Array.isArray(tools) && tools.length > 0
          ? { tools }
          : {}),
        ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
      };

      const downstream = new AbortController();
      // These listeners exist only while the handler owns an upstream
      // request. Normal response completion happens after they are removed.
      const disconnected = () => downstream.abort(new Error('Downstream reply closed'));
      request.raw.once('aborted', disconnected);
      reply.raw.once('close', disconnected);
      if (request.raw.aborted || reply.raw.destroyed) disconnected();
      const deadline = AbortSignal.timeout(60_000);
      const signal = AbortSignal.any([downstream.signal, deadline]);
      let res: Response;
      let text: string;
      let truncated: boolean;
      try {
        res = await forwardChatCompletion(env, upstreamBody, signal);
        ({ text, truncated } = await readBoundedReplyText(res, MAX_REPLY_HTTP_BYTES, signal));
        signal.throwIfAborted();
      } catch (err) {
        if (downstream.signal.aborted) {
          // A disconnected client cannot receive a success or failure
          // response. Stop Fastify from trying to write to the closed reply.
          reply.hijack();
          return;
        }
        if (err instanceof ModelGatewayError) {
          throw new ApiError(ApiErrorCodes.ModelFailure, err.message);
        }
        if (deadline.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
          throw new ApiError(ApiErrorCodes.ModelFailure, 'gateway timeout');
        }
        throw new ApiError(ApiErrorCodes.ModelFailure, 'model gateway request failed');
      } finally {
        request.raw.removeListener('aborted', disconnected);
        reply.raw.removeListener('close', disconnected);
      }
      if (truncated && res.ok) {
        throw new ApiError(
          ApiErrorCodes.ModelFailure,
          'upstream response exceeded size limit',
        );
      }

      let data: unknown = null;
      if (text.length > 0) {
        try {
          data = JSON.parse(text) as unknown;
        } catch {
          data = null;
        }
      }

      if (!res.ok) {
        // Pass provider error shape through with the upstream status so the
        // client's existing error parsing (choices[0].error / data.error)
        // keeps working unchanged, while scrubbing MODEL_GATEWAY_KEY.
        reply.code(res.status);
        if (data !== null) {
          return scrubPayload(data, env.MODEL_GATEWAY_KEY);
        }
        const scrubbedText = scrubSecret(text, env.MODEL_GATEWAY_KEY).slice(0, 1024);
        return {
          error: {
            message: scrubbedText || `gateway HTTP ${res.status}`,
          },
        };
      }
      if (data === null) throw new ApiError(ApiErrorCodes.ModelFailure, 'invalid model gateway response');
      // The response shape stays compatible; a faulty gateway must not
      // echo its server credential back even with a successful status.
      return scrubPayload(data, env.MODEL_GATEWAY_KEY);
    },
  );
}
