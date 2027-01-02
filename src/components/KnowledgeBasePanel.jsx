/**
 * T14: Knowledge Base Management Panel
 * Allows users to view, delete, and manage uploaded documents for RAG.
 */
import React, { useEffect, useState, useRef } from 'react';
import { X, Database, Trash2, Upload, ToggleLeft, ToggleRight, FileText, FileCode, File, ChevronDown, ChevronUp } from 'lucide-react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useLanguage } from '../context/LanguageContext';
import { useDocuments } from '../context/DocumentContext';
import { cn } from '../utils/cn';
import { processFileForChat, TEXT_FILE_ACCEPT } from '../utils/fileUtils';

const FILE_ICONS = {
    'text': FileText,
    'code': FileCode,
};

function getFileIcon(type = '') {
    if (type.includes('text') || type.includes('txt') || type.includes('md')) return FileText;
    if (type.includes('code') || type.includes('js') || type.includes('py')) return FileCode;
    return File;
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso, language) {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '—';
    return language === 'zh'
        ? d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function DocumentCard({ doc, chunksForDoc, language, t, onDelete, busy }) {
    const [showPreview, setShowPreview] = useState(false);
    const chunkCount = chunksForDoc.length;

    return (
        <article aria-label={doc.name} className="rounded-[var(--radius-xl)] border border-[var(--color-border)] bg-[var(--color-bg-white)] overflow-hidden transition-all">
            <div className="flex items-start gap-3 p-3.5">
                <div className="w-9 h-9 rounded-[var(--radius-md)] bg-[var(--color-bg-hover)] flex items-center justify-center shrink-0 mt-0.5">
                    {React.createElement(getFileIcon(doc.type || ''), { size: 18, className: "text-[var(--color-primary)]" })}
                </div>
                <div className="flex-1 min-w-0">
                    <p className="font-semibold text-sm text-[var(--color-text-main)] truncate">{doc.name}</p>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                        {formatBytes(doc.size)} · {chunkCount} {t('kb_chunks')} · {formatDate(doc.addedAt, language)}
                    </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                    <button
                        onClick={() => setShowPreview(v => !v)}
                        className="p-1.5 rounded-[var(--radius-sm)] hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] transition-colors"
                        aria-label={t('preview')}
                    >
                        {showPreview ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    </button>
                    <button
                        onClick={() => onDelete(doc.id)}
                        disabled={busy}
                        className="p-1.5 rounded-[var(--radius-sm)] hover:bg-red-50 dark:hover:bg-red-900/20 text-[var(--color-text-muted)] hover:text-red-500 transition-colors"
                        aria-label={t('delete')}
                    >
                        <Trash2 size={14} />
                    </button>
                </div>
            </div>
            {showPreview && (
                <div className="px-3.5 pb-3 pt-0 border-t border-[var(--color-border-light)]">
                    <p className="text-[11px] text-[var(--color-text-muted)] font-mono whitespace-pre-wrap line-clamp-6 mt-2 leading-relaxed">
                        {doc.content?.slice(0, 400)}{doc.content?.length > 400 ? '…' : ''}
                    </p>
                </div>
            )}
        </article>
    );
}

export default function KnowledgeBasePanel({ onClose }) {
    const { t, language } = useLanguage();
    const trapRef = useFocusTrap(true, onClose);
    const { documents, ragEnabled, indexedChunks, addDocument, removeDocuments, toggleRAG,
        status = 'ready', storageError, warning, refresh } = useDocuments();
    const fileInputRef = useRef(null);
    const operation = useRef(null);
    const active = useRef(true);
    const clearTimer = useRef(null);
    const [pending, setPending] = useState(null);
    const [error, setError] = useState(null);
    const [confirmClear, setConfirmClear] = useState(null);
    const busy = pending !== null || status !== 'ready';
    useEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
            operation.current = null;
            clearTimeout(clearTimer.current);
        };
    }, []);

    const update = async (kind, save) => {
        if (operation.current || status !== 'ready') return;
        const ticket = {};
        operation.current = ticket;
        const current = () => active.current && operation.current === ticket;
        setError(null);
        setConfirmClear(null);
        clearTimeout(clearTimer.current);
        setPending(kind);
        try { await save(current); }
        catch (cause) {
            if (current()) setError(cause?.message === 'local_data_busy' ? t('local_data_busy') : t('kb_save_failed'));
        } finally {
            if (current()) {
                operation.current = null;
                setPending(null);
            }
        }
    };

    const handleFileUpload = (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        e.target.value = '';
        return update('upload', async (current) => {
            let prepared;
            try { prepared = await processFileForChat(file); }
            catch (cause) {
                if (current()) {
                    const message = t(cause?.message || 'kb_upload_failed');
                    setError(message === cause?.message ? t('kb_upload_failed') : message);
                }
                return;
            }
            if (!current()) return;
            await addDocument(prepared);
        });
    };

    const handleDelete = ids => update('delete', () => removeDocuments(ids));
    const handleClearAll = () => {
        if (busy || operation.current) return;
        if (confirmClear) return handleDelete(confirmClear);
        // Capture the actually displayed IDs; an addition in another tab
        // after this confirmation is not part of the requested deletion.
        setConfirmClear(documents.map(doc => doc.id));
        clearTimeout(clearTimer.current);
        clearTimer.current = setTimeout(() => setConfirmClear(null), 3000);
    };

    const chunksByDoc = new Map();
    for (const chunk of indexedChunks) {
        if (!chunksByDoc.has(chunk.documentId)) chunksByDoc.set(chunk.documentId, []);
        chunksByDoc.get(chunk.documentId).push(chunk);
    }
    const totalChunks = indexedChunks.length;
    const totalSize = documents.reduce((sum, doc) => sum + (doc.size || 0), 0);

    return (
        <div className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center p-4">
            <div
                className="absolute inset-0 bg-black/60 backdrop-blur-sm"
                onClick={onClose}
            />
            <div ref={trapRef} role="dialog" aria-modal="true" aria-labelledby="knowledge-base-title" className="relative w-full max-w-lg glass-crystal rounded-[var(--radius-2xl)] shadow-floating flex flex-col max-h-[85vh] overflow-hidden animate-scale-spring">
                {/* Header */}
                <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-[var(--color-border)]">
                    <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-[var(--radius-lg)] bg-gradient-to-br from-emerald-400 to-teal-500 flex items-center justify-center">
                            <Database size={18} className="text-white" />
                        </div>
                        <div>
                            <h2 id="knowledge-base-title" className="font-display font-bold text-[var(--color-text-main)]">{t('kb_title')}</h2>
                            <p className="text-xs text-[var(--color-text-muted)]">
                                {status === 'ready' ? `${documents.length} ${t('kb_docs')} · ${totalChunks} ${t('kb_chunks')} · ${formatBytes(totalSize)}` : t(status === 'error' ? 'kb_read_failed' : 'kb_loading')}
                            </p>
                        </div>
                    </div>
                    <button
                        onClick={onClose}
                        className="p-2 rounded-full hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] transition-colors"
                        aria-label={t('close')}
                    >
                        <X size={18} />
                    </button>
                </div>

                {/* RAG Toggle */}
                <div className="flex items-center justify-between px-5 py-3 bg-[var(--color-bg-hover)] border-b border-[var(--color-border)]">
                    <div>
                        <p className="text-sm font-semibold text-[var(--color-text-main)]">{t('kb_rag_enabled')}</p>
                        <p className="text-xs text-[var(--color-text-muted)]">{t('kb_rag_desc')}</p>
                    </div>
                    <button
                        onClick={toggleRAG}
                        className={cn(
                            'transition-colors',
                            ragEnabled ? 'text-emerald-500' : 'text-[var(--color-text-muted)]'
                        )}
                        aria-label={t('kb_toggle_rag')}
                    >
                        {ragEnabled ? <ToggleRight size={28} /> : <ToggleLeft size={28} />}
                    </button>
                </div>

                {/* Document List */}
                <div className="flex-1 overflow-y-auto custom-scrollbar px-5 py-4 space-y-3">
                    {status === 'loading' ? <p role="status" className="p-4 text-sm">{t('kb_loading')}</p>
                    : status === 'error' ? <div className="space-y-2 p-4">
                        <p role="alert">{t('kb_read_failed')}{storageError ? ` (${storageError})` : ''}</p>
                        <button type="button" onClick={() => void refresh?.()} className="btn btn-ghost">{t('kb_retry_loading')}</button>
                    </div> : documents.length === 0 ? (
                        <div className="text-center py-10">
                            <Database size={40} className="mx-auto text-[var(--color-text-muted)] opacity-40 mb-3" />
                            <p className="text-sm text-[var(--color-text-muted)]">{t('kb_empty')}</p>
                            <p className="text-xs text-[var(--color-text-muted)] mt-1">{t('kb_empty_hint')}</p>
                        </div>
                    ) : (
                        documents.map(doc => (
                            <DocumentCard
                                key={doc.id}
                                doc={doc}
                                chunksForDoc={chunksByDoc.get(doc.id) || []}
                                language={language}
                                t={t}
                                onDelete={id => handleDelete([id])}
                                busy={busy}
                            />
                        ))
                    )}
                    {status === 'ready' && warning && <p role="status" className="text-xs text-[var(--color-text-muted)]">{t('kb_historical_index_warning')}</p>}
                </div>

                {/* Footer Actions */}
                <div className="flex items-center gap-3 px-5 pt-3 pb-5 border-t border-[var(--color-border)]">
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept={TEXT_FILE_ACCEPT}
                        disabled={busy}
                        aria-label={t('kb_upload')}
                        onChange={handleFileUpload}
                        className="hidden"
                    />
                    <button
                        onClick={() => fileInputRef.current?.click()}
                        disabled={busy}
                        className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-[var(--radius-xl)] bg-gradient-to-r from-[var(--color-primary)] to-[var(--color-accent-coral)] text-white font-semibold text-sm shadow-sm hover:opacity-90 active:scale-[0.98] transition-all disabled:opacity-50"
                    >
                        <Upload size={15} />
                        {pending === 'upload' ? t('kb_uploading') : t('kb_upload')}
                    </button>
                    {documents.length > 0 && (
                        <button
                            onClick={handleClearAll}
                            disabled={busy}
                            className={cn(
                                'px-4 py-2.5 rounded-[var(--radius-xl)] font-semibold text-sm transition-all border',
                                confirmClear
                                    ? 'bg-red-500 text-white border-red-500'
                                    : 'text-[var(--color-danger)] border-[var(--color-danger)]/30 hover:bg-red-50 dark:hover:bg-red-900/20'
                            )}
                        >
                            {confirmClear ? t('kb_confirm_clear') : t('kb_clear_all')}
                        </button>
                    )}
                </div>
                {error && (
                    <p role="alert" className="px-5 pb-3 text-xs text-[var(--color-danger)]">{error}</p>
                )}
            </div>
        </div>
    );
}
