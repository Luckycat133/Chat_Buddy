export const CHAT_ARCHIVE_EVENT='chat-buddy:local-chat-archive-invalidated';
export const CHAT_ARCHIVE_CHANNEL='chat-buddy-local-chat-archive';
export const CHAT_MIGRATION_RECEIPT='__chat_buddy_chat_migration_v1';
export const CHAT_ARCHIVE_KEYS=['chat-buddy-chats','chat-buddy:chat-buddy-chats'];
const source=globalThis.crypto?.randomUUID?.()??String(Math.random());
let epoch=0;
export const localChatArchiveEpoch=()=>epoch;
export function broadcastLocalChatSnapshotChanged(){
    try{if(typeof BroadcastChannel==='function'){const c=new BroadcastChannel(CHAT_ARCHIVE_CHANNEL);c.postMessage({source});c.close();}}catch{/* native storage remains */}
}
export function notifyLocalChatArchiveChanged(){
    epoch++;
    try{globalThis.dispatchEvent(new CustomEvent(CHAT_ARCHIVE_EVENT));}catch{/* no document */}
    broadcastLocalChatSnapshotChanged();
}
export function receiveLocalChatArchiveChange(detail){if(detail?.source===source)return false;epoch++;return true;}
export function receiveLocalChatArchiveStorage(event){
    if(event.key!==null&&event.key!==CHAT_MIGRATION_RECEIPT&&!CHAT_ARCHIVE_KEYS.includes(event.key))return false;
    if(event.key!==null&&event.oldValue===event.newValue)return false;
    epoch++;return true;
}
