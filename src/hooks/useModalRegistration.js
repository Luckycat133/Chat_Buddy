import { useLayoutEffect, useRef } from 'react';
import { registerModal } from './modalKeyboardAuthority';

/** Track the actual committed element, not only an isOpen boolean. The ref
 * may be replaced by a conditional form or a new dialog on the same render. */
export function useModalRegistration(containerRef, isActive, onClose, initialFocus) {
    const latestClose=useRef(onClose);
    const registered=useRef(null);
    useLayoutEffect(()=>{
        latestClose.current=onClose;
        const element=isActive?containerRef.current:null;
        if (element===registered.current?.element) return;
        registered.current?.release();
        registered.current=element?{element,release:registerModal(element,{getOnClose:()=>latestClose.current,initialFocus})}:null;
    });
    useLayoutEffect(()=>()=>{
        registered.current?.release();
        registered.current=null;
    },[]);
}
