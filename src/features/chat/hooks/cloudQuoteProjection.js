import { MessageQuotePreviewSchema } from '../../../../shared/contracts/message';

// Cloud IDs are opaque UUIDs. Never send an old local-only message ID or
// present an unverified identifier as a quote preview.
export function normalizeQuoteId(value) {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
        ? value.toLowerCase() : null;
}

function boundedText(content) {
    let preview = '', count = 0;
    for (const character of content) {
        if (count++ === 160) break;
        preview += character;
    }
    return preview;
}

export function previewFromMessage(row) {
    if (!row || row.localOperation || row.deletedAt || !normalizeQuoteId(row.id)) return null;
    const projected = MessageQuotePreviewSchema.safeParse({
        id: row.id, sequence: row.sequence, kind: row.kind,
        preview: row.kind === 'text' && typeof row.content === 'string'
            ? boundedText(row.content) : null,
    });
    return projected.success ? projected.data : null;
}

export function canQuoteMessage(row) {
    return row?.status === 'accepted' && Boolean(previewFromMessage(row));
}

function samePreview(a, b) {
    return a.id === b.id && a.sequence === b.sequence && a.kind === b.kind && a.preview === b.preview;
}

function checkedPreview(value, visibleById) {
    const parsed = MessageQuotePreviewSchema.safeParse(value);
    if (!parsed.success) throw Error('Invalid cloud quote preview');
    const preview = parsed.data;
    const row = visibleById.get(preview.id);
    if (row && !samePreview(previewFromMessage(row) ?? {}, preview)) throw Error('Inconsistent cloud quote preview');
    return preview;
}

/** The transport may be an older deployment with no previews. A newer
 * response can only project IDs already present in visible reply links (or
 * the single explicitly selected draft ID). Never retain an earlier map. */
export function readQuoteProjection(envelope, items, requestedQuoteId) {
    const visibleById = new Map(items.filter(row => !row.deletedAt).map(row => [row.id, row]));
    const earliestSource = new Map();
    for (const row of visibleById.values()) {
        if (row.replyToMessageId) earliestSource.set(row.replyToMessageId,
            Math.min(earliestSource.get(row.replyToMessageId) ?? Infinity, row.sequence));
    }
    const replyPreviews = new Map();
    if (envelope.replyPreviews !== undefined) {
        if (!Array.isArray(envelope.replyPreviews) || envelope.replyPreviews.length > items.length) {
            throw Error('Invalid cloud quote previews');
        }
        for (const value of envelope.replyPreviews) {
            const preview = checkedPreview(value, visibleById);
            if (replyPreviews.has(preview.id) || !(preview.sequence < earliestSource.get(preview.id))) {
                throw Error('Inconsistent cloud quote preview');
            }
            replyPreviews.set(preview.id, preview);
        }
    }
    let quoteTarget;
    if (envelope.quoteTarget !== undefined) {
        if (!requestedQuoteId) throw Error('Unexpected cloud quote target');
        quoteTarget = envelope.quoteTarget === null ? null : checkedPreview(envelope.quoteTarget, visibleById);
        if (quoteTarget ? quoteTarget.id !== requestedQuoteId : visibleById.has(requestedQuoteId)) {
            throw Error('Inconsistent cloud quote target');
        }
        const linked = replyPreviews.get(requestedQuoteId);
        if (linked && (!quoteTarget || !samePreview(linked, quoteTarget))) throw Error('Inconsistent cloud quote target');
    }
    return { replyPreviews, quoteTarget };
}

export function resolveSelectedQuote(id, visibleById, quoteTarget) {
    const selected = normalizeQuoteId(id);
    if (!selected) return null;
    return previewFromMessage(visibleById.get(selected)) ??
        (quoteTarget?.id === selected ? quoteTarget : null);
}

export function resolveReplyPreview(message, visibleById, replyPreviews, quoteTarget) {
    const id = normalizeQuoteId(message.replyToMessageId);
    if (!id) return null;
    const target = previewFromMessage(visibleById.get(id)) ?? replyPreviews?.get(id) ??
        (message.localOperation && quoteTarget?.id === id ? quoteTarget : null);
    // Server history has a strictly earlier, same-thread target. A local
    // unsent operation has no sequence yet, but can use current visible data.
    return target && (message.localOperation || target.sequence < message.sequence) ? target : null;
}

export function quotePreviewText(preview, t) {
    if (!preview) return t('cloud_quote_unavailable');
    return preview.kind === 'text' ? preview.preview || t('cloud_quote_text') : t('cloud_quote_kind_' + preview.kind);
}
