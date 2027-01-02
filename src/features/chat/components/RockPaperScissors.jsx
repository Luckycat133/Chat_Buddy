import React, { useState, useEffect, useRef } from 'react';
import { X, RotateCcw } from 'lucide-react';
import { useLanguage } from '../../../context/LanguageContext';
import { useLocalGameReward } from '../../../hooks/useLocalGameReward';
import { useFocusTrap } from '../../../hooks/useFocusTrap';
import { cn } from '../../../utils/cn';

const WIN_POINTS_PER_ROUND = 10;

// Game choices
const CHOICES = [
    { id: 'rock', emoji: '✊', name: '石头', name_en: 'Rock' },
    { id: 'paper', emoji: '✋', name: '布', name_en: 'Paper' },
    { id: 'scissors', emoji: '✌️', name: '剪刀', name_en: 'Scissors' }
];

const OUTCOMES = {
    rock: { rock: 'draw', paper: 'lose', scissors: 'win' },
    paper: { rock: 'win', paper: 'draw', scissors: 'lose' },
    scissors: { rock: 'lose', paper: 'win', scissors: 'draw' }
};

export default function RockPaperScissors({ aiName, onClose, onResult }) {
    const { t } = useLanguage();
    const reward=useLocalGameReward(),chosen=useRef(false),finished=useRef(false);
    const trapRef = useFocusTrap(true, onClose);
    const [playerChoice, setPlayerChoice] = useState(null);
    const [aiChoice, setAiChoice] = useState(null);
    const [result, setResult] = useState(null);
    const [countdown, setCountdown] = useState(null);
    const [score, setScore] = useState({ player: 0, ai: 0 });
    const [round, setRound] = useState(1);

    // Countdown and game resolution effect - only runs the timer
    // Initial countdown is set by handleChoice (event handler)
    useEffect(() => {
        if (countdown === null || countdown <= 0) return;

        const timer = setTimeout(() => {
            const nextCount = countdown - 1;
            if (nextCount > 0) {
                setCountdown(nextCount);
            } else {
                setCountdown(0);

                // AI picks randomly
                const randomChoice = CHOICES[Math.floor(Math.random() * CHOICES.length)];
                setAiChoice(randomChoice);

                // Determine result
                const outcome = OUTCOMES[playerChoice.id][randomChoice.id];
                setResult(outcome);

                // Update score and award points for wins
                if (outcome === 'win') {
                    setScore(prev => ({ ...prev, player: prev.player + 1 }));
                } else if (outcome === 'lose') {
                    setScore(prev => ({ ...prev, ai: prev.ai + 1 }));
                }

                // Points and the first daily game task share one receipt.
                void reward.claim(outcome==='win'?WIN_POINTS_PER_ROUND:0,true);
            }
        }, 500);

        return () => clearTimeout(timer);
    }, [countdown, playerChoice]); // eslint-disable-line react-hooks/exhaustive-deps

    const handleChoice = (choice) => {
        if(chosen.current||playerChoice)return;chosen.current=true; // Same-event reentry cannot start another round
        setPlayerChoice(choice);
        setCountdown(3); // Start countdown from event handler (pure)
    };

    const handlePlayAgain = () => {
        if(reward.pending)return;chosen.current=false;reward.reset();
        setPlayerChoice(null);
        setAiChoice(null);
        setResult(null);
        setCountdown(null);
        setRound(prev => prev + 1);
    };

    const handleFinish = () => {
        if(reward.pending||finished.current)return;finished.current=true;
        const finalResult = score.player > score.ai ? 'win' : score.player < score.ai ? 'lose' : 'draw';
        onResult?.({ result: finalResult, score, rounds: round,rewardSaved:!reward.failed });
        onClose?.();
    };

    const getResultMessage = () => {
        if (!result) return '';
        if (result === 'win') return t('you_win');
        if (result === 'lose') return t('ai_wins', { name: aiName });
        return t('game_draw');
    };

    const getResultColor = () => {
        if (!result) return '';
        if (result === 'win') return 'text-green-500';
        if (result === 'lose') return 'text-red-500';
        return 'text-yellow-500';
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" role="presentation" onClick={onClose}>
            <div
                ref={trapRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby="rps-game-title"
                className="bg-[var(--color-bg-white)] rounded-xl w-full max-w-sm overflow-hidden animate-scale-in"
                onClick={e => e.stopPropagation()}
            >
                {/* Header */}
                <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)] bg-gradient-to-r from-[var(--color-primary)] to-[var(--color-primary-hover)]">
                    <h3 id="rps-game-title" className="font-bold text-white text-lg">
                        ✊ {t('rock_paper_scissors')} ✌️
                    </h3>
                    <button onClick={onClose} className="text-white/80 hover:text-white" aria-label="Close">
                        <X size={24} />
                    </button>
                </div>

                {/* Score */}
                <div className="flex justify-between items-center px-6 py-3 bg-[var(--color-bg-app)]">
                    <div className="text-center">
                        <p className="text-sm text-[var(--color-text-muted)]">{t('you') || 'You'}</p>
                        <p className="text-2xl font-bold text-[var(--color-primary)]">{score.player}</p>
                    </div>
                    <div className="text-center">
                        <p className="text-sm text-[var(--color-text-muted)]">{t('round_label', { round })}</p>
                        <p className="text-lg font-medium">VS</p>
                    </div>
                    <div className="text-center">
                        <p className="text-sm text-[var(--color-text-muted)]">{aiName}</p>
                        <p className="text-2xl font-bold text-red-500">{score.ai}</p>
                    </div>
                </div>

                {/* Game Area */}
                <div className="p-6">
                    {/* Choices Display */}
                    <div className="flex justify-center items-center gap-8 mb-6">
                        <div className="text-center">
                            <div className={cn(
                                "w-20 h-20 rounded-full bg-blue-100 flex items-center justify-center text-4xl transition-all",
                                playerChoice && "animate-bounce-once"
                            )}>
                                {playerChoice ? playerChoice.emoji : '❓'}
                            </div>
                            <p className="mt-2 text-sm font-medium">{t('you') || 'You'}</p>
                        </div>

                        <div className="text-2xl font-bold text-[var(--color-text-muted)]">
                            {countdown !== null && countdown > 0 ? countdown : 'VS'}
                        </div>

                        <div className="text-center">
                            <div className={cn(
                                "w-20 h-20 rounded-full bg-red-100 flex items-center justify-center text-4xl transition-all",
                                aiChoice && "animate-bounce-once"
                            )}>
                                {aiChoice ? aiChoice.emoji : (countdown !== null ? '🤔' : '❓')}
                            </div>
                            <p className="mt-2 text-sm font-medium">{aiName}</p>
                        </div>
                    </div>

                    {/* Result */}
                    {result && (
                        <div className="text-center mb-4">
                            <div className={cn("text-xl font-bold", getResultColor())}>
                                {getResultMessage()}
                            </div>
                            {reward.credited>0 && (
                                <div className="text-sm text-green-500 font-medium mt-1 animate-fade-slide-up">
                                    {t('rps_win_points',{pts:reward.credited})}
                                </div>
                            )}
                        </div>
                    )}

                    {/* Choice Buttons */}
                    {!playerChoice && (
                        <div>
                            <p className="text-center text-sm text-[var(--color-text-muted)] mb-4">
                                {t('make_your_choice')}
                            </p>
                            <div className="flex justify-center gap-4">
                                {CHOICES.map(choice => (
                                    <button
                                        key={choice.id}
                                        onClick={() => handleChoice(choice)}
                                        className="w-16 h-16 rounded-full bg-[var(--color-bg-app)] hover:bg-[var(--color-primary)] hover:text-[var(--color-on-primary)] text-3xl transition-all hover:scale-110 active:scale-95"
                                    >
                                        {choice.emoji}
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}

                    {reward.pending>0&&<p role="status">{t('loading')}</p>}
                    {reward.failed&&<p role="alert" className="text-sm">{t('social_reward_failed')}</p>}
                    {/* Play Again / Finish */}
                    {result && (
                        <div className="flex gap-3">
                            <button
                                onClick={handlePlayAgain} disabled={!!reward.pending}
                                className="flex-1 py-3 bg-[var(--color-primary)] text-[var(--color-on-primary)] rounded-lg font-medium flex items-center justify-center gap-2 hover:bg-[var(--color-primary-hover)] transition-colors"
                            >
                                <RotateCcw size={18} />
                                {t('play_again')}
                            </button>
                            <button
                                onClick={handleFinish} disabled={!!reward.pending}
                                className="flex-1 py-3 bg-[var(--color-bg-app)] text-[var(--color-text-main)] rounded-lg font-medium hover:bg-[var(--color-bg-active)] transition-colors"
                            >
                                {t('finish')}
                            </button>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
