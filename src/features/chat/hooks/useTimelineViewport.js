import { useCallback, useLayoutEffect, useRef } from 'react';

const TAIL_TOLERANCE_PX = 64;

/**
 * A chat timeline follows incoming content only while the reader remains
 * near its tail. The scroll container (not the surrounding page) owns the
 * position. A focused history message explicitly relinquishes tail follow.
 */
export function useTimelineViewport(suspendFollow = false) {
    const viewportRef = useRef(null);
    const contentRef = useRef(null);
    const following = useRef(true);

    const pauseFollow = useCallback(() => { following.current = false; }, []);

    const onScroll = useCallback(event => {
        const viewport = event.currentTarget;
        const remaining = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
        following.current = remaining <= TAIL_TOLERANCE_PX;
    }, []);

    const keepTail = useCallback(() => {
        const viewport = viewportRef.current;
        if (following.current && viewport) viewport.scrollTop = viewport.scrollHeight;
    }, []);

    // A synchronously committed append, stream token, edit or activity bubble
    // may change the height. Avoid a paint at the wrong position.
    useLayoutEffect(() => {
        if (suspendFollow) pauseFollow();
        else keepTail();
    });

    // Late image/code/diagram layout and viewport resizing need the same
    // policy, rather than forcibly yanking a reader back to the bottom.
    useLayoutEffect(() => {
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(keepTail);
        if (viewportRef.current) observer.observe(viewportRef.current);
        if (contentRef.current) observer.observe(contentRef.current);
        return () => observer.disconnect();
    }, [keepTail]);

    return { viewportRef, contentRef, onScroll, pauseFollow };
}
