import type { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../db/index.js';
import { actorCapabilitySettings, toolExecutions } from '../../db/schema.js';
import { ToolExecutionStatus } from '../../shared/contracts/enums.js';
import { closeTestDatabase, createTestDatabase } from '../test/pglite.js';
import { seedSocialGraph } from '../test/fixtures.js';
import {
  runAuditedToolExecution,
  upsertActorCapabilitySettings,
} from './tool-execution-audit.js';

describe('tool-execution-audit', () => {
  let db: Database;
  let pg: PGlite;
  let actorId: string;

  beforeEach(async () => {
    const created = await createTestDatabase();
    pg = created.pg;
    db = created.db as unknown as Database;
    const seeded = await seedSocialGraph(created.db);
    actorId = seeded.humanActorId;
  }, 30_000);

  afterEach(async () => {
    await closeTestDatabase(pg);
  });

  it('persists beforeExecute settings and records Failed audit state when provider throws', async () => {
    await expect(
      runAuditedToolExecution(db, {
        actorId,
        toolName: 'weather',
        arguments: { city: 'Singapore' },
        beforeExecute: async () => {
          await upsertActorCapabilitySettings(
            db,
            actorId,
            { weatherCity: 'Singapore', weatherConsentAt: new Date() },
            { weatherCity: 'Singapore' },
          );
        },
        execute: async () => {
          throw new Error('upstream weather timeout');
        },
        mapThrownError: (err) => new Error(`wrapped: ${(err as Error).message}`),
      }),
    ).rejects.toThrow('wrapped: upstream weather timeout');

    const [settings] = await db
      .select()
      .from(actorCapabilitySettings)
      .where(eq(actorCapabilitySettings.actorId, actorId));
    expect(settings?.weatherCity).toBe('Singapore');

    const [audit] = await db
      .select()
      .from(toolExecutions)
      .where(eq(toolExecutions.requestingActorId, actorId));
    expect(audit?.permissionState).toBe(ToolExecutionStatus.Failed);
    expect(audit?.result).toEqual({ error: 'upstream weather timeout' });
    expect(audit?.completedAt).toBeInstanceOf(Date);
  });

  it('records Succeeded audit state with sourceMetadata and maps response payload', async () => {
    const response = await runAuditedToolExecution(db, {
      actorId,
      toolName: 'tts',
      arguments: { textLength: 12 },
      execute: async () => ({
        audioBase64: 'AAAA',
        format: 'mp3',
        model: 'speech-02-hd',
      }),
      mapAuditSuccess: (raw) => ({
        result: { format: raw.format, model: raw.model },
        sourceMetadata: { provider: 'minimax', model: raw.model },
      }),
      mapResponse: (raw) => ({ ok: true, audioBase64: raw.audioBase64 }),
      mapThrownError: (err) => err as Error,
    });

    expect(response).toEqual({ ok: true, audioBase64: 'AAAA' });
    const [audit] = await db
      .select()
      .from(toolExecutions)
      .where(eq(toolExecutions.requestingActorId, actorId));
    expect(audit?.permissionState).toBe(ToolExecutionStatus.Succeeded);
    expect(audit?.sourceMetadata).toEqual({ provider: 'minimax', model: 'speech-02-hd' });
    expect(audit?.result).toEqual({ format: 'mp3', model: 'speech-02-hd' });
  });
});
