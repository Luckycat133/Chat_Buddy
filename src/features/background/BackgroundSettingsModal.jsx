import React, { useState, useRef, useLayoutEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Image, Upload, Sliders, Check, Zap, Download, FolderOpen, Video } from 'lucide-react';
import { useBackground } from './BackgroundContext';
import { BACKGROUND_THEMES, BACKGROUND_THEMES_ANIMATED } from './themes';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useLanguage } from '../../context/LanguageContext';
import BackgroundShareService, { MAX_SHARE_BYTES } from './services/BackgroundShareService';
import { compressBackgroundImage, MAX_BACKGROUND_FILE_BYTES } from './services/compressBackgroundImage';
import { isBackgroundUrl, backgroundSelectionIdentity } from './services/backgroundConfig';

// Extract motion.div so ESLint recognises the import as used
const MotionDiv = motion.div;

const TABS = [
    { id: 'presets', labelKey: 'background_tab_presets', icon: Image },
    { id: 'dynamic', labelKey: 'background_tab_dynamic', icon: Zap },
    { id: 'custom', labelKey: 'background_tab_custom', icon: Upload },
    { id: 'adjust', labelKey: 'background_tab_adjust', icon: Sliders },
];

const CATEGORIES = [
    { id: 'EXCLUSIVE', label: '✨ 精选' },
    { id: 'DREAMY', label: '🌙 梦幻' },
    { id: 'SURREAL', label: '🌌 超现实' },
    { id: 'IP', label: '🎬 热门IP' },
    { id: 'CHARACTERS', label: '👤 角色' },
    { id: 'NATURE', label: '🍀 自然' },
    { id: 'SPACE', label: '🚀 星空' },
    { id: 'MINIMALIST', label: '🎨 简约' },
    { id: 'GAME', label: '游戏' },
    { id: 'MOVIE', label: '电影' },
    { id: 'NOVEL', label: '小说' },
    { id: 'ART', label: '艺术' },
];

export default function BackgroundSettingsModal({ isOpen, onClose, chatId, personaId }) {
    const { getBackgroundConfiguration, getBackgroundForChat, updateBackground, saveCustomBackground,
        captureBackgroundAuthority, backgroundStorageStatus, imageStatus, refreshBackgrounds } = useBackground();
    const { t } = useLanguage();
    const [activeTab, setActiveTab] = useState('presets');
    const [activeCategory, setActiveCategory] = useState('EXCLUSIVE');
    const [status, setStatus] = useState(null);
    const [videoUrl, setVideoUrl] = useState('');
    const importInputRef = useRef(null);
    const lifecycle = useRef({ active: false, generation: 0, selection: 0, upload: null, timer: null });
    const scope = chatId ?? null;
    const currentConfig = getBackgroundConfiguration(scope, personaId);
    const effective = getBackgroundForChat(scope, personaId);
    const notice = status?.scope === scope ? status : null;
    const uploadStatus = notice?.kind;
    const missingImage = effective.type === 'custom' && (!effective.value || ['missing', 'error'].includes(imageStatus(effective.value)));

    useLayoutEffect(() => {
        const life = lifecycle.current;
        life.active = isOpen;
        life.generation++;
        life.upload = null;
        const generation = life.generation, selection = life.selection;
        queueMicrotask(() => {
            if (life.active && life.generation === generation && life.selection === selection) setStatus(null);
        });
        return () => {
            life.active = false;
            life.generation++;
            life.selection++;
            life.upload = null;
            clearTimeout(life.timer);
        };
    }, [isOpen, scope]);

    const close = useCallback(() => {
        const life = lifecycle.current;
        life.active = false;
        life.selection++;
        life.upload = null;
        clearTimeout(life.timer);
        setStatus(null);
        onClose?.();
    }, [onClose]);
    const trapRef = useFocusTrap(isOpen, close);

    // Capture the dialog scope and current storage authority before reading a
    // file. A new image/preset/import supersedes that selection; an ordinary
    // visual adjustment is rebased onto the latest committed configuration.
    const begin = (selection = false) => {
        const life = lifecycle.current;
        if (!life.active) return null;
        const generation = life.generation;
        const authority = captureBackgroundAuthority();
        if (selection) {
            life.selection++;
            life.upload = null;
            clearTimeout(life.timer);
            setStatus(null);
        }
        const ticket = life.selection;
        return () => life.active && life.generation === generation && authority() && (!selection || life.selection === ticket);
    };
    const reportError = (error, fallback = 'background_save_error') => {
        const key = error?.message;
        const known = ['background_upload_error', 'background_upload_too_large', 'background_import_error',
            'background_import_image_missing', 'background_storage_invalid', 'background_video_invalid', 'background_selection_changed', 'local_data_busy'];
        setStatus({ scope, kind: 'error', key: known.includes(key) ? key : fallback });
    };
    const handleUpdate = async (patch, { selection = true, replace = false } = {}) => {
        const current = begin(selection);
        if (!current) return;
        try { await updateBackground(scope, personaId, patch, { replace, isCurrent: current }); }
        catch (error) { if (current()) reportError(error); }
    };

    const handleThemeSelect = theme => handleUpdate({ type: 'preset', value: theme.url });
    const handleAnimatedSelect = theme => handleUpdate({ type: 'animated', value: theme.id, animationType: theme.animationType, colors: theme.colors });
    const handleAdjustmentChange = (key, value) => handleUpdate({ [key]: value }, { selection: false });

    const handleVideoApply = () => {
        const value = videoUrl.trim();
        if (!value) return;
        if (!isBackgroundUrl(value)) { reportError(new Error('background_video_invalid')); return; }
        void handleUpdate({ type: 'video', value });
    };

    const handleFileUpload = async e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        const life = lifecycle.current;
        if (!file || life.upload) return;
        const current = begin(true);
        if (!current) return;
        life.upload = current;
        const expectedSelection = backgroundSelectionIdentity(currentConfig);
        setStatus({ scope, kind: 'compressing', operation: current });
        try {
            if (file.size > MAX_BACKGROUND_FILE_BYTES) throw new Error('background_upload_too_large');
            const base64 = await compressBackgroundImage(file);
            if (!current()) return;
            const receipt = await saveCustomBackground(scope, personaId, base64, { isCurrent: current, expectedSelection });
            if (current() && receipt.status === 'applied') {
                setStatus({ scope, kind: 'done' });
                life.timer = setTimeout(() => { if (current()) setStatus(null); }, 2000);
            } else if (current() && receipt.reason === 'selection_changed') reportError(new Error('background_selection_changed'));
        } catch (error) { if (current()) reportError(error, 'background_upload_error'); }
        finally {
            if (life.upload === current) {
                life.upload = null;
                if (life.active) setStatus(previous => previous?.operation === current ? null : previous);
            }
        }
    };

    const handleExport = () => {
        try { BackgroundShareService.exportConfig(currentConfig); }
        catch (error) { reportError(error, 'background_export_error'); }
    };
    const handleImport = async e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        const current = begin(true);
        if (!current) return;
        const expectedSelection = backgroundSelectionIdentity(currentConfig);
        try {
            if (file.size > MAX_SHARE_BYTES) throw new Error('background_import_error');
            const config = await BackgroundShareService.importConfig(await file.text(), { currentConfig });
            if (!current()) return;
            const receipt = await updateBackground(scope, personaId, config, { replace: true, isCurrent: current, expectedSelection });
            if (current() && receipt.status === 'applied') setStatus({ scope, kind: 'imported' });
            else if (current() && receipt.reason === 'selection_changed') reportError(new Error('background_selection_changed'));
        } catch (error) { if (current()) reportError(error, 'background_import_error'); }
    };

    const currentThemes = BACKGROUND_THEMES[activeCategory] || [];
    const animatedThemes = BACKGROUND_THEMES_ANIMATED.ANIMATED || [];

    if (!isOpen) return null;

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4" role="presentation">
            <AnimatePresence>
                {isOpen && (
                    <MotionDiv
                        ref={trapRef}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="bg-settings-title"
                        initial={{ opacity: 0, scale: 0.95, y: 20 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.95, y: 20 }}
                        className="bg-[var(--color-bg-white)] rounded-2xl shadow-2xl w-full max-w-4xl max-h-[85vh] overflow-hidden flex flex-col border border-[var(--color-border)]"
                    >
                        {/* Header */}
                        <div className="p-4 border-b border-[var(--color-border-light)] flex items-center justify-between">
                            <h2 id="bg-settings-title" className="text-xl font-bold text-[var(--color-text-main)]">
                                {t('background_settings')}
                            </h2>
                            <div className="flex items-center gap-2">
                                {/* Export button */}
                                <button
                                    onClick={handleExport}
                                    className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] transition-colors"
                                    title={t('background_export')}
                                >
                                    <Download className="w-4 h-4" />
                                    <span className="hidden sm:inline">{t('background_export')}</span>
                                </button>
                                {/* Import button */}
                                <button
                                    onClick={() => importInputRef.current?.click()}
                                    className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] transition-colors"
                                    title={t('background_import')}
                                >
                                    <FolderOpen className="w-4 h-4" />
                                    <span className="hidden sm:inline">{t('background_import')}</span>
                                </button>
                                <input ref={importInputRef} type="file" accept=".json" className="hidden" onChange={handleImport} />
                                <button onClick={close} className="p-2 hover:bg-[var(--color-bg-hover)] rounded-full transition-colors" aria-label="Close">
                                    <X className="w-5 h-5 text-[var(--color-text-muted)]" />
                                </button>
                            </div>
                        </div>

                        {currentConfig.type === 'custom' && <p className="px-4 pt-2 text-xs text-[var(--color-text-muted)]">{t('background_share_style_only')}</p>}
                        {notice?.kind === 'error' && <p role="alert" className="px-4 py-2 text-sm text-[var(--color-danger)]">{t(notice.key)}</p>}
                        {notice?.kind === 'imported' && <p role="status" className="px-4 py-2 text-sm text-[var(--color-success)]">{t('background_import_applied')}</p>}
                        {backgroundStorageStatus === 'error' || backgroundStorageStatus === 'migration_error' || missingImage ? (
                            <div className="px-4 py-2 flex items-center gap-2 text-sm text-[var(--color-danger)]" role="alert">
                                <span>{t(missingImage ? 'background_image_missing' : 'background_storage_invalid')}</span>
                                <button type="button" onClick={() => void refreshBackgrounds()} className="underline">{t('background_retry')}</button>
                            </div>
                        ) : null}

                        {/* Content Layout */}
                        <div className="flex flex-1 overflow-hidden">
                            {/* Sidebar Tabs */}
                            <div className="bg-settings-sidebar w-48 border-r border-[var(--color-border-light)] bg-[var(--color-bg-app)] flex flex-col">
                                {TABS.map(tab => (
                                    <button
                                        key={tab.id}
                                        onClick={() => setActiveTab(tab.id)}
                                        className={`w-full text-left px-4 py-3 flex items-center space-x-3 transition-colors ${activeTab === tab.id
                                            ? 'bg-[var(--color-primary-active)]/10 text-[var(--color-primary)] border-r-2 border-[var(--color-primary)]'
                                            : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]'
                                            }`}
                                    >
                                        <tab.icon className="w-5 h-5" />
                                        <span className="bg-settings-tab-label font-medium">{t(tab.labelKey)}</span>
                                    </button>
                                ))}
                            </div>

                            {/* Main Area */}
                            <div className="flex-1 overflow-y-auto p-6 bg-gray-50/50 dark:bg-gray-900/50">

                                {/* PRESETS TAB */}
                                {activeTab === 'presets' && (
                                    <div className="space-y-6">
                                        <div className="flex space-x-2 overflow-x-auto pb-2">
                                            {CATEGORIES.map(cat => (
                                                <button
                                                    key={cat.id}
                                                    onClick={() => setActiveCategory(cat.id)}
                                                    className={`px-4 py-1.5 rounded-full text-sm font-medium whitespace-nowrap transition-all ${activeCategory === cat.id
                                                        ? 'bg-[var(--color-primary)] text-[var(--color-on-primary)] shadow-md'
                                                        : 'bg-[var(--color-bg-white)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] border border-[var(--color-border)]'
                                                        }`}
                                                >
                                                    {cat.label}
                                                </button>
                                            ))}
                                        </div>

                                        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                                            {currentThemes.map(theme => (
                                                <button
                                                    key={theme.id}
                                                    onClick={() => handleThemeSelect(theme)}
                                                    className="group relative aspect-video rounded-xl overflow-hidden border-2 transition-all hover:scale-105 focus:outline-none focus:ring-2 focus:ring-blue-500"
                                                    style={{
                                                        borderColor: currentConfig.value === theme.url ? '#3b82f6' : 'transparent'
                                                    }}
                                                >
                                                    <img src={theme.preview} alt={theme.name} className="w-full h-full object-cover" loading="lazy" />
                                                    <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                                                        <span className="text-white font-medium text-sm text-center px-2">{theme.name}</span>
                                                    </div>
                                                    {currentConfig.value === theme.url && (
                                                        <div className="absolute top-2 right-2 bg-[var(--color-primary)] text-[var(--color-on-primary)] p-1 rounded-full shadow-lg">
                                                            <Check className="w-3 h-3" />
                                                        </div>
                                                    )}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {/* DYNAMIC TAB */}
                                {activeTab === 'dynamic' && (
                                    <div className="space-y-4">
                                        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                                            {animatedThemes.map(theme => {
                                                const isSelected = currentConfig.type === 'animated' && currentConfig.value === theme.id;
                                                const [c0, c1] = theme.colors;
                                                return (
                                                    <button
                                                        key={theme.id}
                                                        onClick={() => handleAnimatedSelect(theme)}
                                                        className={`group relative aspect-video rounded-xl overflow-hidden border-2 transition-all hover:scale-105 focus:outline-none focus:ring-2 focus:ring-blue-500 ${isSelected ? 'border-blue-500' : 'border-transparent'}`}
                                                    >
                                                        {/* Mini preview using gradient */}
                                                        <div
                                                            className="w-full h-full"
                                                            style={{
                                                                background: `linear-gradient(135deg, ${c0}, ${c1 || c0})`,
                                                                backgroundSize: '200% 200%',
                                                                animation: 'aurora-shift 4s ease infinite',
                                                            }}
                                                        />
                                                        <div className="absolute inset-0 bg-black/30 flex flex-col items-center justify-center">
                                                            <Zap className="w-6 h-6 text-white mb-1 opacity-80" />
                                                            <span className="text-white font-medium text-sm text-center px-2">{theme.name}</span>
                                                        </div>
                                                        {isSelected && (
                                                            <div className="absolute top-2 right-2 bg-[var(--color-primary)] text-[var(--color-on-primary)] p-1 rounded-full shadow-lg">
                                                                <Check className="w-3 h-3" />
                                                            </div>
                                                        )}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>
                                )}

                                {/* CUSTOM TAB */}
                                {activeTab === 'custom' && (
                                    <div className="flex flex-col items-center justify-center min-h-full space-y-6">
                                        {/* Image Upload */}
                                        <div className="w-full max-w-md border-2 border-dashed border-gray-300 dark:border-gray-700 rounded-2xl p-8 flex flex-col items-center justify-center text-center hover:border-blue-500 dark:hover:border-blue-500 transition-colors bg-white dark:bg-gray-800">
                                            <Upload className="w-12 h-12 text-gray-400 mb-4" />
                                            <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-2">
                                                {t('background_upload_title')}
                                            </h3>
                                            <p className="text-sm text-gray-500 dark:text-gray-400 mb-6">
                                                {t('background_upload_desc')}
                                            </p>
                                            {uploadStatus === 'compressing' && (
                                                <p role="status" className="text-sm text-[var(--color-primary)] mb-3">{t('background_upload_compressing')}</p>
                                            )}
                                            {uploadStatus === 'done' && (
                                                <p role="status" className="text-sm text-[var(--color-success)] mb-3 flex items-center gap-1">
                                                    <Check className="w-4 h-4" /> {t('background_upload_applied')}
                                                </p>
                                            )}
                                            <label className="px-6 py-2.5 bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-[var(--color-on-primary)] rounded-lg font-medium cursor-pointer transition-colors shadow-sm">
                                                {t('background_upload_choose')}
                                                <input type="file" accept="image/*" onChange={handleFileUpload} disabled={uploadStatus === 'compressing'} className="hidden" />
                                            </label>
                                        </div>

                                        {/* Video URL input */}
                                        <div className="w-full max-w-md bg-white dark:bg-gray-800 rounded-xl p-5 border border-gray-200 dark:border-gray-700 space-y-3">
                                            <div className="flex items-center gap-2 text-sm font-medium text-gray-700 dark:text-gray-300">
                                                <Video className="w-4 h-4" />
                                                {t('background_video_url')}
                                            </div>
                                            <input
                                                type="url"
                                                value={videoUrl}
                                                onChange={(e) => setVideoUrl(e.target.value)}
                                                placeholder={t('background_video_url_placeholder')}
                                                className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-sm text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
                                            />
                                            <button
                                                onClick={handleVideoApply}
                                                disabled={!videoUrl.trim()}
                                                className="w-full py-2 bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] disabled:opacity-40 text-[var(--color-on-primary)] rounded-lg text-sm font-medium transition-colors"
                                            >
                                                {t('background_video_apply')}
                                            </button>
                                        </div>
                                    </div>
                                )}

                                {/* ADJUST TAB */}
                                {activeTab === 'adjust' && (
                                    <div className="max-w-xl mx-auto space-y-6 py-4">
                                        {/* Visual effects card */}
                                        <div className="bg-white dark:bg-gray-800 rounded-xl p-6 shadow-sm border border-gray-200 dark:border-gray-700">
                                            <h3 className="text-lg font-medium mb-6 flex items-center">
                                                <Sliders className="w-5 h-5 mr-2 text-[var(--color-primary)]" />
                                                {t('background_visual_effects')}
                                            </h3>

                                            {/* Blur */}
                                            <div className="space-y-2 mb-6">
                                                <div className="flex justify-between">
                                                    <label className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('background_blur')}</label>
                                                    <span className="text-sm text-gray-500">{currentConfig.blur || 0}px</span>
                                                </div>
                                                <input
                                                    type="range" min="0" max="20"
                                                    value={currentConfig.blur || 0}
                                                    onChange={(e) => handleAdjustmentChange('blur', parseInt(e.target.value))}
                                                    className="w-full h-2 bg-gray-200 dark:bg-gray-700 rounded-lg appearance-none cursor-pointer accent-blue-600"
                                                />
                                            </div>

                                            {/* Opacity */}
                                            <div className="space-y-2 mb-6">
                                                <div className="flex justify-between">
                                                    <label className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('background_opacity')}</label>
                                                    <span className="text-sm text-gray-500">{Math.round((currentConfig.opacity ?? 1) * 100)}%</span>
                                                </div>
                                                <input
                                                    type="range" min="0" max="1" step="0.05"
                                                    value={currentConfig.opacity ?? 1}
                                                    onChange={(e) => handleAdjustmentChange('opacity', parseFloat(e.target.value))}
                                                    className="w-full h-2 bg-gray-200 dark:bg-gray-700 rounded-lg appearance-none cursor-pointer accent-blue-600"
                                                />
                                            </div>

                                            {/* Parallax */}
                                            <div className="space-y-2 mb-6">
                                                <div className="flex justify-between">
                                                    <label className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('background_parallax_intensity')}</label>
                                                    <span className="text-sm text-gray-500">{currentConfig.parallax || 0}</span>
                                                </div>
                                                <input
                                                    type="range" min="0" max="100"
                                                    value={currentConfig.parallax || 0}
                                                    onChange={(e) => handleAdjustmentChange('parallax', parseInt(e.target.value))}
                                                    className="w-full h-2 bg-gray-200 dark:bg-gray-700 rounded-lg appearance-none cursor-pointer accent-blue-600"
                                                />
                                            </div>

                                            {/* Overlay Color */}
                                            <div className="space-y-3">
                                                <div>
                                                    <label className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('background_overlay')}</label>
                                                    <p className="text-xs text-gray-400 mt-0.5">{t('background_overlay_hint')}</p>
                                                </div>
                                                <div className="flex space-x-3">
                                                    {['rgba(0,0,0,0)', 'rgba(0,0,0,0.3)', 'rgba(0,0,0,0.6)', 'rgba(255,255,255,0.2)'].map((color) => (
                                                        <button
                                                            key={color}
                                                            onClick={() => handleAdjustmentChange('overlayColor', color)}
                                                            className={`w-10 h-10 rounded-full border-2 ${currentConfig.overlayColor === color ? 'border-blue-500 ring-2 ring-blue-500/20' : 'border-gray-300 dark:border-gray-600'}`}
                                                            style={{ backgroundColor: color === 'rgba(0,0,0,0)' ? '#fff' : color }}
                                                            title={color}
                                                        >
                                                            {color === 'rgba(0,0,0,0)' && <div className="w-full h-0.5 bg-red-500 rotate-45 transform origin-center translate-y-4" />}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        </div>

                                        {/* Time-based switching card */}
                                        <div className="bg-white dark:bg-gray-800 rounded-xl p-6 shadow-sm border border-gray-200 dark:border-gray-700">
                                            <h3 className="text-lg font-medium mb-4 flex items-center">
                                                <span className="mr-2">🕐</span>
                                                {t('background_time_switching')}
                                            </h3>

                                            <div className="flex items-center justify-between mb-4">
                                                <label className="text-sm font-medium text-gray-700 dark:text-gray-300">
                                                    {t('background_auto_switch')}
                                                </label>
                                                <button
                                                    onClick={() => handleAdjustmentChange('autoSwitch', !currentConfig.autoSwitch)}
                                                    className={`relative w-12 h-6 rounded-full transition-colors ${currentConfig.autoSwitch ? 'bg-[var(--color-primary)]' : 'bg-gray-300 dark:bg-gray-600'}`}
                                                >
                                                    <span className={`absolute top-1 w-4 h-4 rounded-full bg-white transition-transform shadow ${currentConfig.autoSwitch ? 'translate-x-7' : 'translate-x-1'}`} />
                                                </button>
                                            </div>

                                            {currentConfig.autoSwitch && (
                                                <div className="space-y-3 mt-4 pl-1">
                                                    <div>
                                                        <label className="text-xs text-gray-500 mb-1 block">{t('background_day_mode')} (6:00–18:00)</label>
                                                        <input
                                                            type="text"
                                                            value={currentConfig.dayValue || ''}
                                                            onChange={(e) => handleAdjustmentChange('dayValue', e.target.value)}
                                                            placeholder="Image URL or preset ID"
                                                            className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-xs text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
                                                        />
                                                    </div>
                                                    <div>
                                                        <label className="text-xs text-gray-500 mb-1 block">{t('background_night_mode')} (18:00–6:00)</label>
                                                        <input
                                                            type="text"
                                                            value={currentConfig.nightValue || ''}
                                                            onChange={(e) => handleAdjustmentChange('nightValue', e.target.value)}
                                                            placeholder="Image URL or preset ID"
                                                            className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 text-xs text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
                                                        />
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    </MotionDiv>
                )}
            </AnimatePresence>
        </div>
    );
}
