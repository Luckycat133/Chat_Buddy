import { abortableReplyWork } from './reply-turn-registry.js';

export const MAX_REPLY_HTTP_BYTES = 4 * 1024 * 1024;

/** Dispose even a late response from a test double or transport that ignored
 * its AbortSignal. Cancellation never waits for an uncooperative body. */
export function discardReplyBody(response: Response) {
  void response.body?.cancel().catch(() => undefined);
}

export function fetchReplyResponse(url: URL, init: RequestInit, signal: AbortSignal) {
  return abortableReplyWork(signal, async () => {
    const response = await fetch(url, { ...init, signal });
    if (signal.aborted) {
      discardReplyBody(response);
      signal.throwIfAborted();
    }
    return response;
  });
}

/** Read complete UTF-8 up to the byte budget. A disconnect/deadline or an
 * oversized body must cancel the reader, not leave a background read alive. */
export async function readBoundedReplyText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  if (signal.aborted) {
    discardReplyBody(response);
    signal.throwIfAborted();
  }
  if (!response.body) {
    const text = await abortableReplyWork(signal, () => response.text());
    const buffer = Buffer.from(text, 'utf8');
    if (buffer.length <= maxBytes) return { text, truncated: false };
    return { text: new TextDecoder().decode(buffer.subarray(0, maxBytes)), truncated: true };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parts: string[] = [];
  let total = 0;
  let completed = false;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await abortableReplyWork(signal, () => reader.read());
      if (done) { completed = true; break; }
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) parts.push(decoder.decode(value.subarray(0, remaining), { stream: true }));
        truncated = true;
        break;
      }
      parts.push(decoder.decode(value, { stream: true }));
      total += value.byteLength;
    }
    parts.push(decoder.decode());
    return { text: parts.join(''), truncated };
  } finally {
    if (!completed) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
