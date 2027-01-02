import React, { useRef, useState } from 'react';
import { X, Upload, Check, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import { cn } from '../utils/cn';
import ProfileAvatar from './ProfileAvatar';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useAvatarDecode } from '../hooks/useAvatarDecode';
import { AVATAR_ACCEPT, CROP_AVATAR_LIMIT, renderAvatarCrop } from '../utils/avatarImage';

export default function AvatarUploadModal(props) {
    return props.isOpen ? <AvatarCropSession {...props} /> : null;
}

function AvatarCropSession({ onClose, currentAvatar, onUpload }) {
    const { t } = useLanguage();
    const fileInputRef = useRef(null);
    const [step, setStep] = useState('select');
    const [decoded, setDecoded] = useState(null);
    const [previewUrl, setPreviewUrl] = useState(null);
    const [renderError, setRenderError] = useState(null);
    const [zoom, setZoom] = useState(1);
    const { busy, error, select, cancel } = useAvatarDecode(CROP_AVATAR_LIMIT);
    const close = () => { cancel(); onClose(); };
    const dialogRef = useFocusTrap(true, close);
    const fileSelected = event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        setRenderError(null);
        setPreviewUrl(null);
        void select(file, image => { setDecoded(image); setZoom(1); setStep('crop'); });
    };
    const preview = () => {
        if (!decoded || busy) return;
        try {
            const value = renderAvatarCrop(decoded, zoom);
            setPreviewUrl(value);
            setRenderError(null);
            setStep('preview');
        } catch (failure) { setRenderError(failure.message); }
    };
    const confirm = () => {
        if (step !== 'preview' || !previewUrl || busy) return;
        cancel();
        onUpload(previewUrl);
        onClose();
    };
    const changeZoom = delta => {
        setZoom(value => Math.max(1, Math.min(2, Math.round((value + delta) * 10) / 10)));
        setPreviewUrl(null);
        setRenderError(null);
    };
    const title = t(step === 'select' ? 'upload_avatar' : step === 'crop' ? 'crop_avatar' : 'preview_avatar');
    const secondary = 'flex-1 py-3 rounded-xl font-medium border border-[var(--color-border)] hover:bg-[var(--color-bg-hover)] transition-colors';
    const primary = 'flex-1 py-3 rounded-xl font-medium bg-[var(--color-primary)] text-[var(--color-on-primary)] hover:bg-[var(--color-primary-active)] transition-colors';

    return (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm">
            <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={title} className="bg-[var(--color-bg-white)] rounded-2xl w-[90%] max-w-md max-h-[90vh] overflow-y-auto animate-scale-in shadow-2xl">
                <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                    <button type="button" aria-label={t('cancel')} onClick={close} className="p-2 rounded-full hover:bg-[var(--color-bg-hover)]">
                        <X size={20} className="text-[var(--color-text-muted)]" />
                    </button>
                    <h3 className="font-semibold text-[17px]">{title}</h3>
                    <div className="w-10" />
                </div>
                <div className="p-4">
                    {(error || renderError) && <p role="alert" className="mb-3 text-sm text-[var(--color-danger)]">{t(error || renderError)}</p>}
                    {step === 'select' && (
                        <div className="space-y-4">
                            <div className="text-center py-8">
                                <div className="w-24 h-24 mx-auto mb-4 rounded-full overflow-hidden bg-[var(--color-bg-active)] flex items-center justify-center">
                                    <ProfileAvatar src={currentAvatar} alt={t('avatar')} fallback={<Upload size={40} className="text-[var(--color-text-muted)]" />} />
                                </div>
                                <p className="text-[var(--color-text-secondary)] text-sm">{t('avatar_upload_desc')}</p>
                            </div>
                            <input ref={fileInputRef} type="file" accept={AVATAR_ACCEPT} onChange={fileSelected} className="hidden" />
                            <button type="button" onClick={() => fileInputRef.current?.click()} disabled={busy}
                                className={cn('w-full py-4 rounded-xl flex items-center justify-center gap-2', primary, 'disabled:opacity-50')}>
                                <Upload size={20} />{t(busy ? 'loading' : 'select_photo')}
                            </button>
                            <p className="text-xs text-center text-[var(--color-text-muted)]">{t('avatar_raster_hint')}</p>
                        </div>
                    )}
                    {step === 'crop' && decoded && (
                        <div className="space-y-4">
                            {/* CSS and canvas use the same centered, square
                                cover crop. Zoom never reveals empty borders. */}
                            <div className="relative w-64 h-64 mx-auto rounded-full overflow-hidden border-4 border-[var(--color-primary)] shadow-lg bg-[var(--color-bg-active)]">
                                <img src={decoded.source} alt={t('avatar_crop_alt')} className="absolute inset-0 w-full h-full object-cover"
                                    style={{ transform: `scale(${zoom})`, transformOrigin: 'center' }} />
                            </div>
                            <div className="flex items-center justify-center gap-4">
                                <button type="button" aria-label={t('avatar_zoom_out')} disabled={zoom <= 1}
                                    onClick={() => changeZoom(-0.1)} className="p-2 rounded-full bg-[var(--color-bg-active)] disabled:opacity-50">
                                    <ZoomOut size={20} />
                                </button>
                                <span className="text-sm text-[var(--color-text-muted)] min-w-[60px] text-center">{Math.round(zoom * 100)}%</span>
                                <button type="button" aria-label={t('avatar_zoom_in')} disabled={zoom >= 2}
                                    onClick={() => changeZoom(0.1)} className="p-2 rounded-full bg-[var(--color-bg-active)] disabled:opacity-50">
                                    <ZoomIn size={20} />
                                </button>
                            </div>
                            <button type="button" onClick={() => { setZoom(1); setPreviewUrl(null); setRenderError(null); }}
                                className="flex items-center gap-2 mx-auto text-sm text-[var(--color-text-muted)]">
                                <RotateCcw size={16} />{t('reset')}
                            </button>
                            <div className="flex gap-3 pt-4">
                                <button type="button" className={secondary}
                                    onClick={() => { cancel(); setDecoded(null); setPreviewUrl(null); setRenderError(null); setStep('select'); }}>
                                    {t('back')}
                                </button>
                                <button type="button" onClick={preview} className={primary}>{t('preview')}</button>
                            </div>
                        </div>
                    )}
                    {step === 'preview' && previewUrl && (
                        <div className="space-y-4">
                            <div className="text-center py-4">
                                <div className="w-32 h-32 mx-auto rounded-full overflow-hidden border-4 border-[var(--color-primary)] shadow-lg">
                                    <img src={previewUrl} alt={t('avatar_preview_alt')} className="w-full h-full object-cover" />
                                </div>
                                <p className="mt-4 text-[var(--color-text-secondary)] text-sm">{t('avatar_preview_desc')}</p>
                            </div>
                            <div className="flex gap-3 pt-4">
                                <button type="button" className={secondary} onClick={() => { setPreviewUrl(null); setStep('crop'); }}>{t('back')}</button>
                                <button type="button" className={cn(primary, 'flex items-center justify-center gap-2')} onClick={confirm}>
                                    <Check size={18} />{t('confirm')}
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
