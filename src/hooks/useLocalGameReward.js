import { useCallback,useLayoutEffect,useRef,useState } from 'react';
import { useSocial } from '../context/SocialContext';

/** A completed game action owns one ledger receipt. The result remains valid
 * if a button or modal goes away; only its presentation is session-scoped. */
export function useLocalGameReward(){
    const {awardGame}=useSocial();const active=useRef(false),generation=useRef(0);
    const [state,setState]=useState({pending:0,credited:0,failed:false});
    useLayoutEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
    const claim=useCallback(async(amount,complete=true)=>{
        if(!active.current)return {ok:false,current:false};
        const owner=generation.current;setState(previous=>({...previous,pending:previous.pending+1}));
        let ok=false;try{ok=await awardGame(amount,complete);}catch{/* Never advertise an unknown reward as saved. */}
        const current=active.current&&owner===generation.current;
        if(current)setState(previous=>({pending:Math.max(0,previous.pending-1),credited:previous.credited+(ok?amount:0),failed:previous.failed||!ok}));
        return {ok,current};
    },[awardGame]);
    const reset=useCallback(()=>{generation.current++;setState({pending:0,credited:0,failed:false});},[]);
    return {...state,claim,reset};
}
