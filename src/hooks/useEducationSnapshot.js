import {useCallback,useEffect,useState} from 'react';
import {
    EDUCATION_EVENT,EDUCATION_CHANNEL,readEducationSnapshot,sameEducationSnapshot,
    receiveEducationChange,receiveEducationStorage,
} from '../services/storage/educationAuthority.js';

/** Panels share one read-only projection and refresh from actual stored
 * bytes, never from a write attempt's proposed state. Notifications contain
 * no learning records, topic names, scores or account information. */
export function useEducationSnapshot(){
    const [snapshot,setSnapshot]=useState(readEducationSnapshot);
    const refresh=useCallback(()=>{
        const next=readEducationSnapshot();
        setSnapshot(previous=>sameEducationSnapshot(previous,next)?previous:next);
        return next;
    },[]);
    useEffect(()=>{
        const storage=event=>{if(receiveEducationStorage(event))refresh();};
        const visible=()=>{if(!document.hidden)refresh();};
        globalThis.addEventListener(EDUCATION_EVENT,refresh);
        globalThis.addEventListener('storage',storage);
        globalThis.addEventListener('focus',refresh);
        document.addEventListener('visibilitychange',visible);
        let channel;
        try{
            if(typeof BroadcastChannel==='function'){
                channel=new BroadcastChannel(EDUCATION_CHANNEL);
                channel.onmessage=event=>{if(receiveEducationChange(event.data))refresh();};
            }
        }catch{/* native storage/focus */}
        return()=>{
            globalThis.removeEventListener(EDUCATION_EVENT,refresh);
            globalThis.removeEventListener('storage',storage);
            globalThis.removeEventListener('focus',refresh);
            document.removeEventListener('visibilitychange',visible);
            channel?.close();
        };
    },[refresh]);
    return {snapshot,refresh};
}
