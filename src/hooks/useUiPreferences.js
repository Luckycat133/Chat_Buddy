import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { PREFERENCE_KEYS, PREFERENCE_EVENT, PREFERENCE_CHANNEL, receivePreferenceChange } from '../config/preferenceAuthority.js';
import { readUiPreferenceSnapshot, sameUiPreferenceSnapshot, mutateUiPreferences } from '../config/uiPreferencesStore.js';

/** Both existing providers use the same durable commands and notifications,
 * without introducing a new combined persisted object or changing provider
 * construction for other consumers. */
export function useUiPreferences() {
    const [snapshot,publish]=useState(readUiPreferenceSnapshot);
    const latest=useRef(snapshot),active=useRef(false),sequence=useRef(0),controllers=useRef(new Set());
    const [pendingCount,setPendingCount]=useState(0);
    const [error,setError]=useState(null);
    const refresh=useCallback(()=>{
        const state=readUiPreferenceSnapshot();
        latest.current=state;
        publish(previous=>sameUiPreferenceSnapshot(previous,state)?previous:state);
        return state;
    },[]);
    const retry=useCallback(()=>{setError(null);return refresh();},[refresh]);
    useLayoutEffect(()=>{
        active.current=true;
        const pending=controllers.current;
        return()=>{active.current=false;for(const controller of pending)controller.abort();pending.clear();};
    },[]);
    useEffect(()=>{
        const changed=event=>{if(event.key===null||PREFERENCE_KEYS.includes(event.key))refresh();};
        const visible=()=>{if(!document.hidden)refresh();};
        globalThis.addEventListener(PREFERENCE_EVENT,refresh);
        globalThis.addEventListener('storage',changed);
        globalThis.addEventListener('focus',refresh);
        document.addEventListener('visibilitychange',visible);
        let channel;
        try{
            if(typeof BroadcastChannel==='function'){
                channel=new BroadcastChannel(PREFERENCE_CHANNEL);
                channel.onmessage=event=>{if(receivePreferenceChange(event.data))refresh();};
            }
        }catch{/* storage/focus remain available */}
        return()=>{
            globalThis.removeEventListener(PREFERENCE_EVENT,refresh);
            globalThis.removeEventListener('storage',changed);
            globalThis.removeEventListener('focus',refresh);
            document.removeEventListener('visibilitychange',visible);
            channel?.close();
        };
    },[refresh]);
    const submit=useCallback(async(operation,opened=latest.current)=>{
        const controller=new AbortController(),id=++sequence.current;
        controllers.current.add(controller);setPendingCount(count=>count+1);setError(null);
        try{
            const receipt=await mutateUiPreferences(opened,operation,controller.signal);
            if(active.current&&sequence.current===id&&!controller.signal.aborted){
                refresh();if(!receipt.ok)setError(receipt.error);
            }
            return receipt;
        }finally{
            controllers.current.delete(controller);
            if(active.current)setPendingCount(count=>Math.max(0,count-1));
        }
    },[refresh]);
    return {snapshot,submit,preferencePending:pendingCount>0,preferenceError:error,retryPreferences:retry};
}
