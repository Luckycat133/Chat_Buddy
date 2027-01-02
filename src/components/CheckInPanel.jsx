import React, { useState, useMemo, useRef, useLayoutEffect } from 'react';
import { X, Gift, Calendar, Flame, Trophy } from 'lucide-react';
import { useSocial } from '../context/SocialContext';
import { useLanguage } from '../context/LanguageContext';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { cn } from '../utils/cn';

export default function CheckInPanel({ onClose }) {
    const { checkIn, getCheckInStatus, streakDays, points, getAchievements, socialData, socialSnapshot, today, retrySocialDataRead } = useSocial();
    const { t, language } = useLanguage();
    const [checkInReceipt, setCheckInReceipt] = useState(null);
    const [pending,setPending] = useState(false);
    const currentReceipt=checkInReceipt?.epoch===socialSnapshot.epoch&&checkInReceipt?.day===today?checkInReceipt.result:null;
    const checkInResult=currentReceipt;
    const [showAnimation, setShowAnimation] = useState(false);

    const closeButton = useRef(null);
    const owner=useRef(null),animationTimer=useRef(null),active=useRef(false);
    useLayoutEffect(()=>{active.current=true;return()=>{active.current=false;owner.current?.abort();clearTimeout(animationTimer.current);};},[]);
    const close=()=>{owner.current?.abort();onClose();};
    const trapRef = useFocusTrap(true, close);
    const status = getCheckInStatus();
    const hasChecked = status === 'complete';
    const canCheckIn = status === 'pending' && !pending;
    const unavailable = status === 'unavailable';

    // Compute recently unlocked achievements directly (avoids setState in useEffect)
    const recentAchievements = useMemo(() => {
        if (unavailable) return [];
        const achievements = getAchievements().filter(a => a.unlocked);
        return achievements.filter(a =>
            a.unlockedAt && Number.isFinite(Date.parse(a.unlockedAt)) && a.unlockedAt.startsWith(today)
        );
    }, [getAchievements, unavailable, today]);

    const handleCheckIn = async () => {
        if(owner.current || !canCheckIn)return;
        const controller=new AbortController();owner.current=controller;setPending(true);
        const result=await checkIn({signal:controller.signal,opened:socialSnapshot});
        if(!active.current||owner.current!==controller||controller.signal.aborted)return;
        owner.current=null;setPending(false);setCheckInReceipt({result,epoch:socialSnapshot.epoch,day:today});
        if(result.success){
            // A completed submit becomes disabled; restore the focus inside.
            closeButton.current?.focus({preventScroll:true});setShowAnimation(true);
            clearTimeout(animationTimer.current);animationTimer.current=setTimeout(()=>setShowAnimation(false),2000);
        }
    };
    // The persisted day key is UTC, not the device's weekday. Show only
    // days present in the retained check-in history, not every past date.
    const getWeekDays=()=>{
        const current=new Date(today+'T00:00:00.000Z');const weekday=current.getUTCDay();
        const confirmed=new Set(Array.isArray(socialData.checkIns)?socialData.checkIns.map(row=>row?.date):[]);
        return Array.from({length:7},(_,i)=>{
            const day=new Date(current);day.setUTCDate(current.getUTCDate()-weekday+i);const key=day.toISOString().slice(0,10);
            return {key,day:['日','一','二','三','四','五','六'][i],day_en:['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][i],date:day.getUTCDate(),isToday:key===today,isPast:key<today,checked:confirmed.has(key)};
        });
    };

    const weekDays = unavailable ? [] : getWeekDays();

    return (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" role="presentation" onClick={close}>
            <div
                ref={trapRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby="checkin-panel-title"
                className="bg-[var(--color-bg-white)] rounded-xl w-full max-w-sm overflow-hidden animate-scale-in"
                onClick={e => e.stopPropagation()}
            >
                {/* Header */}
                <div className="relative overflow-hidden">
                    <div className="absolute inset-0 bg-gradient-to-r from-[var(--color-primary)] to-orange-400" />
                    {showAnimation && checkInResult?.success && (
                        <div className="absolute inset-0 flex items-center justify-center">
                            <div className="text-6xl animate-bounce">🎉</div>
                        </div>
                    )}
                    <div className="relative p-4 text-white">
                        <div className="flex items-center justify-between">
                            <h3 id="checkin-panel-title" className="font-bold text-lg">
                                {t('daily_checkin')}
                            </h3>
                            <button ref={closeButton} onClick={close} className="text-white/80 hover:text-white" aria-label="Close">
                                <X size={24} />
                            </button>
                        </div>

                        {/* Streak */}
                        <div className="flex items-center gap-2 mt-4">
                            <Flame className="text-yellow-300" size={24} />
                            <span className="text-xl font-bold">{unavailable ? '—' : streakDays}</span>
                            <span>{t('streak_checkin_label')}</span>
                        </div>

                        {/* Points */}
                        <div className="flex items-center gap-2 mt-2">
                            <Trophy className="text-yellow-300" size={20} />
                            <span>{t('total_points')}:</span>
                            <span className="font-bold">{Number.isFinite(points) ? points : '—'}</span>
                        </div>
                    </div>
                </div>

                {/* Week Calendar */}
                <div className="p-4 bg-[var(--color-bg-app)]">
                    <div className="grid grid-cols-7 gap-2">
                        {weekDays.map((day) => (
                            <div key={day.key} data-checkin-day={day.key} className="text-center">
                                <p className="text-xs text-[var(--color-text-muted)] mb-1">
                                    {language === 'zh' ? day.day : day.day_en}
                                </p>
                                <div className={cn(
                                    "w-10 h-10 mx-auto rounded-full flex items-center justify-center text-sm font-medium transition-all",
                                    day.isToday && !day.checked && "ring-2 ring-[var(--color-primary)] ring-offset-2",
                                    day.checked
                                        ? "bg-[var(--color-primary)] text-[var(--color-on-primary)]"
                                        : day.isPast
                                            ? "bg-[var(--color-bg-active)] text-[var(--color-text-light)]"
                                            : "bg-[var(--color-bg-white)] text-[var(--color-text-main)]"
                                )}>
                                    {day.checked ? '✓' : day.date}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>

                {/* Check In Result */}
                {checkInResult?.success && (
                    <div className="px-4 py-3 bg-[var(--color-primary-softer)] text-[var(--color-primary-active)] text-center">
                        <p className="font-medium">
                            🎉 {t('checkin_success')}
                        </p>
                        <p className="text-sm">
                            {t('plus_points', { points: checkInResult.points })}
                            {checkInResult.streak > 1 && (
                                <span className="ml-2">
                                    🔥 {checkInResult.streak} {t('streak_label')}
                                </span>
                            )}
                        </p>
                    </div>
                )}

                {checkInResult?.success===false && checkInResult.reason!=='already_checked_in' && (
                    <p role="alert" className="px-4 py-3 text-sm text-[var(--color-text-main)]">
                        {t(checkInResult.reason)}
                    </p>
                )}

                {/* Recent Achievements */}
                {recentAchievements.length > 0 && (
                    <div className="px-4 py-3 border-t border-[var(--color-border)]">
                        <p className="text-sm font-medium mb-2">
                            🏆 {t('today_achievements')}
                        </p>
                        {recentAchievements.map(a => (
                            <div key={a.id} className="text-sm text-[var(--color-primary)]">
                                ✨ {language === 'zh' ? a.name : a.name_en}
                            </div>
                        ))}
                    </div>
                )}

                {unavailable&&<button type="button" onClick={retrySocialDataRead} className="btn btn-ghost text-sm mx-4">{t('social_retry')}</button>}
                <p className="text-xs text-center text-[var(--color-text-muted)] px-4">{t('checkin_utc_reset')}</p>
                {/* Check In Button */}
                <div className="p-4">
                    <button
                        onClick={handleCheckIn}
                        disabled={!canCheckIn}
                        className={cn(
                            "w-full py-3 rounded-lg font-medium transition-all flex items-center justify-center gap-2",
                            !canCheckIn
                                ? "bg-[var(--color-bg-active)] text-[var(--color-text-light)] cursor-not-allowed"
                                : "bg-[var(--color-primary)] text-[var(--color-on-primary)] hover:bg-[var(--color-primary-hover)]"
                        )}
                    >
                        <Calendar size={20} />
                        {t(pending?'loading':unavailable?'checkin_unavailable':hasChecked?'already_checked_in':'check_in_now')}
                    </button>
                </div>
            </div>
        </div>
    );
}
