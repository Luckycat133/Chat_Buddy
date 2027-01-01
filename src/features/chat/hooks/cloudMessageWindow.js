import { normalizeMessagePage, PAGE_LIMIT } from './cloudMessageLedger';
import { readQuoteProjection } from './cloudQuoteProjection';

export const LIVE_MESSAGE_POLL_MS = 10_000;
export const LIVE_MESSAGE_READ_TIMEOUT_MS = 30_000;
const MAX_SEQUENCE = 2147483647;
export const LATEST_WINDOW = Object.freeze({ window: 'latest' });

/**
 * Negative evidence has a sequence range. A receipt absent from an older
 * page (or a full legacy first page) is not evidence that it disappeared.
 */
export function readMessageWindow(envelope, conversationId, target, firstSequence, requestedQuoteId) {
    const items = normalizeMessagePage(envelope?.items, conversationId);
    if (items.length > PAGE_LIMIT || items.some(row => row.sequence > MAX_SEQUENCE)) {
        throw Error('Invalid cloud message window');
    }
    const quotes = readQuoteProjection(envelope, items, requestedQuoteId);
    const first = items[0]?.sequence;
    const last = items.at(-1)?.sequence;
    const page = envelope.page;
    if (!page) {
        if (firstSequence !== undefined) {
            if (items.some(row => row.sequence < firstSequence)) throw Error('Invalid restored message page');
            return { items, ...quotes, page: null, legacy: false, covers: () => false };
        }
        if (target.window !== 'latest') throw Error('Cloud server does not support message windows');
        // Old deployments ignore the new query and return the ascending page.
        // Do not label it the latest or delete a receipt beyond its end.
        return { items, ...quotes, page: null, legacy: true, covers: sequence => items.length < PAGE_LIMIT || sequence <= last };
    }

    if (firstSequence !== undefined || page.window !== target.window || page.anchor !== target.anchor ||
        typeof page.hasOlder !== 'boolean' || typeof page.hasNewer !== 'boolean' ||
        (page.window === 'latest' && page.hasNewer)) {
        throw Error('Invalid cloud message window');
    }
    const descending = page.window !== 'newer';
    const overflow = descending ? page.hasOlder : page.hasNewer;
    if ((overflow && items.length !== PAGE_LIMIT) || items.some(row =>
        (page.window === 'older' && row.sequence >= page.anchor) ||
        (page.window === 'through' && row.sequence > page.anchor) ||
        (page.window === 'newer' && row.sequence <= page.anchor))) {
        throw Error('Invalid cloud message window');
    }

    let lower = 0, upper = MAX_SEQUENCE;
    if (descending) {
        if (page.hasOlder) lower = first;
        if (page.window === 'older') upper = page.anchor - 1;
        else if (page.window === 'through') upper = page.anchor;
    } else {
        lower = page.anchor + 1;
        if (page.hasNewer) upper = last;
    }
    return {
        items, ...quotes, page, legacy: false,
        covers: sequence => sequence >= lower && sequence <= upper,
    };
}

export function earlierWindow(view) {
    if (!view?.page?.hasOlder) return null;
    const first = view.items[0]?.sequence;
    if (first !== undefined) return { window: 'older', anchor: first };
    // A forward page may become empty through deletion or re-admission. Its
    // original exclusive boundary remains a usable inclusive older anchor.
    return view.page.window === 'newer' ? { window: 'through', anchor: view.page.anchor } : null;
}

export function laterWindow(view) {
    if (!view?.page?.hasNewer) return null;
    const last = view.items.at(-1)?.sequence;
    if (last !== undefined) return { window: 'newer', anchor: last };
    if (view.page.window === 'through') return { window: 'newer', anchor: view.page.anchor };
    // With no visible row to anchor an exclusive forward query, return to the
    // authorized latest window rather than guessing a sequence.
    return LATEST_WINDOW;
}

export function refreshWindow(view, selection, following) {
    if (selection.window === 'latest' && !following && view?.page?.window === 'latest') {
        const last = view.items.at(-1)?.sequence;
        if (last !== undefined) return { window: 'through', anchor: last };
    }
    if (selection.window === 'through' && view?.page?.window === 'through' &&
        following && !view.page.hasNewer) return LATEST_WINDOW;
    return selection;
}
