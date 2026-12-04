import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  MAX_PORTABLE_BACKUP_BYTES,
  PortableBackupSchema,
  type PortableBackup,
} from '../../shared/contracts/portable-backup.js';
import { ApiError, ApiErrorCodes } from '../errors.js';

export const MAX_STRUCTURE_TOKENS = 100_000;
export const MAX_JSON_DEPTH = 64;

export interface WorkBudget {
  remaining: number;
}

export function invalidPortableBackup(): never {
  throw new ApiError(ApiErrorCodes.ValidationFailed, 'Unsupported or invalid Web v2 backup');
}

export function guardPortableBackupSize(document: string): void {
  if (Buffer.byteLength(document) > MAX_PORTABLE_BACKUP_BYTES) invalidPortableBackup();
}

/**
 * Count only structural tokens before allocating decoded values. Strings
 * (including escaped quotes) are scanned linearly over the raw input text.
 */
export function parseWithBudget(
  text: string,
  budget: WorkBudget,
  maxDepth = MAX_JSON_DEPTH,
): unknown {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === 92) escaped = true; // backslash
      else if (char === 34) quoted = false; // quote
      continue;
    }
    if (char === 34) quoted = true;
    else if (char === 123 || char === 91) {
      if (++depth > maxDepth) invalidPortableBackup();
    } else if (char === 125 || char === 93) {
      if (--depth < 0) invalidPortableBackup();
    }
    if ((char === 123 || char === 91 || char === 44 || char === 58) && --budget.remaining < 0) {
      invalidPortableBackup();
    }
  }
  if (depth !== 0 || quoted) invalidPortableBackup();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    invalidPortableBackup();
  }
}

/**
 * Depth is already bounded by lexical preflight. DFS holds one branch rather
 * than allocating an auxiliary queue for every archive node.
 */
export function validateSafeMetadata(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) validateSafeMetadata(item);
    return;
  }
  for (const key of Object.keys(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z]/g, '');
    if (
      /(?:accesstoken|refreshtoken|sessionapikey|apikey|apisecret|authorization|appletokens?|applesubject|password|privatekey)$/.test(
        normalized,
      )
    ) {
      invalidPortableBackup();
    }
    validateSafeMetadata((value as Record<string, unknown>)[key]);
  }
}

function validateStructuredString(value: unknown, budget: WorkBudget): void {
  if (typeof value !== 'string') return;
  const text = value.trimStart();
  if (!text.startsWith('{') && !text.startsWith('[')) return;
  // Structured legacy state must be valid JSON, not an obfuscated container.
  validateSafeMetadata(parseWithBudget(text, budget));
}

export function validatePortableBackup(document: string): PortableBackup {
  guardPortableBackupSize(document);
  const budget: WorkBudget = { remaining: MAX_STRUCTURE_TOKENS };
  const value = parseWithBudget(document, budget);
  const parsed = PortableBackupSchema.safeParse(value);
  if (!parsed.success) invalidPortableBackup();
  validateSafeMetadata(value);

  const data = parsed.data;
  for (const [key, entry] of Object.entries(data.localStorage)) {
    if (!/^chat-buddy[-:]/.test(key)) invalidPortableBackup();
    validateStructuredString(entry, budget);
  }
  for (const row of data.indexedDB['chat-buddy-main']?.kv ?? []) {
    validateStructuredString(row.value, budget);
  }
  for (const keys of [
    data.indexedDB['chat-buddy-main']?.kv.map((record) => record.key),
    data.indexedDB['chat-buddy-images']?.images.map((record) => record.id),
    data.indexedDB['chat-buddy-memories']?.memories.map((record) => record.id),
    data.indexedDB['chat-buddy-agents']?.['custom-agents'].map((record) => record.id),
    data.indexedDB['chat-buddy-trivia']?.quiz_history.map((record) => record.id),
  ]) {
    if (keys && new Set(keys).size !== keys.length) invalidPortableBackup();
  }

  const attachments = new Set<string>();
  for (const item of data.attachments ?? []) {
    if (attachments.has(item.id)) invalidPortableBackup();
    attachments.add(item.id);
    if (item.contentBase64 !== undefined) {
      const bytes = Buffer.from(item.contentBase64, 'base64');
      if (bytes.length !== item.byteLength || bytes.toString('base64') !== item.contentBase64) {
        invalidPortableBackup();
      }
    }
  }

  const seenConversations = new Set<string>();
  for (const conversation of data.cloudAccount?.conversations ?? []) {
    if (seenConversations.has(conversation.id)) invalidPortableBackup();
    seenConversations.add(conversation.id);
    const messageIds = new Set<string>();
    const sequence = new Set<number>();
    for (const message of conversation.messages) {
      if (
        messageIds.has(message.id) ||
        sequence.has(message.sequence) ||
        message.attachmentIds?.some((ref) => !attachments.has(ref))
      ) {
        invalidPortableBackup();
      }
      messageIds.add(message.id);
      sequence.add(message.sequence);
    }
  }
  return data;
}

interface UploadAdmissionSlot {
  accountId: string;
  timer: ReturnType<typeof setTimeout>;
  processing: boolean;
}

/**
 * Process-local admission, concurrency, and large-payload rate gate for
 * portable archive uploads and merge requests.
 */
export class PortableUploadGate {
  private readonly writing = new Set<string>();
  private readonly merging = new Set<string>();
  private readonly admitted = new WeakMap<FastifyRequest, UploadAdmissionSlot>();
  private readonly largeUploads = new Map<string, { bytes: number; until: number }>();

  constructor(
    private readonly options: {
      maxConcurrentUploads?: number;
      maxConcurrentMerges?: number;
      receiveTimeoutMs?: number;
      largeUploadThresholdBytes?: number;
      largeUploadWindowMs?: number;
      largeUploadMaxBytes?: number;
      maxTrackedLargeAccounts?: number;
    } = {},
  ) {}

  acquireMergeSlot(accountId: string): () => void {
    const cap = this.options.maxConcurrentMerges ?? 4;
    if (this.merging.size >= cap || this.merging.has(accountId)) {
      throw new ApiError(ApiErrorCodes.RateLimited, 'An archive merge request is already in progress.');
    }
    this.merging.add(accountId);
    return () => {
      this.merging.delete(accountId);
    };
  }

  admitUploadRequest(request: FastifyRequest, reply: FastifyReply, accountId: string): void {
    const cap = this.options.maxConcurrentUploads ?? 4;
    if (this.writing.has(accountId) || this.writing.size >= cap) {
      throw new ApiError(ApiErrorCodes.RateLimited, 'An archive upload is already in progress');
    }
    this.writing.add(accountId);
    const timer = setTimeout(() => {
      this.finishUpload(request);
      reply.hijack();
      reply.raw.destroy();
    }, this.options.receiveTimeoutMs ?? 30_000);
    timer.unref();
    this.admitted.set(request, { accountId, timer, processing: false });
    reply.raw.once('close', () => this.abortReceiptIfUnprocessed(request));
  }

  beginUploadProcessing(request: FastifyRequest): boolean {
    const slot = this.admitted.get(request);
    if (!slot) return false;
    // The upload deadline covers only receiving the body. Once accepted,
    // hold the permit through commit/rollback even if the client goes away.
    slot.processing = true;
    clearTimeout(slot.timer);
    return true;
  }

  abortReceiptIfUnprocessed(request: FastifyRequest): void {
    if (!this.admitted.get(request)?.processing) {
      this.finishUpload(request);
    }
  }

  finishUpload(request: FastifyRequest): void {
    const slot = this.admitted.get(request);
    if (slot) {
      clearTimeout(slot.timer);
      this.writing.delete(slot.accountId);
    }
    this.admitted.delete(request);
  }

  chargeLargeUploadBytes(accountId: string, bytes: number, now = Date.now()): void {
    const threshold = this.options.largeUploadThresholdBytes ?? 128 * 1024;
    if (bytes <= threshold) return;

    for (const [key, state] of this.largeUploads) {
      if (state.until <= now) this.largeUploads.delete(key);
    }
    const windowMs = this.options.largeUploadWindowMs ?? 10_000;
    const maxBytes = this.options.largeUploadMaxBytes ?? MAX_PORTABLE_BACKUP_BYTES * 6;
    const maxAccounts = this.options.maxTrackedLargeAccounts ?? 1024;

    const state = this.largeUploads.get(accountId) ?? { bytes: 0, until: now + windowMs };
    if (
      state.bytes + bytes > maxBytes ||
      (!this.largeUploads.has(accountId) && this.largeUploads.size >= maxAccounts)
    ) {
      throw new ApiError(ApiErrorCodes.RateLimited, 'Large backup upload budget exhausted');
    }
    state.bytes += bytes;
    this.largeUploads.set(accountId, state);
  }
}
