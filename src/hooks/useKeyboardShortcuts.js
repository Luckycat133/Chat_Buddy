import { useEffect } from 'react';
import { hasActiveModal } from './modalKeyboardAuthority';
import { isCompositionKey, isTextEntryTarget } from './keyboardEvents';

/** Global application shortcuts. They never operate through a modal or
 * reinterpret browser shortcuts, IME candidate keys or a handled event. */
export function useKeyboardShortcuts(shortcuts) {
    useEffect(() => {
        const handler = (e) => {
            if (e.defaultPrevented || e.repeat || isCompositionKey(e) || e.altKey ||
                e.getModifierState?.('AltGraph') || (e.ctrlKey && e.metaKey) || hasActiveModal(document)) return;
            const hasMod = e.ctrlKey || e.metaKey;
            for (const shortcut of shortcuts) {
                const wantsMod = shortcut.ctrl ?? false;
                const wantsShift = shortcut.shift ?? false;
                if (e.key.toLowerCase() !== shortcut.key.toLowerCase() || wantsMod !== hasMod || wantsShift !== e.shiftKey) continue;
                // Inspect the initiating element as well as the active element;
                // composition widgets and contenteditable descendants can retarget events.
                const skipInputs = shortcut.skipInputs ?? wantsMod;
                if (skipInputs && (isTextEntryTarget(e.target) || isTextEntryTarget(document.activeElement))) continue;
                e.preventDefault();
                shortcut.action();
                return;
            }
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    }, [shortcuts]);
}
