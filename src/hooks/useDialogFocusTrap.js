import { useModalRegistration } from './useModalRegistration';

/** Model Switcher keeps its existing container-first initial focus, but no
 * longer competes with other modal layers or owns a separate scroll lock. */
export function useDialogFocusTrap(dialogRef, onClose) {
    useModalRegistration(dialogRef,true,onClose,'container');
}
