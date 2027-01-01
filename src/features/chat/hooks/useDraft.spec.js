import React from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDraft, useDraftQuote, useDraftSession, useDraftState } from './useDraft';

const key = 'chat-buddy:message-drafts';
const stored = () => JSON.parse(localStorage.getItem(key) || '{}');
const now = new Date('2026-12-31T12:00:00Z');
const record = (content, quotedMessageId = null, savedAt = now.toISOString()) => ({ content, quotedMessageId, savedAt });

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('conversation draft lifetime', () => {
  it('flushes the previous conversation without waiting for debounce and immediately restores only the destination draft', () => {
    localStorage.setItem(key, JSON.stringify({ b: record('saved B', 'quote-b'), unrelated: record('keep') }));
    const view = renderHook(({ id }) => useDraft(id), { initialProps: { id: 'a' } });
    act(() => view.result.current.updateDraftContent('  A with spaces  ', 'quote-a'));
    view.rerender({ id: 'b' });
    expect.soft(view.result.current.draftContent).toBe('saved B');
    expect.soft(view.result.current.draftQuotedMessageId).toBe('quote-b');
    expect.soft(stored().a).toEqual(record('  A with spaces  ', 'quote-a'));
    act(() => view.result.current.updateDraftContent('B edited', null));
    view.rerender({ id: 'a' });
    expect.soft(view.result.current.draftContent).toBe('  A with spaces  ');
    expect.soft(view.result.current.draftQuotedMessageId).toBe('quote-a');
    act(() => vi.runAllTimers());
    expect(stored()).toEqual({ a: record('  A with spaces  ', 'quote-a'), b: record('B edited'), unrelated: record('keep') });
  });

  it('flushes on pagehide and on unmount without resurrecting a draft after ordinary clear', () => {
    const view = renderHook(() => useDraft('chat'));
    act(() => view.result.current.updateDraftContent('first'));
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect.soft(stored().chat).toEqual(record('first'));
    act(() => view.result.current.updateDraftContent('second', 'quote'));
    view.unmount();
    expect.soft(stored().chat).toEqual(record('second', 'quote'));
    const reopened = renderHook(() => useDraft('chat'));
    expect(reopened.result.current.draftContent).toBe('second');
    act(() => reopened.result.current.clearDraft());
    reopened.unmount();
    act(() => vi.runAllTimers());
    expect(stored().chat).toBeUndefined();
  });

  it('keeps quote-only legacy drafts, ignores expired and malformed entries, and leaves unrelated records intact', () => {
    localStorage.setItem('message-drafts', JSON.stringify({
      quote: record('', 'q'),
      old: record('expired', 'q', '2026-01-01T00:00:00Z'),
      invalid: { content: { invalid: true }, savedAt: now.toISOString() },
      other: record('keep'),
    }));
    const view = renderHook(({ id }) => useDraft(id), { initialProps: { id: 'quote' } });
    expect(view.result.current.draftContent).toBe('');
    expect(view.result.current.draftQuotedMessageId).toBe('q');
    view.rerender({ id: 'old' });
    expect(view.result.current.draftContent).toBe('');
    view.rerender({ id: 'invalid' });
    expect(view.result.current.draftContent).toBe('');
    expect(view.result.current.draftQuotedMessageId).toBeNull();
    act(() => view.result.current.updateDraftContent('fixed'));
    view.unmount();
    expect(stored().other).toEqual(record('keep'));
    expect(stored().invalid).toEqual(record('fixed'));
  });

  it('does not replace an unreadable existing draft map with a single partial record', () => {
    const raw = '{"other":';
    localStorage.setItem(key, raw);
    const view = renderHook(() => useDraft('new-chat'));
    act(() => view.result.current.updateDraftContent('local edit'));
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(view.result.current.draftContent).toBe('local edit');
    view.unmount();
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it('shares one draft lifetime while quote-only route subscribers ignore text and pending-count changes', () => {
    let routeRenders = 0;
    const route = renderHook(() => {
      routeRenders++;
      const session = useDraftSession('shared-quote');
      return { session, quote: useDraftQuote(session) };
    });
    const editor = renderHook(() => useDraftState(route.result.current.session));
    const baseline = routeRenders;
    act(() => editor.result.current.updateDraftContent('same body'));
    expect(editor.result.current.draftContent).toBe('same body');
    expect(routeRenders).toBe(baseline);
    act(() => route.result.current.session.setQuotedMessageId('first'));
    expect(route.result.current.quote).toBe('first');
    const selected = routeRenders;
    let first;
    act(() => { first = editor.result.current.beginSubmission(); });
    expect(first.quotedMessageId).toBe('first');
    expect(routeRenders).toBe(selected);
    act(() => route.result.current.session.setQuotedMessageId('second'));
    let second;
    act(() => { second = editor.result.current.beginSubmission(); });
    expect(second.content).toBe(first.content);
    expect(second.quotedMessageId).toBe('second');
    expect(second.clientIdempotencyKey).not.toBe(first.clientIdempotencyKey);
    act(() => first.finish(true));
    expect(editor.result.current.draftContent).toBe('same body');
    expect(route.result.current.quote).toBe('second');
    act(() => second.finish(true));
    expect(editor.result.current.draftContent).toBe('');
    expect(route.result.current.quote).toBeNull();
  });
});
