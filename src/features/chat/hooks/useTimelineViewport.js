import { useCallback, useLayoutEffect, useRef } from 'react';

const TAIL_TOLERANCE_PX = 64;

/**
 * A chat timeline follows incoming content only while the reader remains
 * near its tail. The optional anchor attribute preserves visible message
 * identity/offset on authorized history edits, rather than merely retaining
 * a numeric scrollTop after content above the reader changes height.
 */
export function useTimelineViewport(suspendFollow = false, { anchorAttribute, onFollowChange, followTail = true } = {}) {
    const viewportRef = useRef(null);
    const contentRef = useRef(null);
    const following = useRef(followTail);
    const initialized = useRef(false);
    const savedAnchors = useRef([]);

    const readAnchors = useCallback(() => {
        if (!anchorAttribute || !contentRef.current) return [];
        return Array.from(contentRef.current.querySelectorAll(`[${anchorAttribute}]`));
    }, [anchorAttribute]);

    const capture = useCallback(viewport => {
        if (!anchorAttribute) return;
        const bounds = viewport.getBoundingClientRect();
        const nodes = readAnchors();
        // Timeline bubbles are single-column, ordered blocks. Locate the
        // first potentially visible bubble in logarithmic layout reads
        // rather than measuring every item on each scroll event.
        let low = 0, high = nodes.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (nodes[mid].getBoundingClientRect().bottom <= bounds.top) low = mid + 1;
            else high = mid;
        }
        const first = nodes[low];
        if (!first || first.getBoundingClientRect().top >= bounds.bottom) {
            savedAnchors.current = [];
            return;
        }
        // Nearby successors are fallback anchors if the leading bubble is
        // deleted by an authorized refresh.
        savedAnchors.current = nodes.slice(low, low + 4).map(node => ({
            key: node.getAttribute(anchorAttribute),
            offset: node.getBoundingClientRect().top - bounds.top,
        }));
    }, [anchorAttribute, readAnchors]);

    const pauseFollow = useCallback(() => {
        following.current = false;
        onFollowChange?.(false);
        if (viewportRef.current) capture(viewportRef.current);
    }, [capture, onFollowChange]);

    const onScroll = useCallback(event => {
        const viewport = event.currentTarget;
        const remaining = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
        following.current = followTail && remaining <= TAIL_TOLERANCE_PX;
        if (following.current) savedAnchors.current = [];
        else capture(viewport);
        onFollowChange?.(following.current);
    }, [capture, onFollowChange, followTail]);

    const keepPosition = useCallback(() => {
        const viewport = viewportRef.current;
        if (!viewport) return;
        if (following.current) {
            viewport.scrollTop = viewport.scrollHeight;
        } else if (anchorAttribute && savedAnchors.current.length) {
            const top = viewport.getBoundingClientRect().top;
            const nodes = readAnchors();
            for (const anchor of savedAnchors.current) {
                const node = nodes.find(candidate => candidate.getAttribute(anchorAttribute) === anchor.key);
                if (node) {
                    // Native overflow anchoring may already have preserved
                    // the offset; in that case the delta is simply zero.
                    const delta = node.getBoundingClientRect().top - top - anchor.offset;
                    if (Number.isFinite(delta) && delta !== 0) viewport.scrollTop = Math.max(0, viewport.scrollTop + delta);
                    break;
                }
            }
        }
    }, [anchorAttribute, readAnchors]);

    const moveToEdge = useCallback(edge => {
        const viewport = viewportRef.current;
        if (!viewport) return;
        following.current = followTail && edge === 'tail';
        savedAnchors.current = [];
        viewport.scrollTop = edge === 'tail' ? viewport.scrollHeight : 0;
        if (!following.current) capture(viewport);
        onFollowChange?.(following.current);
    }, [capture, onFollowChange, followTail]);

    const moveToAnchor = useCallback(key => {
        const viewport = viewportRef.current;
        const node = readAnchors().find(candidate => candidate.getAttribute(anchorAttribute) === key);
        if (!viewport || !node) return false;
        following.current = false;
        savedAnchors.current = [];
        const offset = node.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        viewport.scrollTop = Math.max(0, Math.min(viewport.scrollHeight - viewport.clientHeight,
            viewport.scrollTop + offset - Math.min(40, viewport.clientHeight / 4)));
        capture(viewport);
        node.focus({ preventScroll: true });
        onFollowChange?.(false);
        return true;
    }, [anchorAttribute, readAnchors, capture, onFollowChange]);

    useLayoutEffect(() => {
        if (!initialized.current) {
            initialized.current = true;
            // An ascending restored page is a reader, not a growing live
            // chat. Establish its top anchor before lazy images decode.
            if (!followTail) {
                moveToEdge('start');
                return;
            }
        }
        if (suspendFollow) pauseFollow();
        else keepPosition();
    });

    // Late image/layout and viewport resizing use the same reader policy.
    useLayoutEffect(() => {
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(keepPosition);
        if (viewportRef.current) observer.observe(viewportRef.current);
        if (contentRef.current) observer.observe(contentRef.current);
        return () => observer.disconnect();
    }, [keepPosition]);

    return { viewportRef, contentRef, onScroll, pauseFollow, moveToEdge, moveToAnchor };
}
