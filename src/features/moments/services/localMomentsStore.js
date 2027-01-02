// Original browser-local archive is the authority. Never project hosted
// compatibility rows or repair retained malformed data by writing defaults.
import {withLocalDataMutation} from '../../../config/localBackupStore';
import {isRenderableMomentImage} from './momentsMediaService';

export const MOMENTS_KEY='chat-buddy-moments';
export const MOMENTS_EVENT='chat-buddy:local-moments-changed';
export const MOMENTS_CHANNEL='chat-buddy-local-moments';
export const MOMENT_CREATED='chat-buddy:local-moment-committed';
export const COMMENT_CREATED='chat-buddy:local-comment-committed';
export const FEED_OPENED='chat-buddy:local-feed-opened';
export const MOMENTS_LOCK='chat-buddy:local-moments';
export const DEFAULT_MOMENTS_DATA={posts:[],lastAIPostTime:{},imageApiUrl:'',draft:null,lastStoryEventDate:null};
const source=globalThis.crypto?.randomUUID?.()??String(Math.random());
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const text=value=>typeof value==='string';
const id=value=>text(value)&&value.length>0;
const date=value=>text(value)&&Number.isFinite(Date.parse(value));
const list=value=>Array.isArray(value)?value:[];
const count=value=>Number.isSafeInteger(value)&&value>=0;
const optional=(value,valid)=>value===undefined||value===null||valid(value);
const stringList=value=>Array.isArray(value)&&value.every(id);
const validComment=c=>plain(c)&&id(c.id)&&id(c.authorId)&&text(c.content)&&date(c.createdAt)&&optional(c.replyTo,r=>plain(r)&&id(r.commentId)&&id(r.authorId)&&optional(r.authorName,text));
const validShare=s=>plain(s)&&id(s.id)&&id(s.sharerId)&&text(s.target)&&optional(s.targetId,id)&&date(s.createdAt);
const validBase=p=>plain(p)&&!p.cloud&&id(p.id)&&id(p.authorId)&&text(p.content)&&date(p.createdAt);
const compatible=p=>validBase(p)&&optional(p.images,rows=>Array.isArray(rows)&&rows.every(isRenderableMomentImage))&&optional(p.likes,stringList)&&optional(p.comments,rows=>Array.isArray(rows)&&rows.every(validComment)&&new Set(rows.map(c=>c.id)).size===rows.length)&&
    optional(p.reactions,r=>plain(r)&&Object.values(r).every(stringList))&&optional(p.shareCount,count)&&optional(p.shares,rows=>Array.isArray(rows)&&rows.every(validShare));
const validDraft=d=>d===null||d===undefined||plain(d)&&optional(d.content,text)&&optional(d.images,rows=>Array.isArray(rows)&&rows.every(isRenderableMomentImage))&&optional(d.location,text)&&optional(d.visibility,v=>['public','private','partial','hidden'].includes(v));
const draftToken=d=>JSON.stringify(d??null);
let epoch=0,queue=Promise.resolve(),lastCommitted=null;
function invalidate(){epoch++;lastCommitted=null;}
export function momentsEpoch(){return epoch;}
export function notifyMomentsChanged(invalidated=false){
    if(invalidated)invalidate();
    const detail={source,invalidated};
    try{globalThis.dispatchEvent(new CustomEvent(MOMENTS_EVENT,{detail}));}catch{/* no document */}
    try{if(typeof BroadcastChannel==='function'){const ch=new BroadcastChannel(MOMENTS_CHANNEL);ch.postMessage(detail);ch.close();}}catch{/* storage/focus still reconcile */}
}
export function receiveMomentsChange(detail){if(detail?.source===source)return false;if(detail?.invalidated===true)invalidate();return true;}
export function receiveMomentsStorage(event){if(event.key!==null&&event.key!==MOMENTS_KEY)return false;if(event.key===null||event.newValue===null)invalidate();return true;}
function projectRow(p){
    const validRepost=plain(p.repostOf)&&id(p.repostOf.id)&&id(p.repostOf.authorId)&&text(p.repostOf.content);
    return {...p,images:list(p.images).filter(isRenderableMomentImage),video:text(p.video)?p.video:null,location:text(p.location)?p.location:null,
        storyTitle:text(p.storyTitle)?p.storyTitle:null,hashtags:list(p.hashtags).filter(text),likes:list(p.likes).filter(id),comments:list(p.comments).filter(validComment),
        reactions:Object.fromEntries(Object.entries(plain(p.reactions)?p.reactions:{}).filter(([,v])=>stringList(v))),shareCount:count(p.shareCount)?p.shareCount:0,shares:list(p.shares).filter(validShare),
        repostOf:validRepost?{...p.repostOf,authorName:text(p.repostOf.authorName)?p.repostOf.authorName:'',images:list(p.repostOf.images).filter(isRenderableMomentImage),location:text(p.repostOf.location)?p.repostOf.location:null}:null};
}
export function readMomentsSnapshot(){
    let raw;
    try{
        raw=localStorage.getItem(MOMENTS_KEY);
        const record=raw===null?structuredClone(DEFAULT_MOMENTS_DATA):JSON.parse(raw);
        if(!plain(record)||!Array.isArray(record.posts))throw new Error('invalid_local_moments');
        const ids=new Map();for(const p of record.posts)if(id(p?.id))ids.set(p.id,(ids.get(p.id)??0)+1);
        const posts=record.posts.filter(p=>validBase(p)&&ids.get(p.id)===1).map(projectRow);
        const draft=validDraft(record.draft)?record.draft??null:null;
        return {raw,record,epoch,view:{...DEFAULT_MOMENTS_DATA,posts,draft,
            lastAIPostTime:plain(record.lastAIPostTime)?record.lastAIPostTime:{},imageApiUrl:text(record.imageApiUrl)?record.imageApiUrl:'',
            lastStoryEventDate:text(record.lastStoryEventDate)?record.lastStoryEventDate:null},
            retained:record.posts.some(p=>!p?.cloud&&(!compatible(p)||ids.get(p?.id)!==1))||!validDraft(record.draft)};
    }catch{return {raw,record:null,epoch,view:DEFAULT_MOMENTS_DATA,retained:true};}
}
export const success=(extra={})=>({success:true,...extra});
export const failure=(error='local_moments_changed',extra={})=>({success:false,error,...extra});
export const changed=(record,result=success())=>({record,result});
export const unchanged=(record,result=failure())=>({record,result});
export function publiclyVisible(post){
    return !!post&&(post.visibility===undefined||post.visibility===null||post.visibility==='public')&&
        (!post.visibleTo||Array.isArray(post.visibleTo)&&post.visibleTo.length===0)&&
        (!post.hiddenFrom||Array.isArray(post.hiddenFrom)&&post.hiddenFrom.length===0);
}
function identity(p){
    return JSON.stringify([p.id,p.authorId,p.createdAt,p.content,p.images,p.video,p.location,p.visibility,p.visibleTo,p.hiddenFrom,p.repostOf]);
}
function uniquePost(record,postId){
    const rows=record?.posts?.filter(p=>p?.id===postId);
    return rows?.length===1&&compatible(rows[0])?rows[0]:null;
}
export function targetGuard(snapshot,postId){const p=uniquePost(snapshot?.record,postId);return p?{epoch:snapshot.epoch,id:postId,identity:identity(p)}:null;}
export function currentTarget(snapshot,guard){
    if(!guard||snapshot?.epoch!==guard.epoch)return null;
    const p=uniquePost(snapshot.record,guard.id);return p&&identity(p)===guard.identity?p:null;
}
export function draftGuard(snapshot){return snapshot?.record&&validDraft(snapshot.record.draft)?{epoch:snapshot.epoch,token:draftToken(snapshot.record.draft)}:null;}
export function sameDraft(snapshot,guard){return !!guard&&!!snapshot?.record&&snapshot.epoch===guard.epoch&&validDraft(snapshot.record.draft)&&draftToken(snapshot.record.draft)===guard.token;}
export function replacePost(record,post,updated){return {...record,posts:record.posts.map(p=>p===post?updated:p)};}
function lock(work,signal){
    const locks=globalThis.navigator?.locks;
    if(typeof locks?.request==='function')return signal?locks.request(MOMENTS_LOCK,{signal},work):locks.request(MOMENTS_LOCK,work);
    const pending=queue.catch(()=>{}).then(work);queue=pending.catch(()=>{});return pending;
}
function eligible(opened,current){
    return opened?.record&&current.record&&opened.epoch===epoch&&
        (opened.raw===current.raw||(lastCommitted?.epoch===epoch&&lastCommitted.raw===current.raw));
}
/** Exact opened record before maintenance admission; then current routine
 * writes are re-read under the shared maintenance permit + feed lock. Narrow
 * post/draft guards decide which current records are still the intended ones. */
export async function mutateMoments(opened,command,signal){
    if(signal?.aborted)return failure('local_moments_cancelled');
    if(!opened?.record)return failure('local_moments_unavailable');
    if(!eligible(opened,readMomentsSnapshot()))return failure();
    try{return await withLocalDataMutation(()=>{
        if(signal?.aborted)return failure('local_moments_cancelled');
        if(!eligible(opened,readMomentsSnapshot()))return failure();
        return lock(()=>{
            if(signal?.aborted)return failure('local_moments_cancelled');
            const snapshot=readMomentsSnapshot();
            if(!snapshot.record||opened.epoch!==epoch||(opened.raw!==null&&snapshot.raw===null))return failure();
            const {record,result}=command(snapshot);
            if(record===snapshot.record)return result;
            // No async provider request under this lock. An already accepted
            // chat append can never be described as retryable merely because
            // the independent counter write was refused.
            if(snapshot.epoch!==epoch||snapshot.raw!==readMomentsSnapshot().raw)return failure('local_moments_changed',result.queued?{queued:true}:{});
            try{
                const raw=JSON.stringify(record);localStorage.setItem(MOMENTS_KEY,raw);lastCommitted={raw,epoch};
            }catch{return failure('local_moments_save_failed',result.queued?{queued:true}:{});}
            notifyMomentsChanged();
            return result;
        },signal);
    });}catch(error){return failure(signal?.aborted||error?.name==='AbortError'?'local_moments_cancelled':error?.message==='local_data_busy'?'local_data_busy':'local_moments_save_failed');}
}
export function announceMomentCreated(guard){
    // Same-document receipt only. Cross-document refresh is identifier-free;
    // another tab must not mistake a restored/imported row for a fresh post.
    try{globalThis.dispatchEvent(new CustomEvent(MOMENT_CREATED,{detail:guard}));}catch{/* no document */}
}

export function announceCommentCreated(receipt){
    try{globalThis.dispatchEvent(new CustomEvent(COMMENT_CREATED,{detail:receipt}));}catch{/* no document */}
}
export function announceFeedOpened(){
    try{globalThis.dispatchEvent(new CustomEvent(FEED_OPENED));}catch{/* no document */}
}

// The historical image API key is a session credential, not portable data.
export function withoutLegacyMomentCredential(record){
    if(!plain(record)||!Object.hasOwn(record,'imageApiKey'))return record;
    const {imageApiKey:_legacyKey,...retained}=record;return retained;
}
