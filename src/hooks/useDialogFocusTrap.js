import { useEffect, useRef } from 'react';

import { trapTabKey } from './focusTrap';

export function useDialogFocusTrap(dialogRef, onClose) {
    const onCloseRef = useRef(onClose);

    useEffect(() => {
        onCloseRef.current = onClose;
    }, [onClose]);

    useEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return undefined;

        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';

        const focusDialog = window.requestAnimationFrame(() => {
            dialog.focus({ preventScroll: true });
        });

        const handleKeyDown = (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onCloseRef.current?.();
                return;
            }

            trapTabKey(event, dialog);
        };

        document.addEventListener('keydown', handleKeyDown, true);
        return () => {
            window.cancelAnimationFrame(focusDialog);
            document.removeEventListener('keydown', handleKeyDown, true);
            document.body.style.overflow = previousOverflow;
            if (opener?.isConnected) opener.focus({ preventScroll: true });
        };
    }, [dialogRef]);
}
