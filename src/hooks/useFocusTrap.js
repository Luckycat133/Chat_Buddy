import { useRef } from 'react';
import { useModalRegistration } from './useModalRegistration';

/** Attach to the modal panel. Focus, Escape, restore and scroll use the same
 * document owner as the legacy document-level dialog hook. */
export function useFocusTrap(isActive = true, onClose) {
    const containerRef=useRef(null);
    useModalRegistration(containerRef,isActive,onClose,'first');
    return containerRef;
}
