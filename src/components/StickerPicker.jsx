import React, { useLayoutEffect, useRef, useState } from 'react';
import { X, Star, Clock, Heart } from 'lucide-react';
import { useSticker } from '../context/StickerContext';
import { useLanguage } from '../context/LanguageContext';
import { stickerKey } from '../data/stickers';
import { cn } from '../utils/cn';

export default function StickerPicker({ aiId, onSelect, onClose, onNotice, sendDisabled = false }) {
    const { stickerPacks, getAIStickers, getPackStickers, getFavorites, getRecentlyUsed, addRecentlyUsed, setFavorite,
        isFavorite, stickerSnapshot, stickerReadFailed, hasRetainedIssues, retryStickerRead } = useSticker();
    const { language, t } = useLanguage();
    const [activeTab, setActiveTab] = useState('recent');
    const [favoriteMenu, setFavoriteMenu] = useState(null);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState(null);
    const [uncertainSend, setUncertainSend] = useState(false);
    const action = useRef(null);
    useLayoutEffect(() => () => { action.current?.controller.abort(); action.current = null; }, []);

    const aiStickers = getAIStickers(aiId);
    const tabs = [
        { id:'recent', icon:Clock, name:'最近', name_en:'Recent' },
        { id:'favorites', icon:Star, name:'收藏', name_en:'Favorites' },
        ...(aiStickers.length ? [{ id:'ai',icon:Heart,name:'AI专属',name_en:'AI Special' }] : []),
        ...stickerPacks.map(pack=>({id:pack.id,emoji:pack.stickers[0]?.emoji,name:pack.name,name_en:pack.name_en})),
    ];
    const tab = tabs.some(item=>item.id===activeTab) ? activeTab : 'recent';
    const currentStickers = tab==='recent' ? getRecentlyUsed() : tab==='favorites' ? getFavorites() :
        tab==='ai' ? aiStickers : getPackStickers(tab);
    const sourceName = sticker => language==='zh' ? sticker.sourceName : sticker.sourceNameEn;
    const label = (prefix,sticker) => `${t(prefix)} ${sticker.emoji} · ${sourceName(sticker)}`;
    const close = () => {
        const owner=action.current;
        owner?.controller.abort();action.current=null;setPending(false);
        if(owner?.accepted)onNotice?.(t('sticker_recent_cancelled'));
        onClose?.();
    };

    const run = async work => {
        if (action.current) return;
        const controller = new AbortController();
        const owner={controller,accepted:false};
        action.current=owner;
        setPending(true);setError(null);
        const current=()=>action.current===owner&&!controller.signal.aborted;
        try { await work(controller.signal,current,owner); }
        catch { if(current())setError('sticker_storage_failed'); }
        finally { if(current()){action.current=null;setPending(false);} }
    };
    const favorite = (sticker,opened=stickerSnapshot,desired=!isFavorite(sticker.packId,sticker.stickerId)) =>
        run(async(signal,current)=>{
            const receipt=await setFavorite(sticker.packId,sticker.stickerId,desired,opened,signal);
            if(!current())return;
            if(receipt.ok)setFavoriteMenu(null);
            else setError(receipt.error);
        });
    const select = sticker => {
        if(sendDisabled||uncertainSend)return;
        // Capture the preference authority before the send. Recording recents
        // is optional and must never pretend a refused/unknown send succeeded.
        const opened=stickerSnapshot;
        return run(async(signal,current,owner)=>{
            let receipt;
            try { receipt=await onSelect?.(sticker.emoji); }
            catch { /* unknown: don't retry or record a possibly sent sticker */ }
            if(!current())return;
            if(receipt?.success!==true){
                if(receipt?.error==='ai_busy')setError('wait_for_ai_reply');
                else {setError('sticker_send_unconfirmed');setUncertainSend(true);}
                return;
            }
            owner.accepted=true;
            // The chat accepted the local append. A failed history write is
            // not a failed message: never send twice to repair recents.
            let recent;
            try {recent=await addRecentlyUsed(sticker.packId,sticker.stickerId,sticker.emoji,opened,signal);}
            catch { /* still accepted */ }
            if(!current())return;
            if(!recent?.ok){
                if(onNotice){onNotice(t('sticker_recent_failed'));onClose?.();}
                else {setError('sticker_recent_failed');setUncertainSend(true);}
            } else onClose?.();
        });
    };
    const reload = ()=>{
        retryStickerRead();setFavoriteMenu(null);setError(null);
    };

    return (
        <div role="dialog" aria-label={t('sticker')} className="relative bg-[var(--color-bg-white)] rounded-xl shadow-xl border border-[var(--color-border)] overflow-hidden w-80 max-w-[calc(100vw-2rem)]"
            onClick={event=>event.stopPropagation()} onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}}}>
            <div className="flex items-center justify-between px-3 py-2 border-b border-[var(--color-border)]">
                <span className="text-sm font-medium">{t('sticker')}</span>
                <button type="button" aria-label={t('close')} onClick={close} className="p-1 rounded hover:bg-[var(--color-bg-app)]"><X size={18}/></button>
            </div>
            <div className="flex overflow-x-auto border-b border-[var(--color-border)] px-2 py-1 hide-scrollbar">
                {tabs.map(item=>{
                    const Icon=item.icon;
                    const name=language==='zh'?item.name:item.name_en;
                    return <button key={item.id} type="button" aria-label={name} title={name} aria-pressed={tab===item.id}
                        disabled={pending} onClick={()=>{setActiveTab(item.id);setFavoriteMenu(null);}}
                        className={cn("flex-shrink-0 px-3 py-2 text-lg rounded-lg mx-0.5",tab===item.id?"bg-[var(--color-primary)]/10 text-[var(--color-primary)]":"text-[var(--color-text-muted)] hover:bg-[var(--color-bg-app)]")}>
                        {Icon?<Icon size={20}/>:item.emoji}
                    </button>;
                })}
            </div>
            {(stickerReadFailed||hasRetainedIssues) && <p role="status" className="px-3 pt-2 text-xs text-[var(--color-text-muted)]">
                {t(stickerReadFailed?'sticker_read_failed':'sticker_retained_notice')}
                {stickerReadFailed&&<button type="button" className="ml-2 text-[var(--color-primary)]" onClick={reload} disabled={pending}>{t('sticker_reload')}</button>}
            </p>}
            {error&&<div role="alert" className="px-3 pt-2 text-xs text-[var(--color-text-main)]">
                {t(error)}
                {error==='sticker_conflict'&&<button type="button" className="ml-2 text-[var(--color-primary)]" onClick={reload} disabled={pending}>{t('sticker_reload')}</button>}
            </div>}
            {sendDisabled&&!error&&<p role="status" className="px-3 pt-2 text-xs text-[var(--color-text-muted)]">{t('wait_for_ai_reply')}</p>}
            <div className="h-48 overflow-y-auto p-2" aria-busy={pending}>
                {!currentStickers.length ? <div className="h-full flex items-center justify-center text-[var(--color-text-muted)] text-sm">{t('sticker_empty')}</div> :
                    <div className="grid grid-cols-5 gap-1">
                        {currentStickers.map(sticker=>{
                            const saved=isFavorite(sticker.packId,sticker.stickerId);
                            const favoriteLabel=label(saved?'sticker_remove_favorite':'sticker_add_favorite',sticker);
                            return <div key={stickerKey(sticker.packId,sticker.stickerId)} className="flex flex-col items-center min-w-0">
                                <button type="button" aria-label={label('sticker_send',sticker)} title={sourceName(sticker)}
                                    onClick={()=>select(sticker)} disabled={pending||sendDisabled||uncertainSend}
                                    onContextMenu={event=>{event.preventDefault();if(!pending&&!stickerReadFailed)setFavoriteMenu({sticker,opened:stickerSnapshot,desired:!saved});}}
                                    className="min-h-11 w-full flex items-center justify-center text-2xl rounded-lg hover:bg-[var(--color-bg-app)] disabled:opacity-50">{sticker.emoji}</button>
                                <button type="button" aria-label={favoriteLabel} title={favoriteLabel} aria-pressed={saved}
                                    disabled={pending||stickerReadFailed} onClick={()=>favorite(sticker)}
                                    className="min-h-8 w-full flex items-center justify-center rounded-lg hover:bg-[var(--color-bg-app)] disabled:opacity-50">
                                    <Star size={15} className={saved?"text-yellow-500 fill-yellow-500":"text-[var(--color-text-muted)]"}/>
                                </button>
                            </div>;
                        })}
                    </div>}
            </div>
            {/* Keep the historical right-click shortcut, but also expose a
                real favorite button for touch/keyboard use without sending. */}
            {favoriteMenu&&<div role="group" aria-label={t('sticker_favorite_action')} className="flex items-center gap-2 border-t border-[var(--color-border)] px-3 py-2">
                <span className="text-2xl">{favoriteMenu.sticker.emoji}</span>
                <button type="button" disabled={pending||stickerReadFailed} onClick={()=>favorite(favoriteMenu.sticker,favoriteMenu.opened,favoriteMenu.desired)}
                    className="flex-1 text-sm text-[var(--color-primary)]">{t(favoriteMenu.desired?'sticker_add_favorite':'sticker_remove_favorite')}</button>
                <button type="button" onClick={()=>setFavoriteMenu(null)} disabled={pending}>{t('cancel')}</button>
            </div>}
        </div>
    );
}
