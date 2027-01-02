import React, { useEffect, useRef, useState } from 'react';
import { X, Plus, Check, BarChart3, Users, Clock } from 'lucide-react';
import { useFocusTrap } from '../../../hooks/useFocusTrap';
import { useLanguage } from '../../../context/LanguageContext';
import { cn } from '../../../utils/cn';
import {buildLocalPoll,validPollDraft} from '../../../core/chat/ChatPollManager';
import {localGroupError} from '../services/localGroupErrors';

export default function GroupPoll({ chatId, onClose, onCreatePoll }) {
    const {t,language}=useLanguage();
    const owner=useRef(false),pendingRef=useRef(false),uncertain=useRef(false);
    const [pending,setPending]=useState(false),[error,setError]=useState(null),[unconfirmed,setUnconfirmed]=useState(false);
    const [pollId]=useState(()=>`poll-${crypto.randomUUID()}`);
    useEffect(()=>{owner.current=true;return ()=>{owner.current=false;};},[]);
    const close=()=>{if(!pendingRef.current)onClose?.();};
    const trapRef=useFocusTrap(true,close);
    const [question, setQuestion] = useState('');
    const [options, setOptions] = useState(['', '']);
    const [isMultiChoice, setIsMultiChoice] = useState(false);
    const [isAnonymous, setIsAnonymous] = useState(false);
    const [expiresIn, setExpiresIn] = useState(''); // Hours

    const addOption = () => {
        if (options.length < 10) {
            setOptions([...options, '']);
        }
    };

    const removeOption = (index) => {
        if (options.length > 2) {
            setOptions(options.filter((_, i) => i !== index));
        }
    };

    const updateOption = (index, value) => {
        const newOptions = [...options];
        newOptions[index] = value;
        setOptions(newOptions);
    };

    const isValid=!!validPollDraft(question,options,expiresIn);
    const handleCreate=async()=>{
        if(!isValid||pendingRef.current||uncertain.current)return;
        const poll=buildLocalPoll({id:pollId,chatId,question,options,isMultiChoice,isAnonymous,expiresIn});
        if(!poll){setError(localGroupError('chat_details_invalid',language));return;}
        pendingRef.current=true;setPending(true);setError(null);
        try{
            const result=await onCreatePoll?.(poll);
            if(!owner.current)return;
            if(result?.success)onClose?.();
            else{uncertain.current=Boolean(result?.uncertain);setUnconfirmed(uncertain.current);setError(localGroupError(result?.error,language));}
        }catch{if(owner.current){uncertain.current=true;setUnconfirmed(true);setError(localGroupError('chat_details_unconfirmed',language));}}
        finally{pendingRef.current=false;if(owner.current)setPending(false);}
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={close}>
            <div
                ref={trapRef} role="dialog" aria-modal="true" aria-label={t('poll_create_title')}
                className="bg-[var(--color-bg-white)] rounded-xl w-full max-w-md max-h-[80vh] flex flex-col overflow-hidden animate-scale-in"
                onClick={e => e.stopPropagation()}
            >
                {/* Header */}
                <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                    <button type="button" aria-label={t('close')} onClick={close} className="text-[var(--color-text-muted)]">
                        <X size={24} />
                    </button>
                    <h3 className="font-medium text-[17px] flex items-center gap-2">
                        <BarChart3 size={20} />
                        {t('poll_create_title')}
                    </h3>
                    <button
                        onClick={handleCreate}
                        disabled={!isValid||pending||unconfirmed}
                        className={cn(
                            "px-4 py-1.5 rounded-full text-sm font-medium transition-all",
                            isValid
                                ? "bg-[var(--color-primary)] text-[var(--color-on-primary)]"
                                : "bg-gray-200 text-gray-400"
                        )}
                    >
                        {t('poll_create_btn')}
                    </button>
                </div>

                {/* Content */}
                <div className="flex-1 overflow-y-auto p-4">
                    {error&&<p role="alert" className="mb-3 text-sm text-red-500">{error}</p>}
                    {/* Question */}
                    <div className="mb-4">
                        <label className="text-sm font-medium text-[var(--color-text-muted)] mb-1 block">
                            {t('poll_question_label')}
                        </label>
                        <input
                            type="text"
                            disabled={pending}
                            value={question}
                            onChange={(e) => setQuestion(e.target.value)}
                            placeholder={t('poll_question_placeholder')}
                            maxLength={100}
                            className="w-full px-4 py-3 bg-[var(--color-bg-app)] rounded-lg text-[15px] outline-none focus:ring-2 ring-[var(--color-primary)]/30"
                        />
                    </div>

                    {/* Options */}
                    <div className="mb-4">
                        <label className="text-sm font-medium text-[var(--color-text-muted)] mb-1 block">
                            {t('poll_options_label')}
                        </label>
                        <div className="space-y-2">
                            {options.map((option, index) => (
                                <div key={index} className="flex items-center gap-2">
                                    <span className="w-6 h-6 rounded-full bg-[var(--color-primary)]/10 flex items-center justify-center text-xs font-medium text-[var(--color-primary)]">
                                        {index + 1}
                                    </span>
                                    <input
                                        type="text"
                                        disabled={pending}
                                        value={option}
                                        onChange={(e) => updateOption(index, e.target.value)}
                                        placeholder={t('poll_option_n_placeholder', { n: index + 1 })}
                                        maxLength={50}
                                        className="flex-1 px-3 py-2 bg-[var(--color-bg-app)] rounded-lg text-[14px] outline-none focus:ring-2 ring-[var(--color-primary)]/30"
                                    />
                                    {options.length > 2 && (
                                        <button
                                            disabled={pending}
                                            onClick={() => removeOption(index)}
                                            className="text-[var(--color-text-muted)] hover:text-red-500"
                                        >
                                            <X size={18} />
                                        </button>
                                    )}
                                </div>
                            ))}
                        </div>
                        {options.length < 10 && (
                            <button
                                disabled={pending}
                                onClick={addOption}
                                className="mt-2 flex items-center gap-2 text-[var(--color-primary)] text-sm hover:bg-[var(--color-primary)]/10 px-3 py-2 rounded-lg transition-colors"
                            >
                                <Plus size={18} />
                                {t('poll_add_option')}
                            </button>
                        )}
                    </div>

                    {/* Settings */}
                    <div className="space-y-3">
                        <label className="flex items-center justify-between p-3 bg-[var(--color-bg-app)] rounded-lg cursor-pointer">
                            <div className="flex items-center gap-3">
                                <Check size={20} className="text-[var(--color-text-muted)]" />
                                <span className="text-[14px]">
                                    {t('poll_allow_multi')}
                                </span>
                            </div>
                            <input
                                type="checkbox"
                                disabled={pending}
                                checked={isMultiChoice}
                                onChange={(e) => setIsMultiChoice(e.target.checked)}
                                className="w-5 h-5 rounded accent-[var(--color-primary)]"
                            />
                        </label>

                        <label className="flex items-center justify-between p-3 bg-[var(--color-bg-app)] rounded-lg cursor-pointer">
                            <div className="flex items-center gap-3">
                                <Users size={20} className="text-[var(--color-text-muted)]" />
                                <span className="text-[14px]">
                                    {t('poll_anon_voting')}
                                </span>
                            </div>
                            <input
                                type="checkbox"
                                disabled={pending}
                                checked={isAnonymous}
                                onChange={(e) => setIsAnonymous(e.target.checked)}
                                className="w-5 h-5 rounded accent-[var(--color-primary)]"
                            />
                        </label>

                        {/* T07: Timer/Expiration */}
                        <div className="p-3 bg-[var(--color-bg-app)] rounded-lg">
                            <div className="flex items-center gap-3 mb-2">
                                <Clock size={20} className="text-[var(--color-text-muted)]" />
                                <span className="text-[14px]">
                                    {t('poll_timer_label')}
                                </span>
                            </div>
                            <input
                                type="number"
                                min="0"
                                max="168"
                                step="1"
                                disabled={pending}
                                value={expiresIn}
                                onChange={(e) => setExpiresIn(e.target.value)}
                                placeholder={t('poll_no_expiration')}
                                className="w-full px-3 py-2 bg-[var(--color-bg-white)] rounded-lg text-[14px] outline-none focus:ring-2 ring-[var(--color-primary)]/30"
                            />
                            {expiresIn && (
                                <p className="text-xs text-[var(--color-text-muted)] mt-1">
                                    {t('poll_ends_in_hours', { hours: expiresIn })}
                                </p>
                            )}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
