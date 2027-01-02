import { getFocusable, isAvailableFocusTarget, isEnabledFocusTarget, trapTabKey } from './focusTrap';
import { isCompositionKey } from './keyboardEvents';

const registries = new WeakMap();
const topEntry = state => state.entries.findLast(entry => entry.container.isConnected);

function tryFocus(element) {
    if (!element?.isConnected || typeof element.focus !== 'function') return false;
    element.focus({ preventScroll: true });
    return element.ownerDocument.activeElement === element;
}

function focusInside(entry, preferred = null, initial = false) {
    const {container}=entry;
    if (preferred && container.contains(preferred) && isAvailableFocusTarget(preferred) && tryFocus(preferred)) return;
    const current=container.ownerDocument.activeElement;
    if (container.contains(current) && (current===container || isEnabledFocusTarget(current))) return;
    if (!initial && entry.lastFocused && container.contains(entry.lastFocused) &&
        isAvailableFocusTarget(entry.lastFocused) && tryFocus(entry.lastFocused)) return;
    if (entry.initialFocus !== 'container' || !initial) {
        const declared=container.querySelector('[data-autofocus], [autofocus]');
        if (declared && isAvailableFocusTarget(declared) && tryFocus(declared)) return;
        for (const element of getFocusable(container)) if (tryFocus(element)) return;
    }
    tryFocus(container);
}

function acquireScroll(state) {
    const body=state.document.body;
    const axes=['overflow-x','overflow-y'].map(name=>({ name,value:body.style.getPropertyValue(name),priority:body.style.getPropertyPriority(name) }));
    const priority=axes.some(axis=>axis.priority==='important')?'important':'';
    state.scroll={body,axes,priority};
    body.style.setProperty('overflow','hidden',priority);
}
function releaseScroll(state) {
    const lease=state.scroll;
    state.scroll=null;
    if (!lease) return;
    // Treat each longhand as a separate receipt. The shorthand may be empty
    // for an old one-axis style, or become empty when another owner writes
    // only Y. Releasing our unchanged X must not erase the new Y.
    const style=lease.body.style;
    for (const {name,value,priority} of lease.axes) {
        if (style.getPropertyValue(name)!=='hidden' || style.getPropertyPriority(name)!==lease.priority) continue;
        if (value) style.setProperty(name,value,priority);
        else style.removeProperty(name);
    }
}

function updateModalSemantics(state) {
    const top=topEntry(state);
    for (const entry of state.entries) {
        if (entry.originalModal === 'true') entry.container.setAttribute('aria-modal',entry===top?'true':'false');
    }
    state.observer?.disconnect();
    if (top && state.observer) state.observer.observe(top.container, {
        subtree:true, childList:true, attributes:true,
        attributeFilter:['disabled','hidden','inert','tabindex','style','class','type','open'],
    });
}

function focusIsExternal(document, removed) {
    const current=document.activeElement;
    return current && current!==document.body && current!==document.documentElement &&
        !removed.contains(current) && isEnabledFocusTarget(current);
}
function scheduleRestore(state, entry) {
    const ticket={ opener:entry.opener, removed:entry.container, owner:topEntry(state) };
    state.pendingRestore=ticket;
    // React can remove a whole stack in one commit, or install a replacement
    // before the old ref cleanup runs. Restore only after the complete commit.
    queueMicrotask(()=>{
        if (state.pendingRestore!==ticket) return;
        state.pendingRestore=null;
        const top=topEntry(state);
        if (top!==ticket.owner) return;
        if (top) focusInside(top,ticket.opener);
        else if (!focusIsExternal(state.document,ticket.removed) && isAvailableFocusTarget(ticket.opener)) tryFocus(ticket.opener);
    });
}

function createRegistry(document) {
    const state={document,entries:[],scroll:null,pendingRestore:null,redirecting:false,observer:null};
    const Observer=document.defaultView?.MutationObserver;
    if (Observer) state.observer=new Observer(()=>{
        const top=topEntry(state);
        // A dynamic form/quiz may remove its focused button. Recover only
        // after commit and after any pending opener restoration, never while
        // a newer modal is getting its declared initial focus.
        if (top && top.frame===null && !state.pendingRestore) focusInside(top);
    });
    state.keydown=event=>{
        const top=topEntry(state);
        if (!top || event.defaultPrevented || isCompositionKey(event)) return;
        if (event.key==='Escape') {
            // Local widgets get the first chance to consume Escape. Once the
            // application modal owns it, even a held key cannot dismiss the
            // next layer or trigger a second document-level close.
            const close=top.getOnClose();
            event.preventDefault();
            event.stopImmediatePropagation();
            if (!event.repeat) close?.();
        } else if (event.key==='Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
            trapTabKey(event,top.container);
        }
    };
    state.focusin=event=>{
        const top=topEntry(state);
        if (!top || state.redirecting) return;
        if (top.container.contains(event.target)) {
            top.lastFocused=event.target;
            return;
        }
        state.redirecting=true;
        try { focusInside(top); } finally { state.redirecting=false; }
    };
    return state;
}

export function hasActiveModal(document) {
    const state=registries.get(document);
    return Boolean(state && topEntry(state));
}

/** Register a committed modal element. There is one keyboard owner and one
 * scroll lease per document, regardless of which existing hook opened it. */
export function registerModal(container, {getOnClose,initialFocus='first'}) {
    const document=container.ownerDocument;
    const view=document.defaultView;
    let state=registries.get(document);
    if (!state) {
        state=createRegistry(document);
        registries.set(document,state);
    }
    const previous=topEntry(state);
    const pending=state.pendingRestore;
    const focused=document.activeElement;
    const opener=[focused,previous?.lastFocused,previous?.opener,pending?.opener].find(element=>
        element?.isConnected && element!==document.body && element!==document.documentElement &&
        !container.contains(element) && !pending?.removed.contains(element)) || null;
    const openerOwner=opener?state.entries.findLast(existing=>existing.container.contains(opener)):null;
    const entry={ container,getOnClose,initialFocus,opener,openerOwner,
        lastFocused:null,originalModal:container.getAttribute('aria-modal'),hadTabIndex:container.hasAttribute('tabindex'),frame:null };
    state.pendingRestore=null;
    if (!state.entries.length) {
        acquireScroll(state);
        // Bubble, rather than capture: descendant editors may handle Escape.
        // Global app shortcuts consult the active owner regardless of listener order.
        document.addEventListener('keydown',state.keydown);
        document.addEventListener('focusin',state.focusin,true);
    }
    // React commits child effects before ancestors during a simultaneous
    // mount. A containing ancestor must not supersede its already-mounted child.
    const descendant=state.entries.findIndex(existing=>container.contains(existing.container));
    if (descendant===-1) state.entries.push(entry);
    else state.entries.splice(descendant,0,entry);
    if (!entry.hadTabIndex) container.setAttribute('tabindex','-1');
    updateModalSemantics(state);
    entry.frame=view.requestAnimationFrame(()=>{
        entry.frame=null;
        if (topEntry(state)===entry) focusInside(entry,null,true);
    });
    let released=false;
    return ()=>{
        if (released) return;
        released=true;
        if (entry.frame!==null) view.cancelAnimationFrame(entry.frame);
        const index=state.entries.indexOf(entry);
        const wasTop=index===state.entries.length-1;
        state.entries.splice(index,1);
        // A surviving child may outlive its opener's layer. Transfer only
        // captured openers that actually belonged to the retiring layer.
        for (const survivor of state.entries) {
            if (survivor.openerOwner===entry || (survivor.opener && container.contains(survivor.opener))) {
                survivor.opener=entry.opener;
                survivor.openerOwner=entry.openerOwner;
            }
        }
        if (!entry.hadTabIndex && container.getAttribute('tabindex')==='-1') container.removeAttribute('tabindex');
        if (entry.originalModal==='true' && container.getAttribute('aria-modal')==='false') container.setAttribute('aria-modal','true');
        updateModalSemantics(state);
        if (!state.entries.length) {
            document.removeEventListener('keydown',state.keydown);
            document.removeEventListener('focusin',state.focusin,true);
            releaseScroll(state);
        }
        if (wasTop) scheduleRestore(state,entry);
    };
}
