/** An IME may deliver Escape or an ordinary key while confirming a candidate.
 * Safari/older keyboards can report 229 without isComposing. */
export function isCompositionKey(event) {
    return event.isComposing || event.keyCode === 229 || event.key === 'Process';
}

export function isTextEntryTarget(element) {
    if (typeof element?.closest !== 'function') return false;
    if (element.closest('input, textarea, select, [role="textbox"], [role="combobox"]')) return true;
    if (element.isContentEditable) return true;
    const editable = element.closest('[contenteditable]');
    return !!editable && ['', 'true', 'plaintext-only'].includes(editable.getAttribute('contenteditable').toLowerCase());
}
