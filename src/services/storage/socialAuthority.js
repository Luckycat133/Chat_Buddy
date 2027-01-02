import { withLocalDataMutation } from '../../config/localBackupStore.js';
import { DEFAULT_SOCIAL_DATA, applySocialAction, plain } from '../../core/social/SocialLedger.js';

export const SOCIAL_KEY='chat-buddy-social';
export const SOCIAL_LOCK='chat-buddy:local-social';
export const SOCIAL_EVENT='chat-buddy:social-changed';
export const SOCIAL_CHANNEL='chat-buddy-local-social';
const source=globalThis.crypto?.randomUUID?.()??String(Math.random());
let epoch=0,queue=Promise.resolve(),lastCommitted=null;
const cooldowns=new Map(),consumedReceipts=new WeakSet();
export const socialEpoch=()=>epoch;
const invalidate=()=>{epoch++;lastCommitted=null;cooldowns.clear();};
export function receiveSocialChange(detail){if(detail?.source===source)return false;if(detail?.invalidated===true)invalidate();return true;}
export function receiveSocialStorage(event){if(event.key!==null&&event.key!==SOCIAL_KEY)return false;if(event.key===null||event.newValue===null)invalidate();return true;}
export function notifySocialChanged(invalidated=false){
    if(invalidated)invalidate();const detail={source,invalidated};
    try{globalThis.dispatchEvent(new CustomEvent(SOCIAL_EVENT,{detail}));}catch{/* no browser */}
    try{if(typeof BroadcastChannel==='function'){const channel=new BroadcastChannel(SOCIAL_CHANNEL);channel.postMessage(detail);channel.close();}}catch{/* native storage/focus */}
}
export function readSocialSnapshot(){
    let raw;
    try{raw=localStorage.getItem(SOCIAL_KEY);}catch{return {raw:undefined,record:null,epoch};}
    try{
        const record=raw===null?structuredClone(DEFAULT_SOCIAL_DATA):JSON.parse(raw);
        return {raw,record:plain(record)?record:null,epoch};
    }catch{return {raw,record:null,epoch};}
}
export const sameSocialSnapshot=(a,b)=>a?.raw===b?.raw&&a?.epoch===b?.epoch;
function failure(reason){return {ok:false,reason};}
function currentFor(opened){const state=readSocialSnapshot();return opened?.epoch===epoch&&opened.raw!==undefined&&state.raw===opened.raw&&state.record;}
function withSocialLock(work,signal){
    const locks=globalThis.navigator?.locks;
    if(typeof locks?.request==='function')return signal?locks.request(SOCIAL_LOCK,{signal},work):locks.request(SOCIAL_LOCK,work);
    const pending=queue.catch(()=>{}).then(work);queue=pending.catch(()=>{});return pending;
}
function admitted(opened,current){
    // A changed pre-admission record without a known same-document receipt
    // could be a restore or an uncoordinated writer. Don't rebase over it.
    return opened.epoch===epoch&&current.record&&
        (current.raw===opened.raw||(lastCommitted?.epoch===epoch&&lastCommitted.raw===current.raw));
}
export async function transactSocial(opened,action,now,signal){
    if(signal?.aborted)return failure('social_cancelled');
    if(!currentFor(opened))return failure('snapshot_unavailable');
    try{
        return await withLocalDataMutation(()=>{
            if(signal?.aborted)return failure('social_cancelled');
            if(!admitted(opened,readSocialSnapshot()))return failure('snapshot_unavailable');
            // Once a shared maintenance permit is admitted, cooperating
            // backups/clear cannot interleave even while we queue at the
            // dedicated social lock. Re-read the latest routine writer here.
            return withSocialLock(()=>{
                if(signal?.aborted)return failure('social_cancelled');
                const current=readSocialSnapshot();
                if(opened.epoch!==epoch||!current.record||(opened.raw!==null&&current.raw===null))return failure('snapshot_unavailable');
                if(action.kind==='chatIntimacy'){
                    const last=cooldowns.get(action.personaId);
                    if(last!==undefined&&now.getTime()-last<5*60*1000)return {ok:true,result:{success:true,changed:false}};
                }
                const change=applySocialAction(current.record,action.kind==='chatIntimacy'?{kind:'intimacy',personaId:action.personaId,amount:1}:action,now);
                if(change.data===current.record)return {ok:true,result:change.result};
                if(!sameSocialSnapshot(current,readSocialSnapshot()))return failure('snapshot_unavailable');
                const raw=JSON.stringify(change.data);
                localStorage.setItem(SOCIAL_KEY,raw);
                lastCommitted={raw,epoch};
                if(action.kind==='chatIntimacy')cooldowns.set(action.personaId,now.getTime());
                notifySocialChanged();
                const result=change.result;
                if(action.kind==='gift')return {ok:true,result:{success:true,gift:result.gift,newIntimacy:result.newIntimacy,receipt:{epoch,index:result.giftIndex,row:result.row}}};
                return {ok:true,result};
            },signal);
        });
    }catch(error){return failure(signal?.aborted||error?.name==='AbortError'?'social_cancelled':error?.message==='local_data_busy'?'local_data_busy':'save_failed');}
}

/** A delayed optional chat notice is not another gift or retry. Invoke its
 * existing local callback once only while the admitted receipt still exists.
 * Do not hold a lock across any model generation or external request. */
export async function deliverGiftNotice(receipt,callback,signal){
    if(!receipt||signal?.aborted||receipt.epoch!==epoch)return false;
    try{return await withLocalDataMutation(()=>withSocialLock(()=>{
        if(signal?.aborted||receipt.epoch!==epoch||consumedReceipts.has(receipt))return false;
        const gifts=readSocialSnapshot().record?.gifts,row=Array.isArray(gifts)?gifts[receipt.index]:null;
        if(!row||row.id!==receipt.row.id||row.recipientId!==receipt.row.recipientId||row.sentAt!==receipt.row.sentAt)return false;
        consumedReceipts.add(receipt);
        try{callback();}catch{/* a callback failure is not a retry instruction */}
        return true;
    },signal));}catch{return false;}
}
