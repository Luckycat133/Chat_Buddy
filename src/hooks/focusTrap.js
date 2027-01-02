const FOCUSABLE_SELECTOR = [
    'a[href]', 'area[href]', 'button', 'textarea', 'input', 'select',
    'summary', 'iframe', 'audio[controls]', 'video[controls]',
    '[tabindex]', '[contenteditable]:not([contenteditable="false"])',
].join(',');

export function isEnabledFocusTarget(element) {
    const view = element?.ownerDocument?.defaultView;
    if (!view || !(element instanceof view.HTMLElement) || !element.isConnected ||
        element.closest('[hidden], [inert]') || element.matches(':disabled, input[type="hidden"]')) return false;
    const closed=element.closest('details:not([open])');
    if (closed && closed!==element && ![...closed.children].find(child=>child.matches('summary'))?.contains(element)) return false;
    const style = view.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse';
}

export function isAvailableFocusTarget(element) {
    if (!isEnabledFocusTarget(element)) return false;
    // Fixed-position elements and some legitimate focus targets have no
    // offsetParent. A nonempty client-rect list is browser layout evidence.
    return element.offsetParent !== null || element.getClientRects().length > 0;
}

function tabOrder(element) {
    return element.tabIndex > 0 ? element.tabIndex : Number.MAX_SAFE_INTEGER;
}

function isSequentialStop(element) {
    if (!isAvailableFocusTarget(element)) return false;
    if (element.hasAttribute('tabindex')) return element.tabIndex >= 0;
    if (element.matches('[contenteditable]')) {
        const value = element.getAttribute('contenteditable').toLowerCase();
        const ancestor=element.parentElement?.closest('[contenteditable]');
        return ['', 'true', 'plaintext-only'].includes(value) &&
            (!ancestor || ancestor.getAttribute('contenteditable').toLowerCase()==='false');
    }
    if (element.matches('summary')) return element.parentElement?.matches('details') &&
        [...element.parentElement.children].find(child => child.matches('summary')) === element;
    return true;
}

function isNamedRadio(element) { return element?.matches?.('input[type="radio"]') && Boolean(element.name); }
function radioOwner(element) { return element.form || element.getRootNode(); }
function sameStop(a,b) {
    return a===b || (isNamedRadio(a) && isNamedRadio(b) && a.name===b.name && radioOwner(a)===radioOwner(b));
}

export function getFocusable(container, reverseRadios = false) {
    const ordered = [...container.querySelectorAll(FOCUSABLE_SELECTOR)]
        .filter(isSequentialStop)
        .sort((a, b) => tabOrder(a) - tabOrder(b));
    // Named radios in the same form/tree have a single sequential keyboard
    // stop. A group in another form is an independent group.
    const groups = new Map();
    for (const element of reverseRadios ? [...ordered].reverse() : ordered) {
        if (!isNamedRadio(element)) continue;
        const owner=radioOwner(element);
        if (!groups.has(owner)) groups.set(owner, new Map());
        const names=groups.get(owner);
        if (!names.has(element.name)) names.set(element.name, element);
        if (element.checked) names.set(element.name, element);
    }
    return ordered.filter(element => !isNamedRadio(element) ||
        groups.get(radioOwner(element)).get(element.name) === element);
}

export function trapTabKey(event, container) {
    if (event.key !== 'Tab' || event.defaultPrevented) return;
    const elements = getFocusable(container);
    const first = elements[0];
    const last = event.shiftKey ? getFocusable(container, true).at(-1) : elements.at(-1);
    const active = container.ownerDocument.activeElement;
    // A dialog initially focuses its container; Shift+Tab must stay inside too.
    if (!first || !elements.some(element=>sameStop(element,active)) ||
        (event.shiftKey ? sameStop(active,first) : sameStop(active,last))) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
        if (!first) container.focus();
    }
}
