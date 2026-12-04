import { eq } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { actorCapabilitySettings, toolExecutions } from '../../db/schema.js';
import { newId } from '../../shared/contracts/ids.js';
import { ToolExecutionStatus } from '../../shared/contracts/enums.js';

type ToolExecutionResult = typeof toolExecutions.$inferInsert['result'];
type ToolExecutionSourceMetadata = typeof toolExecutions.$inferInsert['sourceMetadata'];

export interface InsertToolExecutionInput {
  actorId: string;
  conversationId?: string | null;
  toolName: string;
  arguments: Record<string, unknown>;
  permissionState?: ToolExecutionStatus;
  result?: ToolExecutionResult;
}

export interface CompleteToolExecutionUpdate {
  result: ToolExecutionResult;
  permissionState: ToolExecutionStatus;
  sourceMetadata?: ToolExecutionSourceMetadata;
}

export async function insertToolExecution(
  db: Database,
  input: InsertToolExecutionInput,
): Promise<string> {
  const id = newId<string>();
  await db.insert(toolExecutions).values({
    id,
    requestingActorId: input.actorId,
    targetHumanActorId: input.actorId,
    conversationId: input.conversationId ?? null,
    toolName: input.toolName,
    arguments: input.arguments,
    permissionState: input.permissionState ?? ToolExecutionStatus.Confirmed,
    ...(input.result !== undefined && input.result !== null ? { result: input.result } : {}),
  });
  return id;
}

export async function completeToolExecution(
  db: Database,
  id: string,
  update: CompleteToolExecutionUpdate,
): Promise<void> {
  await db
    .update(toolExecutions)
    .set({
      result: update.result,
      ...(update.sourceMetadata ? { sourceMetadata: update.sourceMetadata } : {}),
      completedAt: new Date(),
      permissionState: update.permissionState,
    })
    .where(eq(toolExecutions.id, id));
}

export async function runAuditedToolExecution<T, R = T>(
  db: Database,
  spec: {
    actorId: string;
    conversationId?: string | null;
    toolName: string;
    arguments: Record<string, unknown>;
    beforeExecute?: () => Promise<void>;
    execute: () => Promise<T>;
    mapAuditSuccess?: (value: T) => {
      result: ToolExecutionResult;
      sourceMetadata?: ToolExecutionSourceMetadata;
    };
    mapResponse?: (value: T) => R;
    mapAuditFailure?: (error: unknown) => ToolExecutionResult;
    mapThrownError: (error: unknown) => Error;
  },
): Promise<R> {
  const id = await insertToolExecution(db, {
    actorId: spec.actorId,
    conversationId: spec.conversationId ?? null,
    toolName: spec.toolName,
    arguments: spec.arguments,
    permissionState: ToolExecutionStatus.Confirmed,
  });
  if (spec.beforeExecute) {
    await spec.beforeExecute();
  }
  try {
    const raw = await spec.execute();
    const audit = spec.mapAuditSuccess
      ? spec.mapAuditSuccess(raw)
      : { result: raw as ToolExecutionResult };
    await completeToolExecution(db, id, {
      result: audit.result,
      sourceMetadata: audit.sourceMetadata,
      permissionState: ToolExecutionStatus.Succeeded,
    });
    return spec.mapResponse ? spec.mapResponse(raw) : (raw as unknown as R);
  } catch (err) {
    const failureResult = spec.mapAuditFailure
      ? spec.mapAuditFailure(err)
      : { error: err instanceof Error ? err.message : String(err) };
    await completeToolExecution(db, id, {
      result: failureResult,
      permissionState: ToolExecutionStatus.Failed,
    });
    throw spec.mapThrownError(err);
  }
}

export async function upsertActorCapabilitySettings(
  db: Database,
  actorId: string,
  insertFields: Omit<typeof actorCapabilitySettings.$inferInsert, 'actorId' | 'updatedAt'>,
  updateFields: Partial<Omit<typeof actorCapabilitySettings.$inferInsert, 'actorId' | 'updatedAt'>>,
  now = new Date(),
): Promise<Date> {
  await db
    .insert(actorCapabilitySettings)
    .values({
      actorId,
      ...insertFields,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: actorCapabilitySettings.actorId,
      set: {
        ...updateFields,
        updatedAt: now,
      },
    });
  return now;
}
