import {useCallback,useEffect,useLayoutEffect,useRef} from 'react';
import {failure} from '../services/localMomentsStore';

/** One opened local form owns its draft-field receipt. Autosave, explicit
 * close, discard and publish serialize on that form's receipt; none may
 * rebase a stale draft onto another document's edit. */
export function useMomentDraftSession({guard,saveDraft,createPost,generation}){
    const opened=useRef(guard),chain=useRef(Promise.resolve()),lifetime=useRef(null),actions=useRef({saveDraft,createPost});
    useLayoutEffect(()=>{actions.current={saveDraft,createPost};},[saveDraft,createPost]);
    useEffect(()=>{
        const controller=new AbortController();lifetime.current=controller;
        return ()=>controller.abort();
    },[generation]);
    const enqueue=useCallback(work=>{
        const owner=lifetime.current;
        const pending=chain.current.catch(()=>{}).then(async()=>{
            if(!owner||owner.signal.aborted)return failure('local_moments_cancelled');
            const result=await work(actions.current,opened,owner.signal);
            return {...result,retired:owner.signal.aborted||lifetime.current!==owner};
        });
        chain.current=pending.catch(()=>{});
        return pending;
    },[]);
    const persist=useCallback(value=>enqueue(async(current,receipt,signal)=>{
        const result=await current.saveDraft(value,receipt.current,signal);
        if(result.success)receipt.current=result.guard;
        return result;
    }),[enqueue]);
    const publish=useCallback((content,images,options)=>enqueue(async(current,receipt,signal)=>{
        const result=await current.createPost(content,images,null,'user-me',{...options,openedDraft:receipt.current,signal});
        if(result.success)receipt.current=result.draftGuard;
        return result;
    }),[enqueue]);
    return {persist,publish};
}
