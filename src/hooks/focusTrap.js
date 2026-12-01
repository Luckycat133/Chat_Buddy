const FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), textarea:not([disabled]), ' +
    'input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function getFocusable(container) {
    return [...container.querySelectorAll(FOCUSABLE_SELECTOR)]
        .filter(element => element instanceof HTMLElement &&
            !element.closest('[hidden]') && element.offsetParent !== null);
}

export function trapTabKey(event, container) {
    if (event.key !== 'Tab') return;
    const elements = getFocusable(container);
    const first = elements[0];
    const last = elements[elements.length - 1];
    const active = document.activeElement;
    // A dialog initially focuses its container; Shift+Tab must stay inside too.
    if (!first || !elements.includes(active) ||
        (event.shiftKey ? active === first : active === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
        if (!first) container.focus();
    }
}
