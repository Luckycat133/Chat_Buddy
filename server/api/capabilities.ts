import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { accounts, actorCapabilitySettings, toolExecutions } from '../../db/schema.js';
import { requireActorId, requireAuth } from '../auth/middleware.js';
import { ApiError, ApiErrorCodes } from '../errors.js';
import { ToolExecutionStatus } from '../../shared/contracts/enums.js';
import {
  fetchWeather,
  fetchLightSearch,
  requestCalendarAction,
  readTodayCalendar,
  generateImage,
  synthesizeSpeech,
  MediaError,
  MediaErrorCode,
  MAX_IMAGE_PROMPT_LENGTH,
  MAX_TTS_TEXT_LENGTH,
  IMAGE_ASPECT_RATIOS,
} from '../capabilities/index.js';
import {
  completeToolExecution,
  insertToolExecution,
  runAuditedToolExecution,
  upsertActorCapabilitySettings,
} from '../services/tool-execution-audit.js';

function mediaFailure(capability: 'image' | 'tts', err: unknown): ApiError {
  if (err instanceof MediaError) {
    if (err.code === MediaErrorCode.NotConfigured) {
      return new ApiError(
        ApiErrorCodes.MediaNotConfigured,
        `media ${capability} is not configured`,
        { details: { capability, reason: err.code } },
      );
    }
    return new ApiError(
      ApiErrorCodes.MediaFailure,
      `media ${capability} failed`,
      { details: { capability, reason: err.code } },
    );
  }
  return new ApiError(ApiErrorCodes.MediaFailure, `media ${capability} failed`, {
    details: { capability, reason: 'media_internal_error' },
  });
}

function mediaAuditReason(err: unknown): Record<string, unknown> {
  return { error: err instanceof MediaError ? err.code : 'media_internal_error' };
}

/**
 * Capabilities endpoints per WEB_IMPLEMENTATION §19 + DOMAIN_ARCHITECTURE §11.
 *
 * Every capability call is recorded as a `tool_executions` row via
 * `tool-execution-audit.ts` so the runtime can prove what was attempted and
 * what was confirmed. Calendar writes require explicit client confirmation.
 */
export function registerCapabilityRoutes(app: FastifyInstance): void {
  app.get('/v1/capabilities/calendar/today', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    const [settings] = await db
      .select()
      .from(actorCapabilitySettings)
      .where(eq(actorCapabilitySettings.actorId, actorId))
      .limit(1);
    if (!settings?.calendarProvider) {
      return {
        connected: false,
        date: null,
        timezone: null,
        events: [],
        guidance: {
          code: 'calendar_not_connected',
          message: "Connect a calendar provider before loading today's events.",
          connectPath: '/v1/capabilities/calendar/connect',
        },
      };
    }

    const [account] = await db
      .select({ timezone: accounts.timezone })
      .from(accounts)
      .where(eq(accounts.id, request.requestContext.accountId!))
      .limit(1);
    const timezone = account?.timezone ?? 'Asia/Shanghai';
    return runAuditedToolExecution(db, {
      actorId,
      toolName: 'calendar.today',
      arguments: { provider: settings.calendarProvider, timezone },
      execute: () => readTodayCalendar(settings.calendarProvider!, timezone),
      mapResponse: (result) => ({ connected: true, ...result, guidance: null }),
      mapThrownError: (err) =>
        new ApiError(
          ApiErrorCodes.ToolFailure,
          `calendar today failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
  });

  app.post('/v1/capabilities/weather', { preHandler: requireAuth }, async (request) => {
    const body = z
      .object({
        city: z.string().min(1).max(120).optional(),
        location: z
          .object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })
          .optional(),
        /** Set by the client only after an explicit user gesture (§19). */
        consent: z.boolean().optional(),
      })
      .refine((v) => v.city !== undefined || v.location !== undefined, {
        message: 'city or location is required',
      })
      .parse(request.body);
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    if (body.location && body.consent !== true) {
      throw new ApiError(
        ApiErrorCodes.ValidationFailed,
        'approximate location requires consent',
      );
    }

    const coarseLocation = body.location
      ? {
          lat: Number(body.location.lat.toFixed(1)),
          lon: Number(body.location.lon.toFixed(1)),
        }
      : null;

    return runAuditedToolExecution(db, {
      actorId,
      toolName: 'weather',
      arguments: {
        city: body.city ?? null,
        approximateLocation: coarseLocation,
      },
      beforeExecute: async () => {
        const now = new Date();
        await upsertActorCapabilitySettings(
          db,
          actorId,
          {
            weatherCity: body.city ?? null,
            weatherConsentAt: body.consent ? now : null,
            weatherLocationLat: coarseLocation?.lat ?? null,
            weatherLocationLon: coarseLocation?.lon ?? null,
          },
          {
            ...(body.city !== undefined ? { weatherCity: body.city } : {}),
            ...(body.consent === true ? { weatherConsentAt: now } : {}),
            ...(coarseLocation
              ? {
                  weatherLocationLat: coarseLocation.lat,
                  weatherLocationLon: coarseLocation.lon,
                }
              : {}),
          },
          now,
        );
      },
      execute: () => fetchWeather({ city: body.city, location: body.location }),
      mapThrownError: (err) =>
        new ApiError(
          ApiErrorCodes.ToolFailure,
          `weather failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
  });

  app.post('/v1/capabilities/search', { preHandler: requireAuth }, async (request) => {
    const body = z.object({ query: z.string().min(1).max(400) }).parse(request.body);
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    return runAuditedToolExecution(db, {
      actorId,
      toolName: 'light_search',
      arguments: { query: body.query },
      execute: () => fetchLightSearch(body.query),
      mapThrownError: (err) =>
        new ApiError(
          ApiErrorCodes.ToolFailure,
          `search failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
  });

  app.post('/v1/capabilities/calendar/propose', { preHandler: requireAuth }, async (request) => {
    const body = z
      .object({
        operation: z.enum(['read', 'create', 'update', 'delete']),
        title: z.string().max(200).optional(),
        start: z.string().datetime().optional(),
        end: z.string().datetime().optional(),
        notes: z.string().max(2000).optional(),
        eventId: z.string().optional(),
      })
      .parse(request.body);
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    const id = await insertToolExecution(db, {
      actorId,
      toolName: `calendar.${body.operation}`,
      arguments: body,
      permissionState:
        body.operation === 'read'
          ? ToolExecutionStatus.Confirmed
          : ToolExecutionStatus.AwaitingConfirmation,
    });
    if (body.operation !== 'read') {
      return {
        toolExecutionId: id,
        requiresConfirmation: true,
        proposed: body,
      };
    }
    const result = await requestCalendarAction(body);
    await completeToolExecution(db, id, {
      result,
      permissionState: ToolExecutionStatus.Succeeded,
    });
    return result;
  });

  app.post('/v1/capabilities/calendar/connect', { preHandler: requireAuth }, async (request) => {
    const body = z.object({ provider: z.literal('demo') }).parse(request.body);
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    const now = await upsertActorCapabilitySettings(
      db,
      actorId,
      { calendarProvider: body.provider, calendarConnectedAt: new Date() },
      { calendarProvider: body.provider, calendarConnectedAt: new Date() },
    );
    return { ok: true, provider: body.provider, connectedAt: now.toISOString() };
  });

  app.post('/v1/capabilities/calendar/result', { preHandler: requireAuth }, async (request) => {
    const body = z
      .object({
        toolExecutionId: z.guid(),
        result: z.record(z.string(), z.unknown()),
      })
      .parse(request.body);
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    const [settings] = await db
      .select()
      .from(actorCapabilitySettings)
      .where(eq(actorCapabilitySettings.actorId, actorId))
      .limit(1);
    if (!settings?.calendarProvider) {
      throw new ApiError(ApiErrorCodes.Forbidden, 'No calendar provider connected');
    }
    const [row] = await db
      .select()
      .from(toolExecutions)
      .where(eq(toolExecutions.id, body.toolExecutionId))
      .limit(1);
    if (!row) {
      throw new ApiError(ApiErrorCodes.NotFound, 'Tool execution not found');
    }
    if (row.requestingActorId !== actorId) {
      throw new ApiError(ApiErrorCodes.Forbidden, 'Not your tool execution');
    }
    if (row.permissionState !== ToolExecutionStatus.AwaitingConfirmation) {
      throw new ApiError(ApiErrorCodes.Conflict, 'Tool execution is not awaiting confirmation');
    }
    const ok = (body.result as { ok?: boolean }).ok !== false;
    const status = ok ? ToolExecutionStatus.Succeeded : ToolExecutionStatus.Failed;
    await completeToolExecution(db, body.toolExecutionId, {
      result: body.result,
      permissionState: status,
    });
    return { ok, permissionState: status };
  });

  app.get('/v1/capabilities/settings', { preHandler: requireAuth }, async (request) => {
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    const [settings] = await db
      .select()
      .from(actorCapabilitySettings)
      .where(eq(actorCapabilitySettings.actorId, actorId))
      .limit(1);
    return {
      weatherCity: settings?.weatherCity ?? null,
      weatherConsent: settings?.weatherConsentAt != null,
      calendarProvider: settings?.calendarProvider ?? null,
      calendarConnectedAt: settings?.calendarConnectedAt?.toISOString() ?? null,
    };
  });

  app.post('/v1/capabilities/settings', { preHandler: requireAuth }, async (request) => {
    const body = z
      .object({
        weatherConsent: z.boolean().optional(),
        weatherCity: z.string().min(1).max(120).nullable().optional(),
      })
      .refine((v) => v.weatherConsent !== undefined || v.weatherCity !== undefined, {
        message: 'nothing to update',
      })
      .parse(request.body);
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    const now = new Date();
    await upsertActorCapabilitySettings(
      db,
      actorId,
      {
        weatherCity: body.weatherCity ?? null,
        weatherConsentAt: body.weatherConsent ? now : null,
      },
      {
        ...(body.weatherConsent !== undefined
          ? { weatherConsentAt: body.weatherConsent ? now : null }
          : {}),
        ...(body.weatherCity !== undefined ? { weatherCity: body.weatherCity } : {}),
      },
      now,
    );
    return { ok: true };
  });

  app.post('/v1/capabilities/media/image', { preHandler: requireAuth }, async (request) => {
    const body = z
      .object({
        prompt: z.string().min(1).max(MAX_IMAGE_PROMPT_LENGTH),
        aspectRatio: z.enum(IMAGE_ASPECT_RATIOS).optional(),
      })
      .parse(request.body);
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    return runAuditedToolExecution(db, {
      actorId,
      toolName: 'image_generation',
      arguments: { prompt: body.prompt, aspectRatio: body.aspectRatio ?? null },
      execute: () => generateImage(body),
      mapAuditSuccess: (result) => ({
        result: { images: result.images, model: result.model },
        sourceMetadata: { provider: 'minimax', model: result.model },
      }),
      mapResponse: (result) => ({ images: result.images, model: result.model }),
      mapAuditFailure: mediaAuditReason,
      mapThrownError: (err) => mediaFailure('image', err),
    });
  });

  app.post('/v1/capabilities/media/tts', { preHandler: requireAuth }, async (request) => {
    const body = z
      .object({
        text: z.string().min(1).max(MAX_TTS_TEXT_LENGTH),
        voiceId: z.string().min(1).max(120).optional(),
      })
      .parse(request.body);
    const db = request.server.db as Database;
    const actorId = requireActorId(request);
    return runAuditedToolExecution(db, {
      actorId,
      toolName: 'tts',
      arguments: { textLength: body.text.length, voiceId: body.voiceId ?? null },
      execute: () => synthesizeSpeech(body),
      mapAuditSuccess: (result) => ({
        result: {
          model: result.model,
          format: result.format,
          durationMs: result.durationMs ?? null,
        },
        sourceMetadata: { provider: 'minimax', model: result.model },
      }),
      mapResponse: (result) => ({
        audioBase64: result.audioBase64,
        format: result.format,
        model: result.model,
        ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
      }),
      mapAuditFailure: mediaAuditReason,
      mapThrownError: (err) => mediaFailure('tts', err),
    });
  });
}
