import { useEffect, useRef } from 'react';

import { getFocusable, trapTabKey } from './focusTrap';

/**
 * Traps keyboard focus within a container while active.
 * Restores focus to the previously-focused element on cleanup.
 *
 * @param {boolean} isActive - Whether the trap is active
 * @returns {React.RefObject} - Attach to the container element
 */
export function useFocusTrap(isActive = true, onClose) {
    const containerRef = useRef(null);
    const previousFocusRef = useRef(null);
    const onCloseRef = useRef(onClose);

    useEffect(() => {
        onCloseRef.current = onClose;
    }, [onClose]);

    useEffect(() => {
        if (!isActive || !containerRef.current) return;

        previousFocusRef.current = document.activeElement;

        const container = containerRef.current;

        // Focus first focusable element
        const focusFrame = requestAnimationFrame(() => {
            const elements = getFocusable(container);
            const preferred = container.querySelector('[autofocus]');
            if (preferred instanceof HTMLElement && preferred.offsetParent !== null) {
                preferred.focus();
            } else if (elements.length > 0) {
                elements[0].focus();
            } else {
                container.focus();
            }
        });

        const handleKeyDown = (e) => {
            if (e.key === 'Escape' && onCloseRef.current) {
                e.preventDefault();
                e.stopPropagation();
                onCloseRef.current();
                return;
            }
            trapTabKey(e, container);
        };

        container.addEventListener('keydown', handleKeyDown);

        return () => {
            cancelAnimationFrame(focusFrame);
            container.removeEventListener('keydown', handleKeyDown);
            if (previousFocusRef.current instanceof HTMLElement && previousFocusRef.current.isConnected) {
                previousFocusRef.current.focus({ preventScroll: true });
            }
        };
    }, [isActive]);

    return containerRef;
}
