import React, { StrictMode, useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFocusable, trapTabKey } from './focusTrap';
import { useFocusTrap } from './useFocusTrap';
import { useDialogFocusTrap } from './useDialogFocusTrap';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';

// jsdom has no layout; give rendered fixture controls geometry. The native
// Playwright regression separately exercises real focus and browser Tab order.
beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function () {
        return this.closest('[hidden]') || this.style.display === 'none' ? null : this.parentElement;
    });
    document.body.style.overflow = 'auto';
});
afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
    document.body.style.overflow = '';
    vi.restoreAllMocks();
});
const raf = () => act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
const settle = () => act(async () => {});
const key = (target, name, options = {}) => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options });
    fireEvent(target, event);
    return event;
};
function raw(html) {
    const root = document.createElement('div');
    root.innerHTML = html;
    document.body.appendChild(root);
    return root;
}
const ids = root => getFocusable(root).map(node => node.id);
function Modal({ name, onClose, children, active = true, marker = false, onKeyDown }) {
    const ref = useFocusTrap(active, onClose);
    return active && <div ref={ref} role="dialog" aria-modal="true" aria-label={name} onKeyDown={onKeyDown}>
        <button>{name} first</button>
        {marker && <input aria-label={`${name} preferred`} data-autofocus="true" />}
        {children}
        <button>{name} last</button>
    </div>;
}
function Sheet({ name, onClose, children }) {
    const ref = useRef(null);
    useDialogFocusTrap(ref, onClose);
    return <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={name}>
        <button>{name} first</button>{children}<button>{name} last</button>
    </div>;
}
function Keys({ action, children, shift = false }) {
    useKeyboardShortcuts([{ key: 'k', ctrl: true, shift, action }]);
    return children;
}
const button = name => screen.getByRole('button', { name, exact: true });
const dialog = name => screen.getByRole('dialog', { name, exact: true });
const active = () => document.activeElement;

describe('sequential dialog focus candidates', () => {
    it('excludes every negative tabindex, disabled fieldset and hidden type input', () => {
        const root = raw('<button id="ok">OK</button><a href="#" tabindex="-2" id="negative">negative</a><fieldset disabled><button id="disabled">disabled</button></fieldset><input id="hidden" type="hidden"><button tabindex="0" id="zero">zero</button>');
        expect(ids(root)).toEqual(['ok', 'zero']);
    });
    it('excludes inert and visibility-hidden controls without dropping visible fixed controls', () => {
        const root = raw('<div inert><button id="inert">inert</button></div><button id="hidden" style="visibility:hidden">hidden</button><button id="fixed" style="position:fixed">fixed</button>');
        const fixed = root.querySelector('#fixed');
        Object.defineProperty(fixed, 'offsetParent', { value: null });
        vi.spyOn(fixed, 'getClientRects').mockReturnValue([{ width: 20, height: 20 }]);
        expect(ids(root)).toEqual(['fixed']);
    });
    it('matches positive tabindex order rather than DOM order', () => {
        const root = raw('<button id="ordinary">ordinary</button><button id="two" tabindex="2">two</button><button id="one" tabindex="1">one</button><button id="last">last</button>');
        expect(ids(root)).toEqual(['one', 'two', 'ordinary', 'last']);
        root.querySelector('#one').focus();
        trapTabKey(key(root.querySelector('#one'), 'Tab', { shiftKey: true }), root);
        expect(active().id).toBe('last');
    });
    it('keeps collapsed details out of Tab and wraps backwards into the last unchecked radio', () => {
        const root=raw('<button id="first">First</button><details><summary id="summary">Closed</summary><button id="collapsed">hidden</button></details><input id="r1" type="radio" name="unchecked"><input id="r2" type="radio" name="unchecked">');
        expect(ids(root)).toEqual(['first','summary','r1']);
        root.querySelector('#first').focus();trapTabKey(key(active(),'Tab',{shiftKey:true}),root);
        expect(active().id).toBe('r2');
        trapTabKey(key(active(),'Tab'),root);expect(active().id).toBe('first');
    });
    it('retains the actual checked radio stop and contenteditable control', () => {
        const root = raw('<input id="not-checked" type="radio" name="choice"><input id="checked" checked type="radio" name="choice"><div contenteditable="true" id="edit">Edit</div><button id="end">End</button>');
        expect(ids(root)).toEqual(['checked', 'edit', 'end']);
    });
});

describe('shared modal lifetime', () => {
    it('recovers focus moved outside an ordinary modal and wraps Tab outside its subtree', async () => {
        render(<><button>Outside</button><Modal name="dialog" /></>);
        await raf(); expect(active()).toBe(button('dialog first'));
        button('Outside').focus();
        expect(dialog('dialog')).toContainElement(active());
        button('dialog last').focus();
        expect(key(active(), 'Tab').defaultPrevented).toBe(true);
        expect(active()).toBe(button('dialog first'));
    });
    it('a document-level older sheet cannot intercept Escape from a newly opened ordinary modal', async () => {
        const outer = vi.fn(), inner = vi.fn();
        const view = render(<><Sheet key="outer" name="outer" onClose={outer} /></>);
        await raf();button('outer last').focus();
        view.rerender(<><Sheet key="outer" name="outer" onClose={outer} /><Modal key="inner" name="inner" onClose={inner} /></>);
        await raf(); key(active(), 'Escape');
        expect(inner).toHaveBeenCalledOnce(); expect(outer).not.toHaveBeenCalled();
    });
    it('only the innermost simultaneous nested sheet handles Escape once', async () => {
        const outer = vi.fn(), inner = vi.fn();
        render(<Sheet name="outer" onClose={outer}><Sheet name="inner" onClose={inner} /></Sheet>);
        await raf(); expect(dialog('inner')).toContainElement(active());
        key(active(), 'Escape');
        expect(inner).toHaveBeenCalledOnce(); expect(outer).not.toHaveBeenCalled();
    });
    it('ordinary and legacy sheet traps share a body scroll lease; older out-of-order teardown cannot release it', async () => {
        const view = render(<><Sheet key="outer" name="outer" /></>);
        await raf();
        view.rerender(<><Sheet key="outer" name="outer" /><Modal key="inner" name="inner" /></>);
        await raf();
        expect(document.body.style.overflow).toBe('hidden');
        view.rerender(<><Modal key="inner" name="inner" /></>);
        await settle(); expect(document.body.style.overflow).toBe('hidden');
        expect(dialog('inner')).toContainElement(active());
        view.unmount(); await settle();expect(document.body.style.overflow).toBe('auto');
    });
    it('restores the nested opener and then the original opener without stealing focus on child teardown', async () => {
        const stack = (inner,outer) => <><button>Outside</button>{outer&&<Modal name="outer" />}{inner&&<Modal name="inner" />}</>;
        const view = render(stack(false,false));
        button('Outside').focus();view.rerender(stack(false,true));await raf();
        button('outer last').focus();view.rerender(stack(true,true));await raf();
        view.rerender(stack(false,true));await settle();expect(active()).toBe(button('outer last'));
        view.rerender(stack(false,false));await settle();expect(active()).toBe(button('Outside'));
    });
    it('transfers the original opener when an older overlay is removed underneath a surviving child', async () => {
        const stack = (outer, inner) => <><button>Outside</button>{outer&&<Modal key="outer" name="outer" />}{inner&&<Modal key="inner" name="inner" />}</>;
        const view = render(stack(false,false));
        button('Outside').focus();view.rerender(stack(true,false));await raf();
        button('outer last').focus();view.rerender(stack(true,true));await raf();
        view.rerender(stack(false,true));await settle();expect(active()).toBe(button('inner first'));
        view.rerender(stack(false,false));await settle();expect(active()).toBe(button('Outside'));
    });
    it('does not dismiss a modal during an IME composition or repeated Escape', async () => {
        const close=vi.fn();render(<Sheet name="sheet" onClose={close} />);await raf();
        key(active(),'Escape',{ isComposing:true });key(active(),'Escape',{ repeat:true });
        expect(close).not.toHaveBeenCalled();
        key(active(),'Escape');expect(close).toHaveBeenCalledOnce();
    });
    it('respects an in-dialog child widget that consumes its own Escape', async () => {
        const close=vi.fn();const consume=e=>e.preventDefault();render(<Sheet name="sheet" onClose={close}><input aria-label="child" onKeyDown={consume} /></Sheet>);await raf();
        const child=screen.getByRole('textbox',{name:'child'});child.focus();key(child,'Escape');expect(close).not.toHaveBeenCalled();
    });
    it('keeps deliberate preferred initial focus instead of replacing it with a close button', async () => {
        render(<Modal name="search" marker />);await raf();expect(active()).toBe(screen.getByRole('textbox',{name:'search preferred'}));
    });
    it('focuses a temporarily empty dialog and recovers Tab when no tabbables exist', async () => {
        function Empty() {const ref=useFocusTrap(true);return <section ref={ref} role="dialog" aria-modal="true" aria-label="empty" />;}
        render(<Empty />);await raf();expect(active()).toBe(dialog('empty'));
        expect(key(active(),'Tab',{shiftKey:true}).defaultPrevented).toBe(true);expect(active()).toBe(dialog('empty'));
    });
    it('re-registers a replacement committed element while its hook remains active', async () => {
        function Changing({id}) {const ref=useFocusTrap(true);return <div key={id} ref={ref} role="dialog" aria-modal="true" aria-label={id}><button>{id} first</button></div>;}
        const view=render(<Changing id="old" />);await raf();expect(active()).toBe(button('old first'));
        view.rerender(<Changing id="new" />);await raf();expect(active()).toBe(button('new first'));
        key(active(),'Tab');expect(active()).toBe(button('new first'));
    });
    it('recovers when a focused control disappears during an ordinary committed form update', async () => {
        const view=render(<Modal name="dynamic"><button>Temporary</button></Modal>);await raf();
        button('Temporary').focus();view.rerender(<Modal name="dynamic" />);
        await waitFor(()=>expect(dialog('dynamic')).toContainElement(active()));
    });
    it('keeps a single aria-modal owner and does not reinterpret a held Escape on the resumed layer', async () => {
        const outer=vi.fn(),inner=vi.fn();const stack=open=><><Modal name="outer" onClose={outer}/>{open&&<Modal name="inner" onClose={inner}/>}</>;
        const view=render(stack(true));await raf();
        expect(dialog('outer')).toHaveAttribute('aria-modal','false');expect(dialog('inner')).toHaveAttribute('aria-modal','true');
        key(active(),'Escape');expect(inner).toHaveBeenCalledOnce();view.rerender(stack(false));await settle();
        expect(dialog('outer')).toHaveAttribute('aria-modal','true');key(active(),'Escape',{repeat:true});expect(outer).not.toHaveBeenCalled();
        key(active(),'Escape');expect(outer).toHaveBeenCalledOnce();
    });
    it('preserves a later non-modal scroll owner and the original inline priority', async () => {
        document.body.style.setProperty('overflow','scroll','important');const first=render(<Modal name="first" />);await raf();
        first.unmount();await settle();expect(document.body.style.getPropertyValue('overflow')).toBe('scroll');expect(document.body.style.getPropertyPriority('overflow')).toBe('important');
        const second=render(<Modal name="second" />);await raf();document.body.style.setProperty('overflow','clip');second.unmount();await settle();expect(document.body.style.overflow).toBe('clip');
    });
    it('releases both independently owned scroll axes without erasing a later writer on one axis', async () => {
        const style=document.body.style;
        style.removeProperty('overflow');style.setProperty('overflow-x','scroll','important');style.setProperty('overflow-y','auto');
        const view=render(<Modal name="axes" />);await raf();
        expect(style.overflowX).toBe('hidden');expect(style.overflowY).toBe('hidden');
        // Another owner changes only the vertical axis while the modal owns
        // both. Closing restores the unchanged horizontal axis, not the newer Y.
        style.setProperty('overflow-y','clip');view.unmount();await settle();
        expect(style.overflowX).toBe('scroll');expect(style.getPropertyPriority('overflow-x')).toBe('important');expect(style.overflowY).toBe('clip');
        style.removeProperty('overflow');style.setProperty('overflow-x','visible');
        const other=render(<Modal name="single" />);await raf();other.unmount();await settle();
        expect(style.overflowX).toBe('visible');expect(style.overflowY).toBe('');
    });
    it('preserves the captured opener when a replacement modal commits before the former cleanup restoration', async () => {
        const page=name=><><button>Outside</button>{name&&<Modal key={name} name={name}/>}</>;
        const view=render(page(null));button('Outside').focus();view.rerender(page('old'));await raf();
        view.rerender(page('new'));await raf();expect(active()).toBe(button('new first'));
        view.rerender(page(null));await settle();expect(active()).toBe(button('Outside'));
    });
    it('StrictMode cleanup leaves one close owner, restores scroll and can reopen normally', async () => {
        const close=vi.fn();const view=render(<StrictMode><Modal name="strict" onClose={close} /></StrictMode>);await raf();
        key(active(),'Escape');expect(close).toHaveBeenCalledOnce();view.unmount();await settle();
        expect(document.body.style.overflow).toBe('auto');
        render(<Modal name="replacement" onClose={close} />);await raf();expect(active()).toBe(button('replacement first'));
    });
});

describe('global shortcut admission', () => {
    it('accepts one exact unconsumed shortcut and prevents its default', () => {
        const action=vi.fn();render(<Keys action={action}><button>Outside</button></Keys>);button('Outside').focus();
        expect(key(active(),'k',{ctrlKey:true}).defaultPrevented).toBe(true);expect(action).toHaveBeenCalledOnce();
    });
    it('never dispatches global shortcuts while an ordinary modal owns focus', async () => {
        const action=vi.fn();render(<Keys action={action}><Modal name="editing" /></Keys>);await raf();
        key(active(),'k',{ctrlKey:true});expect(action).not.toHaveBeenCalled();
    });
    it('ignores IME, key repeats, Alt/AltGraph, mixed Mod keys, unexpected Shift and handled keys', () => {
        const action=vi.fn();render(<Keys action={action}><button>Outside</button><button onKeyDown={e=>e.preventDefault()}>Handled</button></Keys>);button('Outside').focus();
        for(const options of [{isComposing:true},{repeat:true},{altKey:true},{metaKey:true},{shiftKey:true},{keyCode:229}]) key(active(),'k',{ctrlKey:true,...options});
        button('Handled').focus();key(active(),'k',{ctrlKey:true});expect(action).not.toHaveBeenCalled();
    });
    it('preserves native shortcuts inside a select, editable descendant and a custom textbox', () => {
        const action=vi.fn();render(<Keys action={action}><select aria-label="select"><option>Choice</option></select><div contentEditable suppressContentEditableWarning><span tabIndex={0} data-testid="editable">editable</span></div><div role="textbox" tabIndex={0}>Custom</div></Keys>);
        for(const node of [screen.getByRole('combobox'),screen.getByTestId('editable'),screen.getByRole('textbox')]){node.focus();key(node,'k',{ctrlKey:true});}
        expect(action).not.toHaveBeenCalled();
    });
    it('continues normal app shortcuts after modal teardown', async () => {
        const action=vi.fn();const page=open=><Keys action={action}><button>Outside</button>{open&&<Modal name="editing" />}</Keys>;const view=render(page(true));await raf();view.rerender(page(false));await settle();button('Outside').focus();key(active(),'k',{metaKey:true});expect(action).toHaveBeenCalledOnce();
    });
});
