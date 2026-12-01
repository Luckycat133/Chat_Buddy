import { afterEach, describe, expect, it } from 'vitest';
import { getFocusable, trapTabKey } from './focusTrap';

function fixture() {
    document.body.innerHTML = '<button id="outside">Outside</button><div id="dialog" tabindex="-1"><button id="first">First</button><button id="last">Last</button></div>';
    const container = document.getElementById('dialog');
    for (const element of container.querySelectorAll('button')) {
        Object.defineProperty(element, 'offsetParent', { value: container });
    }
    return container;
}
function tab(container, shiftKey = false) {
    const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true });
    trapTabKey(event, container);
    return event;
}
afterEach(() => { document.body.innerHTML = ''; });
describe('shared dialog keyboard boundaries', () => {
    it('wraps backward from the initially focused dialog', () => {
        const container = fixture(); container.focus();
        expect(tab(container, true).defaultPrevented).toBe(true);
        expect(document.activeElement.id).toBe('last');
    });
    it('wraps forward and backward at the button boundaries', () => {
        const container = fixture(); document.getElementById('last').focus();
        tab(container); expect(document.activeElement.id).toBe('first');
        tab(container, true); expect(document.activeElement.id).toBe('last');
    });
    it('leaves ordinary in-dialog navigation to the browser', () => {
        const container = fixture(); document.getElementById('first').focus();
        expect(tab(container).defaultPrevented).toBe(false);
    });
    it('recovers focus that moved outside a document-level trap', () => {
        const container = fixture(); document.getElementById('outside').focus();
        tab(container); expect(document.activeElement.id).toBe('first');
    });
    it('keeps an empty dialog focused and excludes hidden descendants', () => {
        const container = fixture();
        for (const button of container.querySelectorAll('button')) button.hidden = true;
        expect(getFocusable(container)).toEqual([]);
        tab(container); expect(document.activeElement).toBe(container);
    });
});
