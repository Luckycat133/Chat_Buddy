/**
 * CharacterMemoryPanel
 * T12: Memory Management UI
 *
 * Shows what a character remembers about the user.
 * Allows deleting individual memories or clearing all.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Brain, Trash2, X, RefreshCw } from 'lucide-react';
import { memoryStore } from '../core/memory/MemoryStore';
import { subscribeMemoryChanges } from '../core/memory/memoryAuthority';
import { getMemoryConsent, setMemoryConsent, setMemorySharingConsent, supportsLocalMemory } from '../core/memory/memoryConsent';
import { useLanguage } from '../context/LanguageContext';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { cn } from '../utils/cn';

const CATEGORY_COLORS = {
    preference: { bg: 'bg-[var(--color-accent-sky)]/20', text: 'text-[var(--color-accent-sky)]', border: 'border-[var(--color-accent-sky)]/30' },
    fact: { bg: 'bg-[var(--color-primary)]/10', text: 'text-[var(--color-primary)]', border: 'border-[var(--color-primary)]/20' },
    event: { bg: 'bg-[var(--color-accent-lavender)]/20', text: 'text-[var(--color-accent-lavender)]', border: 'border-[var(--color-accent-lavender)]/30' },
};

const IMPORTANCE_LABELS = {
    1: '⬜', 2: '⬜', 3: '🟨',
    4: '🟨', 5: '🟧', 6: '🟧',
    7: '🟥', 8: '🟥', 9: '⭐', 10: '⭐',
};

export default function CharacterMemoryPanel(props) {
    return <CharacterMemorySession key={props.character?.id || ''} {...props} />;
}

function CharacterMemorySession({ character, onClose }) {
    const { t } = useLanguage();
    const characterId = character?.id;
    const displayName = character?.name || characterId;
    const [view, setView] = useState({ status: 'loading', facts: [] });
    const [operation, setOperation] = useState(null);
    const [error, setError] = useState('');
    const [consent, setConsent] = useState(() => getMemoryConsent(characterId));
    const life = useRef({ active: false, generation: 0, ticket: 0, operation: null });
    const focusRef = useFocusTrap(true, onClose);
    const supported = supportsLocalMemory(character);
    const memories = view.facts;
    const loading = view.status === 'loading';
    const busy = loading || operation !== null;
    const canForget = !busy && view.status === 'ready';

    const refresh = useCallback(async ({ invalidate = false } = {}) => {
        const owner = life.current;
        const generation = owner.generation, ticket = ++owner.ticket;
        const current = () => owner.active && owner.generation === generation && owner.ticket === ticket;
        if (!current()) return;
        setView(previous => ({ status: 'loading', facts: invalidate ? [] : previous.facts }));
        try {
            const facts = await memoryStore.getAllFactsForUI(characterId);
            if (!Array.isArray(facts)) throw new Error('memory_storage_invalid');
            if (current()) setView({ status: 'ready', facts });
        } catch {
            if (current()) setView({ status: 'error', facts: [] });
        }
    }, [characterId]);

    useEffect(() => {
        const owner = life.current;
        owner.active = true;
        const generation = ++owner.generation;
        queueMicrotask(() => { if (owner.active && owner.generation === generation) void refresh(); });
        const update = detail => {
            if (detail?.characterId !== null && detail?.characterId !== characterId) return;
            if (!owner.active || owner.generation !== generation) return;
            setConsent(getMemoryConsent(characterId));
            void refresh({ invalidate: detail.invalidated === true });
        };
        const unsubscribe = subscribeMemoryChanges(update);
        const focus = () => { if (owner.active && owner.generation === generation) {
            setConsent(getMemoryConsent(characterId)); void refresh();
        } };
        globalThis.addEventListener('focus', focus);
        return () => {
            owner.active = false;
            owner.ticket++;
            owner.operation = null;
            unsubscribe();
            globalThis.removeEventListener('focus', focus);
        };
    }, [characterId, refresh]);

    const run = async (kind, work, update, errorKey) => {
        const owner = life.current;
        if (!characterId || !owner.active || owner.operation) return;
        const generation = owner.generation, readTicket = owner.ticket, receipt = {};
        owner.operation = receipt;
        const current = () => owner.active && owner.generation === generation && owner.operation === receipt;
        setOperation(kind);
        setError('');
        try {
            const result = await work();
            if (current()) update?.(result, owner.ticket === readTicket);
        } catch (failure) {
            if (current()) setError(t(failure?.message === 'memory_conflict' ? 'memory_conflict' :
                failure?.message === 'local_data_busy' ? 'local_data_busy' : errorKey));
        } finally {
            if (current()) { owner.operation = null; setOperation(null); }
        }
    };

    const handleRefresh = () => {
        if (busy) return;
        setError('');
        void refresh();
    };
    const handleForget = memory => {
        if (!canForget) return;
        return run('one', () => memoryStore.forgetFact(memory.id, { expectedRecord: memory }), (_result, sameRead) => {
            if (sameRead) setView(previous => ({ ...previous, facts: previous.facts.filter(row => row.id !== memory.id) }));
        }, 'memory_update_failed');
    };
    const handleForgetAll = () => {
        if (!canForget || life.current.operation || !window.confirm(t('memory_clear_confirm', { name: displayName }))) return;
        return run('all', () => memoryStore.forgetAllFacts(characterId), (_result, sameRead) => {
            if (sameRead) setView(previous => ({ ...previous, facts: [] }));
        }, 'memory_update_failed');
    };
    const toggleConsent = () => {
        if (operation || (!supported && !consent)) return;
        return run('consent', () => setMemoryConsent(characterId, !consent), result => setConsent(result), 'memory_consent_failed');
    };
    const toggleSharing = () => {
        if (operation || !supported || !consent) return;
        return run('share', () => setMemorySharingConsent(characterId, !consent.share), result => setConsent(result), 'memory_consent_failed');
    };

    const formatDate = ts => {
        const date = new Date(ts);
        if (!ts || !Number.isFinite(date.getTime())) return '';
        return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    };

    return (
        <div className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="character-memory-title">
            {/* Backdrop */}
            <div
                className="absolute inset-0 bg-black/60 backdrop-blur-sm"
                onClick={onClose}
            />

            {/* Panel */}
            <div ref={focusRef} tabIndex={-1} className="relative w-full max-w-lg glass-crystal rounded-[var(--radius-2xl)] shadow-floating overflow-hidden flex flex-col max-h-[80vh]">
                {/* Header */}
                <div className="flex items-center justify-between p-5 border-b border-white/10">
                    <div className="flex items-center gap-3">
                        {character?.avatar && (
                            <img
                                src={character.avatar}
                                alt={character.name}
                                className="w-10 h-10 rounded-full object-cover ring-2 ring-[var(--color-primary)]/30"
                            />
                        )}
                        <div>
                            <h3 id="character-memory-title" className="font-semibold text-[var(--color-text-main)]">
                                <Brain size={14} className="inline mr-1 text-[var(--color-primary)]" />
                                {t('memory_panel_title', { name: displayName })}
                            </h3>
                            <p className="text-xs text-[var(--color-text-secondary)]">
                                {view.status === 'ready' ? t(memories.length === 1 ? 'memory_count_one' : 'memory_count_many', { count: memories.length }) : t(loading ? 'memory_loading' : 'memory_count_unknown')}
                            </p>
                        </div>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            type="button" onClick={handleRefresh}
                            disabled={busy}
                            className="btn btn-ghost btn-icon disabled:opacity-60"
                            title={t('memory_refresh')} aria-label={t('memory_refresh')}
                        >
                            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                        </button>
                        <button type="button" onClick={onClose} aria-label={t('close')} className="btn btn-ghost btn-icon">
                            <X size={18} />
                        </button>
                    </div>
                </div>

                <section aria-label={t('memory_consent_heading')} className="px-5 py-3 border-b border-white/10 space-y-2 shrink-0">
                    <label className="flex items-center gap-2 text-sm font-medium">
                        <input type="checkbox" checked={Boolean(consent)} disabled={busy || (!supported && !consent)} onChange={toggleConsent} />
                        {t('memory_consent_enable')}
                    </label>
                    <p className="text-xs text-[var(--color-text-secondary)]">{t('memory_consent_desc')}</p>
                    {!supported && <p className="text-xs text-[var(--color-text-secondary)]">{t('memory_capability_unavailable')}</p>}
                    <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" checked={Boolean(consent?.share)} disabled={!consent || !supported || busy} onChange={toggleSharing} />
                        {t('memory_sharing_enable')}
                    </label>
                </section>
                {error && <p role="alert" className="px-5 pt-3 text-sm text-[var(--color-danger)]">{error}</p>}

                {/* Content */}
                <div className="flex-1 overflow-y-auto custom-scrollbar p-4 space-y-2">
                    {loading ? (
                        <div className="flex flex-col items-center justify-center py-12 text-[var(--color-text-secondary)]">
                            <div className="w-8 h-8 border-2 border-[var(--color-primary)] border-t-transparent rounded-full animate-spin mb-3" />
                            <p className="text-sm">{t('memory_loading')}</p>
                        </div>
                    ) : view.status === 'error' ? (
                        <p role="alert" className="text-sm text-[var(--color-danger)]">{t('memory_read_failed')}</p>
                    ) : memories.length === 0 ? (
                        <div className="flex flex-col items-center justify-center py-12 text-[var(--color-text-secondary)]">
                            <Brain size={40} className="mb-3 opacity-30" />
                            <p className="text-sm font-medium">{t('memory_no_memories')}</p>
                            <p className="text-xs mt-1 opacity-60">
                                {t(consent && supported ? 'memory_empty_enabled' : 'memory_empty_disabled', { name: displayName })}
                            </p>
                        </div>
                    ) : (
                        memories.map((memory) => {
                            const category = typeof memory.category === 'string' && Object.hasOwn(CATEGORY_COLORS, memory.category) ? memory.category : 'fact';
                            const cat = CATEGORY_COLORS[category];
                            return (
                                <div
                                    key={memory.id}
                                    className="group relative flex items-start gap-3 p-3 rounded-[var(--radius-lg)] bg-white/5 hover:bg-white/10 transition-colors border border-white/5"
                                >
                                    {/* Importance + Category */}
                                    <div className="flex flex-col items-center gap-1 pt-0.5 shrink-0">
                                        <span className="text-base leading-none" title={t('memory_importance', { count: Number.isFinite(memory.importance) ? memory.importance : '?' })}>
                                            {Number.isFinite(memory.importance) ? IMPORTANCE_LABELS[memory.importance] || '⬜' : '⬜'}
                                        </span>
                                        <span className={cn('text-[10px] px-1.5 py-0.5 rounded-full border font-medium', cat.bg, cat.text, cat.border)}>
                                            {t('memory_category_' + category)}
                                        </span>
                                    </div>

                                    {/* Fact text */}
                                    <div className="flex-1 min-w-0">
                                        <p className="text-sm text-[var(--color-text-main)] leading-relaxed">
                                            {memory.fact}
                                        </p>
                                        <p className="text-[11px] text-[var(--color-text-secondary)] mt-1">
                                            {t('memory_remembered', { date: formatDate(memory.timestamp) })}
                                            {memory.lastRecalledAt !== memory.timestamp && (
                                                <span className="ml-2 opacity-60">
                                                    · {t('memory_last_recalled', { date: formatDate(memory.lastRecalledAt) })}
                                                </span>
                                            )}
                                        </p>
                                    </div>

                                    {/* Forget button */}
                                    <button
                                        type="button" onClick={() => handleForget(memory)}
                                        disabled={!canForget}
                                        className="btn btn-ghost btn-icon opacity-0 group-hover:opacity-100 transition-opacity text-[var(--color-danger)] shrink-0"
                                        title={t('memory_forget_one')} aria-label={t('memory_forget_one')}
                                    >
                                        <Trash2 size={14} />
                                    </button>
                                </div>
                            );
                        })
                    )}
                </div>

                {/* Footer */}
                {view.status === 'ready' && (
                    <div className="p-4 border-t border-white/10">
                        <button
                            type="button" onClick={handleForgetAll}
                            disabled={!canForget}
                            className="btn btn-danger w-full flex items-center justify-center gap-2"
                        >
                            <Trash2 size={16} />
                            {operation === 'all' ? t('memory_clearing') : t('memory_clear_all')}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
