import React, { useState, useRef, useEffect } from 'react';
import { X, Megaphone, Pin } from 'lucide-react';
import { useFocusTrap } from '../../../hooks/useFocusTrap';
import { useLanguage } from '../../../context/LanguageContext';
import { cn } from '../../../utils/cn';
import {localGroupError} from '../services/localGroupErrors';

export default function GroupAnnouncement({ announcement, isAdmin, onClose, onSave, onDelete }) {
    const { t, language } = useLanguage();
    const pendingRef=useRef(false),owner=useRef(false);
    const [pending,setPending]=useState(false),[error,setError]=useState(null),[unconfirmed,setUnconfirmed]=useState(false);
    const [expected,setExpected]=useState(announcement??null);
    useEffect(()=>{owner.current=true;return ()=>{owner.current=false;};},[]);
    const close=()=>{if(!pendingRef.current)onClose?.();};
    const trapRef=useFocusTrap(true,close);
    const [isEditing,setIsEditing]=useState(isAdmin&&!announcement);
    const [content, setContent] = useState(typeof announcement?.content==='string'?announcement.content:'');
    const editorRef = useRef(null);
    useEffect(() => { if (isEditing) editorRef.current?.focus(); }, [isEditing]);

    const startEditing=()=>{setExpected(announcement??null);setContent(typeof announcement?.content==='string'?announcement.content:'');setIsEditing(true);setError(null);};
    const submit=async(remove=false)=>{
        if(!isAdmin||pendingRef.current||unconfirmed||(!remove&&!content.trim()))return;
        pendingRef.current=true;setPending(true);setError(null);
        try{
            const result=remove?await onDelete?.(announcement??null):await onSave?.({content:content.trim()},expected);
            if(!owner.current)return;
            if(result?.success){
                if(remove)onClose?.();
                else{setIsEditing(false);setExpected(result.announcement??null);}
            }else{setUnconfirmed(Boolean(result?.uncertain));setError(localGroupError(result?.error,language));}
        }catch{if(owner.current){setUnconfirmed(true);setError(localGroupError('chat_details_unconfirmed',language));}}
        finally{pendingRef.current=false;if(owner.current)setPending(false);}
    };
    const handleSave=()=>submit();
    const handleDelete=()=>{if(confirm(t('announcement_confirm_delete')))void submit(true);};

    const formatDate = (dateStr) => {
        const date = new Date(dateStr);
        return date.toLocaleDateString(language === 'zh' ? 'zh-CN' : 'en-US', {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={close}>
            <div
                ref={trapRef} role="dialog" aria-modal="true" aria-label={t('group_announcement')}
                className="bg-[var(--color-bg-white)] rounded-xl w-full max-w-md overflow-hidden animate-scale-in"
                onClick={e => e.stopPropagation()}
            >
                {/* Header */}
                <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)] bg-gradient-to-r from-[var(--color-primary)] to-[var(--color-primary-hover)]">
                    <div className="flex items-center gap-2 text-white">
                        <Megaphone size={20} />
                        <h3 className="font-medium text-[17px]">
                            {t('group_announcement')}
                        </h3>
                    </div>
                    <button type="button" aria-label={t('close')} onClick={close} className="text-white/80 hover:text-white">
                        <X size={24} />
                    </button>
                </div>

                {/* Content */}
                <div className="p-4">
                    {error&&<p role="alert" className="mb-3 text-sm text-red-500">{error}</p>}
                    {isEditing ? (
                        <>
                            <textarea
                                disabled={pending}
                                value={content}
                                onChange={(e) => setContent(e.target.value)}
                                placeholder={t('announcement_placeholder')}
                                maxLength={500}
                                rows={6}
                                className="w-full px-4 py-3 bg-[var(--color-bg-app)] rounded-lg text-[15px] outline-none focus:ring-2 ring-[var(--color-primary)]/30 resize-none"
                                ref={editorRef} data-autofocus="true"
                            />
                            <p className="text-xs text-[var(--color-text-muted)] text-right mt-1">
                                {content.length}/500
                            </p>

                            {/* Actions */}
                            <div className="flex gap-2 mt-4">
                                {announcement && (
                                    <button
                                        disabled={pending}
                                        onClick={() => {
                                            setExpected(announcement);setError(null);
                                            setContent(typeof announcement.content==='string'?announcement.content:'');
                                            setIsEditing(false);
                                        }}
                                        className="flex-1 py-2.5 border border-[var(--color-border)] rounded-lg font-medium text-[var(--color-text-main)]"
                                    >
                                        {t('cancel')}
                                    </button>
                                )}
                                <button
                                    onClick={handleSave}
                                    disabled={!content.trim()||pending||unconfirmed||!isAdmin}
                                    className={cn(
                                        "flex-1 py-2.5 rounded-lg font-medium transition-all",
                                        content.trim()
                                            ? "bg-[var(--color-primary)] text-[var(--color-on-primary)]"
                                            : "bg-gray-200 text-gray-400"
                                    )}
                                >
                                    {t('announcement_publish')}
                                </button>
                            </div>
                        </>
                    ) : announcement ? (
                        <>
                            {/* Display announcement */}
                            <div className="flex items-start gap-3 mb-4">
                                <Pin size={20} className="text-[var(--color-primary)] flex-shrink-0 mt-1" />
                                <div className="flex-1">
                                    <p className="text-[15px] text-[var(--color-text-main)] whitespace-pre-wrap">
                                        {typeof announcement.content==='string'?announcement.content:localGroupError('chat_details_unavailable',language)}
                                    </p>
                                    <p className="text-xs text-[var(--color-text-muted)] mt-2">
                                        {t('announcement_updated_at')} {formatDate(announcement.updatedAt)}
                                    </p>
                                </div>
                            </div>

                            {/* Admin actions */}
                            {isAdmin && (
                                <div className="flex gap-2 pt-4 border-t border-[var(--color-border)]">
                                    <button
                                        disabled={pending||unconfirmed}
                                        onClick={handleDelete}
                                        className="flex-1 py-2.5 border border-red-200 text-red-500 rounded-lg font-medium hover:bg-red-50 transition-colors"
                                    >
                                        {t('delete')}
                                    </button>
                                    <button
                                        disabled={pending||unconfirmed}
                                        onClick={startEditing}
                                        className="flex-1 py-2.5 bg-[var(--color-primary)] text-[var(--color-on-primary)] rounded-lg font-medium"
                                    >
                                        {t('btn_edit')}
                                    </button>
                                </div>
                            )}
                        </>
                    ) : (
                        <div className="text-center py-8 text-[var(--color-text-muted)]">
                            <Megaphone size={48} className="mx-auto mb-4 opacity-50" />
                            <p>{t('announcement_empty')}</p>
                            {isAdmin && (
                                <button
                                    disabled={pending||unconfirmed}
                                        onClick={startEditing}
                                    className="mt-4 px-6 py-2 bg-[var(--color-primary)] text-[var(--color-on-primary)] rounded-full font-medium"
                                >
                                    {t('announcement_create_btn')}
                                </button>
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
