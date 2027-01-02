import React, { useState, useEffect, useRef } from 'react';
import { useChat } from '../context/ChatContext';
import { useLanguage } from '../../../context/LanguageContext';
import { cn } from '../../../utils/cn';
import { CheckCircle2, Circle, Clock, Users } from 'lucide-react';
import {pollDeadline,pollDefinition,validLocalPoll} from '../../../core/chat/ChatPollManager';
import {localGroupError} from '../services/localGroupErrors';

function usePollClock(deadline){
    const [now,setNow]=useState(()=>Date.now());
    useEffect(()=>{
        if(deadline===null||!Number.isFinite(deadline))return undefined;
        let timer,cancelled=false;
        const tick=()=>{
            clearTimeout(timer);if(cancelled)return;
            const time=Date.now();setNow(time);
            if(deadline>time)timer=setTimeout(tick,Math.min(60000,deadline-time));
        };
        queueMicrotask(tick);
        window.addEventListener('focus',tick);document.addEventListener('visibilitychange',tick);
        return ()=>{cancelled=true;clearTimeout(timer);window.removeEventListener('focus',tick);document.removeEventListener('visibilitychange',tick);};
    },[deadline]);
    return now;
}
function formatRemainingTime(deadline,now,t){
    if(deadline===null||!Number.isFinite(deadline))return null;
    const diff=deadline-now;
    if(diff<=0)return t('poll_ended_label');
    const hours=Math.floor(diff/3600000),minutes=Math.floor(diff%3600000/60000);
    return hours?t('poll_time_left_hours',{hours,minutes}):t('poll_time_left_minutes',{minutes:Math.max(1,minutes)});
}
export default function PollMessage({poll,onVote}){
    const {currentUser}=useChat();
    const {t,language}=useLanguage();
    const deadline=pollDeadline(poll),now=usePollClock(deadline);
    const pendingRef=useRef(false),owner=useRef(false);
    const [pending,setPending]=useState(false),[error,setError]=useState(null),[unconfirmed,setUnconfirmed]=useState(false);
    useEffect(()=>{owner.current=true;return ()=>{owner.current=false;};},[]);
    if(!poll)return null;
    if(!validLocalPoll(poll))return <p role="status" className="text-sm text-[var(--color-text-muted)]">{localGroupError('Poll unavailable',language)}</p>;
    const expired=deadline!==null&&deadline<=now,timeLeft=formatRemainingTime(deadline,now,t);
    const totalVotes=poll.options.reduce((acc,opt)=>acc+(opt.votes?.length||0),0);
    const userVotedOptionIds=poll.options.filter(opt=>opt.votes?.includes(currentUser.id)).map(opt=>opt.id);
    const handleVote=async optionId=>{
        if(!onVote||pendingRef.current||unconfirmed||expired)return;
        const action=poll.isMultiChoice?(userVotedOptionIds.includes(optionId)?'remove':'add'):'switch';
        pendingRef.current=true;setPending(true);setError(null);
        try{
            const result=await onVote(poll.id,optionId,action,pollDefinition(poll));
            if(owner.current&&!result?.success){setUnconfirmed(Boolean(result?.uncertain)||!result||result.error==='chat_details_unconfirmed');setError(localGroupError(result?.error||'chat_details_unconfirmed',language));}
        }catch{if(owner.current){setUnconfirmed(true);setError(localGroupError('chat_details_unconfirmed',language));}}
        finally{pendingRef.current=false;if(owner.current)setPending(false);}
    };
    return (
        <div className={cn(
            "bg-[var(--color-bg-white)] rounded-lg p-4 shadow-sm border min-w-[280px] max-w-[320px]",
            expired ? "border-[var(--color-text-muted)]/30 opacity-75" : "border-[var(--color-border)]"
        )}>
            <div className="mb-3">
                <h3 className="font-medium text-[16px] text-[var(--color-text-main)] mb-1">{poll.question}</h3>
                <div className="flex items-center gap-3 text-xs text-[var(--color-text-muted)]">
                    <span className="flex items-center gap-1">
                        <Users size={12} />
                        {poll.isAnonymous ? t('poll_anonymous_short') : t('poll_public_short')}
                    </span>
                    <span>•</span>
                    <span>{poll.isMultiChoice ? t('multi_choice') : t('single_choice')}</span>
                    {timeLeft && (
                        <>
                            <span>•</span>
                            <span className={cn(
                                "flex items-center gap-1",
                                expired && "text-red-500 font-medium"
                            )}>
                                <Clock size={12} />
                                {expired ? t('poll_ended_label') : timeLeft}
                            </span>
                        </>
                    )}
                </div>
            </div>

            {error&&<p role="alert" className="mb-2 text-sm text-red-500">{error}</p>}
            <div className="space-y-2">
                {poll.options.map((option) => {
                    const votes = option.votes?.length || 0;
                    const percentage = totalVotes === 0 ? 0 : Math.round((votes / totalVotes) * 100);
                    const isSelected = userVotedOptionIds.includes(option.id);

                    return (
                        <button
                            key={option.id}
                            onClick={() => handleVote(option.id)}
                            aria-pressed={isSelected}
                            disabled={expired||pending||unconfirmed||!onVote}
                            className={cn(
                                "w-full relative overflow-hidden rounded-md border transition-all",
                                isSelected
                                    ? "border-[var(--color-primary)] bg-[var(--color-primary)]/5"
                                    : "border-[var(--color-border)] hover:bg-[var(--color-bg-hover)]",
                                expired && "cursor-not-allowed opacity-60"
                            )}
                        >
                            {/* Progress Bar Background */}
                            <div
                                className="absolute top-0 left-0 h-full bg-[var(--color-primary)]/10 transition-all duration-500"
                                style={{ width: `${percentage}%` }}
                            />

                            <div className="relative flex items-center justify-between px-3 py-2.5">
                                <div className="flex items-center gap-3">
                                    {isSelected ? (
                                        <CheckCircle2 size={18} className="text-[var(--color-primary)] flex-shrink-0" />
                                    ) : (
                                        <Circle size={18} className="text-[var(--color-text-light)] flex-shrink-0" />
                                    )}
                                    <span className={cn(
                                        "text-sm font-medium z-10",
                                        isSelected ? "text-[var(--color-primary)]" : "text-[var(--color-text-main)]"
                                    )}>
                                        {option.text}
                                    </span>
                                </div>
                                <span className="text-xs text-[var(--color-text-muted)] z-10">
                                    {votes}
                                </span>
                            </div>
                        </button>
                    );
                })}
            </div>

            <div className="mt-3 pt-3 border-t border-[var(--color-border-light)] flex justify-between items-center">
                <span className="text-xs text-[var(--color-text-muted)]">
                    {t('poll_votes_count', { n: totalVotes })}
                </span>
            </div>
        </div>
    );
}
