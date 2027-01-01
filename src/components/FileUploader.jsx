import React, { useRef, useState, useCallback, useLayoutEffect } from 'react';
import { Upload, X, AlertCircle } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import { processFileForChat, TEXT_FILE_ACCEPT } from '../utils/fileUtils';
import { cn } from '../utils/cn';

const knownMarker = new Set(['queued', 'busy', 'unknown', 'saved_only', 'document_missing']);

export default function FileUploader({ onFileSelect, onClose }) {
    const { t } = useLanguage();
    const fileInputRef = useRef(null);
    const active = useRef(false);
    const operation = useRef(null);
    const savedReceipt = useRef(null);
    const [isDragging, setIsDragging] = useState(false);
    const [error, setError] = useState(null);
    const [isProcessing, setIsProcessing] = useState(false);
    const [receipt, setReceipt] = useState(null);

    useLayoutEffect(() => {
        active.current = true;
        return () => { active.current = false; operation.current = null; };
    }, []);

    const close = useCallback(() => {
        active.current = false;
        operation.current = null;
        onClose?.();
    }, [onClose]);

    const run = useCallback(async (file, retry = false) => {
        if (!active.current || operation.current || (retry ? savedReceipt.current?.marker !== 'busy' : savedReceipt.current)) return;
        const ticket = {};
        operation.current = ticket;
        const current = () => active.current && operation.current === ticket;
        setIsProcessing(true);
        setError(null);
        try {
            const prior = retry ? savedReceipt.current : null;
            const fileData = prior?.fileData ?? await processFileForChat(file);
            if (!current()) return;
            const result = await onFileSelect?.(fileData, { documentId: prior?.documentId, isCurrent: current });
            if (!current()) return;
            if (!result?.documentId || !knownMarker.has(result.marker)) {
                throw new Error('file_note_unconfirmed');
            }
            const next = { ...result, fileData };
            savedReceipt.current = next;
            setReceipt(next);
            if (result.marker === 'queued') close();
        } catch (err) {
            if (current()) {
                if (retry && savedReceipt.current) {
                    const next = { ...savedReceipt.current, marker: 'unknown' };
                    savedReceipt.current = next;
                    setReceipt(next); // unexpected retry failure cannot authorize another note
                }
                const message = t(err?.message || 'kb_upload_failed');
                setError(message === err?.message ? t('kb_upload_failed') : message);
            }
        } finally {
            if (current()) {
                operation.current = null;
                setIsProcessing(false);
            }
        }
    }, [t, onFileSelect, close]);

    const handleDrop = useCallback(async e => {
        e.preventDefault();
        setIsDragging(false);
        const file = e.dataTransfer.files?.[0];
        if (file) await run(file);
    }, [run]);

    const handleFileSelect = useCallback(async e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) await run(file);
    }, [run]);

    const blocked = isProcessing || Boolean(receipt);
    return (
        <div className="absolute bottom-full mb-2 left-0 w-72 bg-[var(--color-bg-white)] rounded-lg shadow-xl border border-[var(--color-border)] overflow-hidden z-50">
            <div className="flex items-center justify-between px-3 py-2 border-b border-[var(--color-border-light)]">
                <span className="font-medium text-sm text-[var(--color-text-main)]">{t('upload_file')}</span>
                <button type="button" onClick={close} aria-label={t('close')} className="p-1 hover:bg-[var(--color-bg-hover)] rounded text-[var(--color-text-muted)]">
                    <X size={16} />
                </button>
            </div>
            <p className="px-3 pt-2 text-xs text-[var(--color-text-muted)]">{t('file_local_reference_hint')}</p>
            <div
                onDragOver={e => { e.preventDefault(); if (!blocked) setIsDragging(true); }}
                onDragLeave={e => { e.preventDefault(); setIsDragging(false); }}
                onDrop={handleDrop}
                onClick={() => { if (!blocked) fileInputRef.current?.click(); }}
                className={cn("m-3 p-6 border-2 border-dashed rounded-lg transition-colors text-center",
                    blocked ? "opacity-70" : "cursor-pointer",
                    isDragging ? "border-[var(--color-primary)] bg-[var(--color-primary)]/5" : "border-[var(--color-border)] hover:border-[var(--color-border-light)]")}
            >
                <input ref={fileInputRef} type="file" aria-label={t('upload_file')} onChange={handleFileSelect}
                    disabled={blocked} className="hidden" accept={TEXT_FILE_ACCEPT} />
                {isProcessing ? <div role="status" className="flex flex-col items-center gap-2">
                    <div className="w-8 h-8 border-2 border-[var(--color-primary)] border-t-transparent rounded-full animate-spin" />
                    <p className="text-sm text-[var(--color-text-muted)]">{t('uploading')}</p>
                </div> : receipt ? <p role="status" className="text-sm">{t(`file_note_${receipt.marker}`)}</p> : <>
                    <Upload className="w-8 h-8 mx-auto mb-2 text-[var(--color-text-muted)]" />
                    <p className="text-sm text-[var(--color-text-main)] mb-1">{t('drag_drop_file')}</p>
                    <p className="text-xs text-[var(--color-text-muted)]">{t('or_click_to_upload')}</p>
                </>}
            </div>
            {receipt?.marker === 'busy' && <button type="button" disabled={isProcessing} onClick={() => void run(null, true)}
                className="mx-3 mb-3 rounded-lg px-3 py-2 text-sm text-[var(--color-primary)] border border-[var(--color-border)]">{t('file_retry_note')}</button>}
            {error && <div role="alert" className="mx-3 mb-3 p-2 bg-red-50 border border-red-200 rounded-lg flex items-center gap-2 text-red-600 text-sm">
                <AlertCircle size={16} />{error}
            </div>}
            <p className="px-3 pb-3 text-xs text-[var(--color-text-muted)] text-center">{t('supported_formats')}</p>
        </div>
    );
}
