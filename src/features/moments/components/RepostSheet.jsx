import React, { useState, useRef, useEffect } from 'react';
import { Check, Repeat2, Send, X } from 'lucide-react';
import { useChat } from '../../chat/context/ChatContext';
import { useMoments } from '../context/MomentsContext';
import { useFocusTrap } from '../../../hooks/useFocusTrap';
import { useLanguage } from '../../../context/LanguageContext';
import {currentTarget,targetGuard} from '../services/localMomentsStore';
import {localMomentsError} from '../services/localMomentsErrors';

export default function RepostSheet({ post, authorName, onClose }) {
    const { chats, queueLocalMessage } = useChat();
    const {shareToChat,repostPost,localSnapshot,localGeneration}=useMoments();
    const { t, language } = useLanguage();
    const trapRef = useFocusTrap(true, onClose);
    const closeTimer=useRef(null),busy=useRef(false),owner=useRef(null),attempted=useRef(new Set());
    const [opened]=useState(()=>targetGuard(localSnapshot,post.id));
    useEffect(()=>{if(localSnapshot&&!currentTarget(localSnapshot,opened))onClose();},[localSnapshot,opened,onClose]);
    useEffect(()=>{
        const controller=new AbortController();owner.current=controller;
        return ()=>{controller.abort();clearTimeout(closeTimer.current);};
    },[localGeneration]);
    const closeAfter=delay=>{
        clearTimeout(closeTimer.current);
        if(!owner.current?.signal.aborted)closeTimer.current=setTimeout(onClose,delay);
    };
    const [sentTo,setSentTo]=useState(null),[note,setNote]=useState(''),[repostedToFeed,setRepostedToFeed]=useState(false);
    const [pending,setPending]=useState(false),[blockedTargets,setBlockedTargets]=useState([]),[error,setError]=useState(null);
    const handleShareToChat=async chat=>{
        if(busy.current||attempted.current.has(chat.id)||repostedToFeed)return;
        busy.current=true;setPending(true);setError(null);
        const signal=owner.current?.signal;
        try{
            const result=await shareToChat(post.id,chat.id,current=>{
                const body=`[${language==='zh'?'分享动态':'Shared Moment'} · ${authorName}]\n${current.content}`;
                return queueLocalMessage(chat.id,body);
            },opened,signal);
            if(signal?.aborted)return;
            if(result?.queued||result?.error==='local_moments_chat_unknown'){
                attempted.current.add(chat.id);setBlockedTargets([...attempted.current]);
            }
            if(result?.success){setSentTo(chat.id);closeAfter(1200);}
            else if(result?.queued){
                setSentTo(chat.id);setError(language==='zh'?'分享已加入会话，但未能记录分享次数。请勿重复发送。':'Share queued in the conversation, but its count could not be saved. Do not send again.');
            }else setError(localMomentsError(result?.error,language));
        }finally{busy.current=false;setPending(false);}
    };
    const handleRepostToMoments=async()=>{
        if(busy.current||repostedToFeed||sentTo)return;
        busy.current=true;setPending(true);setError(null);
        const signal=owner.current?.signal;
        try{
            const result=await repostPost(post.id,note.trim(),'user-me',opened,signal);
            if(signal?.aborted)return;
            if(result?.success){setRepostedToFeed(true);closeAfter(1000);}
            else setError(localMomentsError(result?.error,language));
        }finally{busy.current=false;setPending(false);}
    };

    return (
        <>
            <div className="fixed inset-0 z-40 bg-black/40" onClick={onClose} />

            <div ref={trapRef} role="dialog" aria-modal="true" aria-label={language === 'zh' ? '更多互动' : 'More ways to share'} className="fixed bottom-0 left-0 right-0 z-50 max-h-[78vh] rounded-t-[28px] bg-[var(--color-bg-white)] shadow-2xl">
                <div className="flex items-center justify-between border-b border-[var(--color-border)] px-4 py-4">
                    <h3 className="text-[16px] font-semibold text-[var(--color-text-main)]">
                        {language === 'zh' ? '更多互动' : 'More ways to share'}
                    </h3>
                    <button type="button" aria-label={t('close')} onClick={onClose} className="text-[var(--color-text-muted)]">
                        <X size={20} />
                    </button>
                </div>

                <div className="space-y-5 overflow-y-auto px-4 py-4">
                    {error&&<p role="alert" className="text-sm text-red-500">{error}</p>}
                    <section className="rounded-3xl border border-[var(--color-border)] bg-[var(--color-bg-app)] p-4">
                        <div className="flex items-center gap-2 text-[15px] font-semibold text-[var(--color-text-main)]">
                            <Repeat2 size={16} className="text-[var(--color-primary)]" />
                            {language === 'zh' ? '转发到我的朋友圈' : 'Repost to my feed'}
                        </div>
                        <p className="mt-2 text-[13px] leading-6 text-[var(--color-text-muted)]">
                            {language === 'zh'
                                ? '可以额外写一句自己的感受，再把这条动态带回你的动态流。'
                                : 'Add a short thought of your own, then repost this moment into your feed.'}
                        </p>

                        <textarea
                            value={note}
                            disabled={pending||repostedToFeed||!!sentTo}
                            onChange={(event) => setNote(event.target.value)}
                            placeholder={language === 'zh' ? '写一句你想补充的话（可选）...' : 'Add a line of your own (optional)...'}
                            className="mt-3 h-24 w-full resize-none rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg-white)] px-4 py-3 text-[14px] outline-none"
                        />

                        <button
                            type="button"
                            onClick={handleRepostToMoments}
                            disabled={pending||repostedToFeed||!!sentTo}
                            className="mt-3 inline-flex items-center gap-2 rounded-full bg-[var(--color-primary)] px-4 py-2 text-sm font-semibold text-[var(--color-on-primary)]"
                        >
                            {repostedToFeed ? <Check size={16} /> : <Repeat2 size={16} />}
                            {language === 'zh' ? '转发到朋友圈' : 'Repost to Moments'}
                        </button>
                    </section>

                    <section>
                        <div className="flex items-center gap-2 text-[15px] font-semibold text-[var(--color-text-main)]">
                            <Send size={16} className="text-[var(--color-primary)]" />
                            {t('select_chat_to_share') || 'Select a chat to share'}
                        </div>
                        <div className="mt-3 overflow-hidden rounded-3xl border border-[var(--color-border)]">
                            {chats.length === 0 ? (
                                <div className="p-8 text-center text-[14px] text-[var(--color-text-muted)]">
                                    {t('no_chats_available')}
                                </div>
                            ) : (
                                chats.map(chat => (
                                    <button
                                        key={chat.id}
                                        type="button"
                                        onClick={() => handleShareToChat(chat)}
                                        disabled={pending||repostedToFeed||!!sentTo||blockedTargets.includes(chat.id)}
                                        className="flex w-full items-center gap-3 border-b border-[var(--color-border-light)] px-4 py-3 text-left transition-colors last:border-b-0 hover:bg-[var(--color-bg-app)]"
                                    >
                                        <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--color-primary)]">
                                            {chat.avatar ? (
                                                <img src={chat.avatar} alt={chat.name} className="h-full w-full object-cover" />
                                            ) : (
                                                <span className="text-[16px] font-bold text-white">
                                                    {chat.name?.charAt(0)?.toUpperCase() || '?'}
                                                </span>
                                            )}
                                        </div>

                                        <span className="flex-1 truncate text-[15px] text-[var(--color-text-main)]">
                                            {chat.name}
                                        </span>

                                        {sentTo === chat.id && (
                                            <Check size={18} className="flex-shrink-0 text-[var(--color-primary)]" />
                                        )}
                                    </button>
                                ))
                            )}
                        </div>
                    </section>
                </div>
            </div>
        </>
    );
}
