import { withLocalDataMutation } from '../../config/localBackupStore.js';
import { findSticker, resolveStickerRecord, stickerKey } from '../../data/stickers.js';
import { STICKER_KEY, stickerEpoch, notifyStickerChanged } from './stickerAuthority.js';

const LOCK = 'chat-buddy:local-stickers';
const MAX_FAVORITES = 50, MAX_RECENTS = 20;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const failure = error => ({ ok:false,error });
let queue = Promise.resolve();
const empty = () => ({ favorites:[],recentlyUsed:[] });
function parse(raw) {
    if (raw===null) return null;
    const value=JSON.parse(raw);
    if (!object(value)) throw new Error('sticker_read_failed');
    return value;
}
function array(record,key) {
    if (!record || !Object.hasOwn(record,key)) return [];
    return Array.isArray(record[key]) ? record[key] : null;
}
const rowKey = row => {
    const sticker=resolveStickerRecord(row);
    return sticker ? stickerKey(sticker.packId,sticker.stickerId) : null;
};
function projectList(rows,limit,latest) {
    const seen=new Set(), items=[];
    let unavailable=!rows;
    for (const row of rows || []) {
        const sticker=resolveStickerRecord(row);
        if (!sticker) { unavailable=true;continue; }
        const key=stickerKey(sticker.packId,sticker.stickerId);
        if (seen.has(key)) { unavailable=true;continue; }
        seen.add(key); items.push(sticker);
    }
    return { items:latest ? items.slice(-limit) : items.slice(0,limit),unavailable:unavailable||items.length>limit };
}
export function projectStickers(record) {
    const favorites=projectList(array(record,'favorites'),MAX_FAVORITES,true);
    const recents=projectList(array(record,'recentlyUsed'),MAX_RECENTS,false);
    return { favorites:favorites.items,recentlyUsed:recents.items,hasRetainedIssues:favorites.unavailable||recents.unavailable };
}
export function readStickerSnapshot() {
    const raw=window.localStorage.getItem(STICKER_KEY);
    return { raw,view:projectStickers(parse(raw)),epoch:stickerEpoch() };
}
function mutateGuard(work,signal) {
    return withLocalDataMutation(()=>{
        if (signal?.aborted) throw new DOMException('Cancelled','AbortError');
        const locks=globalThis.navigator?.locks;
        if (typeof locks?.request==='function') return signal ? locks.request(LOCK,{signal},work) : locks.request(LOCK,work);
        const result=queue.catch(()=>{}).then(work);
        queue=result.catch(()=>{});
        return result;
    });
}
// Existing limits still apply to known selectable identities. Opaque legacy
// rows stay raw and exportable; unrelated writes never silently purge them.
function capKnown(rows,limit,latest) {
    const ids=[...new Set(rows.map(rowKey).filter(Boolean))];
    const keep=new Set(latest ? ids.slice(-limit) : ids.slice(0,limit));
    return rows.filter(row=>{const key=rowKey(row);return !key || keep.has(key);});
}
function apply(record,operation) {
    const sticker=findSticker(operation.packId,operation.stickerId);
    if (!sticker) return failure('sticker_invalid_identity');
    const key=stickerKey(sticker.packId,sticker.stickerId);
    const field=operation.kind==='recent'?'recentlyUsed':'favorites';
    const rows=array(record,field);
    if (!rows) return failure('sticker_invalid_record');
    const matching=rows.find(row=>rowKey(row)===key);
    if (operation.kind==='favorite') {
        if (operation.value===true) {
            const visible=projectList(rows,MAX_FAVORITES,true).items.some(item=>stickerKey(item.packId,item.stickerId)===key);
            if (visible) return {record};
            // A retained over-cap identity may be present in raw history but
            // absent from the selectable list. An explicit favorite promotes
            // it to the latest position instead of reporting a false success.
            const restored={...matching,packId:sticker.packId,stickerId:sticker.stickerId};
            return {record:{...record,favorites:capKnown([...rows.filter(row=>rowKey(row)!==key),restored],MAX_FAVORITES,true)}};
        }
        if (operation.value===false) {
            if (!matching) return {record};
            return {record:{...record,favorites:rows.filter(row=>rowKey(row)!==key)}};
        }
    }
    if (operation.kind==='recent') {
        const updated={...matching,packId:sticker.packId,stickerId:sticker.stickerId,emoji:sticker.emoji};
        const next=capKnown([updated,...rows.filter(row=>rowKey(row)!==key)],MAX_RECENTS,false);
        return JSON.stringify(rows)===JSON.stringify(next) ? {record} : {record:{...record,recentlyUsed:next}};
    }
    return failure('sticker_invalid_identity');
}

/** Read the actual latest record under both the common maintenance permit and
 * a sticker-specific lock. Explicit favorite commands are idempotent; accepted
 * sends update recent ordering without replaying the send. A stale form cannot
 * recreate the previously existing key after clear. */
export async function mutateStickers(opened,operation,signal) {
    try {
        return await mutateGuard(()=>{
            if (signal?.aborted) return failure('sticker_cancelled');
            if (!opened) return failure('sticker_read_failed');
            if (opened.epoch!==stickerEpoch()) return failure('sticker_conflict');
            let current,record;
            try { current=readStickerSnapshot();record=parse(current.raw); }
            catch { return failure('sticker_read_failed'); }
            if (opened.raw!==null && current.raw===null) return failure('sticker_conflict');
            const now=record||empty(),outcome=apply(now,operation);
            if (!outcome.record) return outcome;
            if (outcome.record===now) return {ok:true,snapshot:current};
            const raw=JSON.stringify(outcome.record);
            window.localStorage.setItem(STICKER_KEY,raw);
            const snapshot={raw,view:projectStickers(outcome.record),epoch:stickerEpoch()};
            notifyStickerChanged();
            return {ok:true,snapshot};
        },signal);
    } catch(error) {
        return failure(signal?.aborted || error?.name==='AbortError'?'sticker_cancelled':
            error?.message==='local_data_busy'?'local_data_busy':'sticker_storage_failed');
    }
}
