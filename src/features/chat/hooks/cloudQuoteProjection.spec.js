import { describe, expect, it, vi } from 'vitest';
import { cloudMessageBook } from './cloudMessageLedger';
import { canQuoteMessage, previewFromMessage, readQuoteProjection, resolveReplyPreview, resolveSelectedQuote } from './cloudQuoteProjection';

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
function row(sequence, overrides = {}) {
    return { id: id(sequence), conversationId: 'c', senderActorId: 'me', sequence,
        clientIdempotencyKey: 'fixture-' + sequence, content: 'message ' + sequence, kind: 'text',
        status: 'accepted', replyToMessageId: null, deletedAt: null, editedAt: null, ...overrides };
}
const preview = message => previewFromMessage(message);

describe('cloud quote projection boundary', () => {
    it('takes only 160 Unicode code points from text and never treats nontext payload or local rows as preview content', () => {
        expect(preview(row(1, { content: '界😀'.repeat(200) }))).toEqual({
            id: id(1), sequence: 1, kind: 'text', preview: '界😀'.repeat(80),
        });
        expect(preview(row(2, { kind: 'image', content: 'data:image/png;base64,SYNTHETIC', structuredPayload: { secret: 'fake' } })))
            .toEqual({ id: id(2), sequence: 2, kind: 'image', preview: null });
        expect(preview(row(3, { localOperation: true }))).toBeNull();
        expect(preview(row(4, { deletedAt: 'now' }))).toBeNull();
        expect(canQuoteMessage(row(4, { status: 'failed' }))).toBe(false);
        expect(canQuoteMessage(row(4, { localOperation: true }))).toBe(false);
        expect(canQuoteMessage(row(4))).toBe(true);
    });

    it('accepts only projections actually linked by an earlier visible reply or the one explicitly requested draft ID', () => {
        const target = preview(row(1));
        const reply = row(103, { replyToMessageId: target.id });
        const items = [reply];
        expect(readQuoteProjection({ replyPreviews: [target], quoteTarget: target }, items, target.id))
            .toEqual({ replyPreviews: new Map([[target.id, target]]), quoteTarget: target });
        for (const envelope of [
            { replyPreviews: [preview(row(2))] },
            { replyPreviews: [target, target] },
            { replyPreviews: [{ ...target, sequence: reply.sequence }] },
            { replyPreviews: [{ ...target, kind: 'image', preview: 'private attachment' }] },
            { replyPreviews: [{ ...target, preview: 'x'.repeat(161) }] },
            { quoteTarget: preview(row(2)) },
            { replyPreviews: [target], quoteTarget: null },
            { replyPreviews: [target], quoteTarget: { ...target, preview: 'different snapshot' } },
        ]) {
            expect(() => readQuoteProjection(envelope, items, target.id)).toThrow(/cloud quote/i);
        }
        expect(() => readQuoteProjection({ quoteTarget: target }, items)).toThrow(/cloud quote/i);
        // No links to a redacted ID, including responses from older servers.
        const absent = readQuoteProjection({ replyPreviews: [], quoteTarget: null },
            [{ ...reply, replyToMessageId: null }], target.id);
        expect(absent.replyPreviews.size).toBe(0);
        expect(resolveSelectedQuote(target.id, new Map(), absent.quoteTarget)).toBeNull();
        expect(resolveReplyPreview({ ...reply, replyToMessageId: null }, new Map(), absent.replyPreviews, absent.quoteTarget)).toBeNull();
    });

    it('rejects inconsistent previews for a currently visible target and falls back only to the present page on old servers', () => {
        const target = row(1, { content: 'Fresh text' });
        const reply = row(2, { replyToMessageId: target.id });
        const byId = new Map([[target.id, target], [reply.id, reply]]);
        expect(() => readQuoteProjection({ replyPreviews: [{ ...preview(target), preview: 'Stale text' }] }, [target, reply]))
            .toThrow('Inconsistent cloud quote preview');
        expect(() => readQuoteProjection({ quoteTarget: null }, [target, reply], target.id))
            .toThrow('Inconsistent cloud quote target');
        const legacy = readQuoteProjection({}, [target, reply]);
        expect(resolveReplyPreview(reply, byId, legacy.replyPreviews)).toEqual(preview(target));
        expect(resolveReplyPreview(reply, new Map([[reply.id, reply]]), legacy.replyPreviews)).toBeNull();
        expect(resolveReplyPreview({ ...reply, sequence: 1 }, byId, legacy.replyPreviews)).toBeNull();
        // An optimistic receipt is not an authorized history row.
        expect(resolveSelectedQuote(target.id, new Map([[target.id, { ...target, localOperation: true }]]))).toBeNull();
    });
});

describe('immutable outgoing quoted operations', () => {
    let number = 0;
    function fixture() {
        const scope = 'quote-ledger-' + ++number;
        const book = cloudMessageBook(scope, 'c', 'me');
        book.connect();
        const submit = (quotedMessageId, clientIdempotencyKey = 'fixed-operation') => ({
            scope, quotedMessageId, clientIdempotencyKey,
            retainReceipt: vi.fn(), acknowledgeReceipt: vi.fn(),
        });
        return { book, submit, close: () => book.disconnect() };
    }

    it('coalesces an unchanged quote and retries with its immutable ID, rejecting the same key with a changed quote or another scope', async () => {
        const { book, submit, close } = fixture();
        const original = submit(id(1));
        let reject;
        const dispatch = vi.fn().mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
            .mockResolvedValue({ id: id(150), sequence: 150 });
        try {
            const pending = book.submit('body', original, dispatch);
            expect(book.submit('body', original, dispatch)).toBe(pending);
            expect((await book.submit('body', submit(id(2)), dispatch)).success).toBe(false);
            expect((await book.submit('body', { ...original, scope: 'another-owner' }, dispatch)).success).toBe(false);
            expect((await book.submit('body', submit('local-only-id', 'other-operation'), dispatch)).success).toBe(false);
            expect(dispatch).toHaveBeenCalledTimes(1);
            expect(dispatch.mock.calls[0][0]).toEqual({ clientIdempotencyKey: original.clientIdempotencyKey,
                kind: 'text', content: 'body', replyToMessageId: id(1) });
            expect(book.getSnapshot().rows[0]).toMatchObject({ replyToMessageId: id(1), status: 'pending' });
            reject(Error('Lost receipt'));
            expect((await pending).success).toBe(false);
            expect((await book.retry(original.clientIdempotencyKey, dispatch)).success).toBe(true);
            expect(dispatch.mock.calls[1][0]).toBe(dispatch.mock.calls[0][0]);
            expect(Object.isFrozen(dispatch.mock.calls[1][0])).toBe(true);
            expect(original.acknowledgeReceipt).toHaveBeenCalledTimes(1);
        } finally { close(); }
    });

    it('acknowledges an exact visible quoted receipt, including a redacted previously selected target, but never a visible mismatch', async () => {
        for (const { replyToMessageId, visibleTarget, expected } of [
            { replyToMessageId: id(1), visibleTarget: false, expected: 'accepted' },
            { replyToMessageId: null, visibleTarget: false, expected: 'accepted' },
            { replyToMessageId: id(2), visibleTarget: false, expected: 'conflicted' },
            { replyToMessageId: null, visibleTarget: true, expected: 'conflicted' },
        ]) {
            const { book, submit, close } = fixture();
            const original = submit(id(1));
            const dispatch = vi.fn().mockRejectedValue(Error('Lost receipt'));
            try {
                await book.submit('body', original, dispatch);
                const recorded = row(150, { clientIdempotencyKey: original.clientIdempotencyKey, content: 'body', replyToMessageId });
                book.reconcile([recorded], book.stamp(), () => true, { quoteTarget: visibleTarget ? preview(row(1)) : null });
                if (expected === 'accepted') {
                    expect(original.acknowledgeReceipt).toHaveBeenCalledTimes(1);
                    expect(book.getSnapshot().rows).toEqual([]);
                    // No restoration of an ID or automatic POST after a redaction.
                    expect(recorded.replyToMessageId).toBe(replyToMessageId);
                } else {
                    expect(original.acknowledgeReceipt).not.toHaveBeenCalled();
                    expect(book.getSnapshot().rows[0].status).toBe('conflicted');
                    expect((await book.retry(original.clientIdempotencyKey, dispatch)).success).toBe(false);
                }
                expect(dispatch).toHaveBeenCalledTimes(1);
            } finally { close(); }
        }
    });

    it('does not resurrect a local quote after a newer authorized page redacts the accepted message target', async () => {
        const { book, submit, close } = fixture();
        const original = submit(id(1));
        try {
            await book.submit('body', original, vi.fn().mockResolvedValue({ id: id(150), sequence: 150 }));
            expect(book.getSnapshot().rows[0].replyToMessageId).toBe(id(1));
            const recorded = row(150, { clientIdempotencyKey: original.clientIdempotencyKey, content: 'body', replyToMessageId: null });
            book.reconcile([recorded], book.stamp());
            expect(book.getSnapshot().rows).toEqual([]);
            expect(resolveReplyPreview(recorded, new Map(), new Map(), null)).toBeNull();
        } finally { close(); }
    });
});
