import React from 'react';
import {useChat} from '../context/ChatContext';
import {useLanguage} from '../../../context/LanguageContext';
export default function LocalChatArchiveNotice({groupChatId=null}){
    const service=useChat(),{language}=useLanguage();
    const status=service?.localChatPersistenceStatus,zh=language==='zh';
    if(status==='stale'&&groupChatId&&service?.chatsHydrated&&service?.chats?.some(chat=>chat.id===groupChatId))return null;
    const warning=status==='mirror-warning';
    if(!warning&&!['unsaved','unavailable','stale'].includes(status))return null;
    const text=status==='unsaved'?(zh?'本地聊天更改尚未保存，请重试保存，不要重复发送。':'Local chat changes are not saved. Retry the local save, not the message.'):
        status==='stale'?(zh?'聊天归档已变化。刷新以查看当前归档；旧页面不会回写。':'The local chat archive changed. Reload to view it; this old page will not write it.'):
        status==='unavailable'?(zh?'本地聊天记录暂不可用。刷新以重试读取。':'Local chat history is unavailable. Reload to retry reading it.'):
        (zh?'主聊天存储已就绪；旧本地镜像或镜像写入未确认。原镜像仍可随备份保留。':'Primary chat history is available. The older local mirror was retained or could not be updated.');
    return <div role={warning?'status':'alert'} className="shrink-0 relative z-10 px-4 py-2 text-sm bg-[var(--color-bg-white)] border-b border-[var(--color-border)] text-[var(--color-text-main)]" data-local-chat-archive={status}>
        {text}
        {status==='unsaved'&&<button type="button" className="ml-2 underline text-[var(--color-primary)]" onClick={()=>service.retryLocalChatSave?.()}>{zh?'重试本地保存':'Retry local save'}</button>}
        {(status==='stale'||status==='unavailable')&&<button type="button" className="ml-2 underline text-[var(--color-primary)]" onClick={()=>window.location.reload()}>{zh?'刷新页面':'Reload this page'}</button>}
    </div>;
}
