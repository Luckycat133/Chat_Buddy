import React, { useState, useRef, useEffect, useCallback } from 'react';
import { X, Image as ImageIcon, MapPin, Eye, ChevronDown, Check } from 'lucide-react';
import { useMoments } from '../context/MomentsContext';
import { useUser } from '../../../context/UserContext';
import ProfileAvatar from '../../../components/ProfileAvatar';
import { useLanguage } from '../../../context/LanguageContext';
import { cn } from '../../../utils/cn';
import { useFocusTrap } from '../../../hooks/useFocusTrap';

const PRESET_LOCATIONS = [
    { en: 'Home', zh: '家里' },
    { en: 'Office', zh: '办公室' },
    { en: 'Café', zh: '咖啡厅' },
    { en: 'Restaurant', zh: '餐厅' },
    { en: 'Park', zh: '公园' },
    { en: 'Gym', zh: '健身房' },
    { en: 'Shopping Mall', zh: '商场' },
    { en: 'Movie Theater', zh: '电影院' },
    { en: 'Beach', zh: '海边' },
    { en: 'Travel ✈️', zh: '旅行中 ✈️' },
];

const VISIBILITY_OPTIONS = [
    { value: 'public', icon: '🌍', en: 'Public', zh: '公开' },
    { value: 'partial', icon: '👥', en: 'Selected friends', zh: '部分可见' },
    { value: 'hidden', icon: '🚫', en: 'Hide from...', zh: '不给谁看' },
    { value: 'private', icon: '🔒', en: 'Only me', zh: '仅自己可见' },
];

const CLOUD_VISIBILITY_OPTIONS = [
    { value: 'public', icon: '🌍', en: 'This social graph', zh: '当前社交图可见' },
    { value: 'familiar', icon: '👥', en: 'Accepted friends', zh: '已接受好友可见' },
    { value: 'private', icon: '🔒', en: 'Only me', zh: '仅自己可见' },
];

export default function PostComposer({ isOpen, onClose, initialPrompt = '' }) {
    if (!isOpen) return null;

    return <PostComposerForm onClose={onClose} initialPrompt={initialPrompt} />;
}

function PostComposerForm({ onClose, initialPrompt }) {
    const { createPost, draft, saveDraft, clearDraft, cloudMode, cloudReady, cloudMutating, cloudNeedsRefresh, refreshMoments } = useMoments();
    const { userProfile, getDisplayName } = useUser();
    const { t, language } = useLanguage();
    const ownName = cloudMode ? t('you') : getDisplayName(language);

    const hasRestoredDraft = Boolean(draft && (draft.content || draft.images?.length > 0 || draft.location));
    const [content, setContent] = useState(() => hasRestoredDraft ? (draft.content || '') : initialPrompt);
    const [images, setImages] = useState(() => hasRestoredDraft ? (draft.images || []) : []);
    const [isPosting, setIsPosting] = useState(false);
    const [location, setLocation] = useState(() => hasRestoredDraft ? (draft.location || '') : '');
    const [showLocationPicker, setShowLocationPicker] = useState(false);
    const [customLocation, setCustomLocation] = useState('');
    const [visibility, setVisibility] = useState(() => draft?.visibility || 'public');
    const [showVisibilityPicker, setShowVisibilityPicker] = useState(false);
    const [draftBanner, setDraftBanner] = useState(hasRestoredDraft);
    const fileInputRef = useRef(null);
    const draftTimerRef = useRef(null);
    const postingRef = useRef(false);
    const [postError, setPostError] = useState(null);
    const draftValue = useCallback(() => ({ content, images, location, visibility }), [content, images, location, visibility]);
    const handleClose = useCallback(() => {
        if (postingRef.current) return;
        if (cloudMode) {
            if (content.trim() || visibility !== 'public') saveDraft(draftValue());
            else clearDraft();
        }
        onClose();
    }, [cloudMode, content, visibility, saveDraft, clearDraft, draftValue, onClose]);
    const trapRef = useFocusTrap(true, handleClose);
    const cloudBlocked = cloudMode && (!cloudReady || cloudMutating || cloudNeedsRefresh);
    const visibilityOptions = cloudMode ? CLOUD_VISIBILITY_OPTIONS : VISIBILITY_OPTIONS;

    // Briefly announce that a saved draft was restored.
    useEffect(() => {
        if (!draftBanner) return undefined;
        const timer = setTimeout(() => setDraftBanner(false), 3000);
        return () => clearTimeout(timer);
    }, [draftBanner]);

    // Auto-save draft on content/images/location change
    const triggerDraftSave = useCallback(() => {
        if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
        draftTimerRef.current = setTimeout(() => {
            saveDraft(draftValue());
        }, 500);
    }, [draftValue, saveDraft]);

    useEffect(() => {
        if (cloudMode) {
            if (content.trim() || visibility !== 'public') saveDraft(draftValue());
            else clearDraft();
            return undefined;
        }
        if (content || images.length > 0 || location) triggerDraftSave();
        return () => { if (draftTimerRef.current) clearTimeout(draftTimerRef.current); };
    }, [cloudMode, content, images, location, visibility, draftValue, saveDraft, clearDraft, triggerDraftSave]);

    const handleImageSelect = (e) => {
        const files = Array.from(e.target.files);
        if (files.length === 0) return;

        const remaining = 9 - images.length;
        const filesToProcess = files.slice(0, remaining);

        filesToProcess.forEach(file => {
            if (!file.type.startsWith('image/')) return;

            const reader = new FileReader();
            reader.onload = (event) => {
                const img = new Image();
                img.onload = () => {
                    const canvas = document.createElement('canvas');
                    const maxSize = 800;
                    let { width, height } = img;

                    if (width > height && width > maxSize) {
                        height = (height * maxSize) / width;
                        width = maxSize;
                    } else if (height > maxSize) {
                        width = (width * maxSize) / height;
                        height = maxSize;
                    }

                    canvas.width = width;
                    canvas.height = height;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, width, height);

                    const resizedDataUrl = canvas.toDataURL('image/jpeg', 0.8);
                    setImages(prev => [...prev, resizedDataUrl].slice(0, 9));
                };
                img.src = event.target.result;
            };
            reader.readAsDataURL(file);
        });

        e.target.value = '';
    };

    const removeImage = (index) => {
        setImages(prev => prev.filter((_, i) => i !== index));
    };

    const handlePost = async () => {
        if (postingRef.current || cloudBlocked || (!content.trim() && images.length === 0)) return;
        postingRef.current = true;
        setIsPosting(true);
        setPostError(null);
        try {
            const options = { location: location || null, visibility, visibleTo: null, hiddenFrom: null };
            if (cloudMode) {
                saveDraft(draftValue());
                const result = await createPost(content.trim(), images, null, 'user-me', options);
                if (!result?.success) { setPostError(result?.error || 'Cloud post was not confirmed'); return; }
            } else createPost(content.trim(), images, null, 'user-me', options);
            if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
            clearDraft();
            setContent('');
            setImages([]);
            setLocation('');
            setVisibility('public');
            setDraftBanner(false);
            onClose();
        } catch (error) { setPostError(error?.message || 'Post failed'); }
        finally { postingRef.current = false; setIsPosting(false); }
    };

    const handleDiscard = () => {
        clearDraft();
        setContent('');
        setImages([]);
        setLocation('');
        setVisibility('public');
        setDraftBanner(false);
    };

    const selectLocation = (loc) => {
        setLocation(language === 'zh' ? loc.zh : loc.en);
        setShowLocationPicker(false);
    };

    const handleCustomLocation = () => {
        if (customLocation.trim()) {
            setLocation(customLocation.trim());
            setCustomLocation('');
            setShowLocationPicker(false);
        }
    };

    const getVisibilityLabel = () => {
        const opt = visibilityOptions.find(o => o.value === visibility);
        return opt ? (language === 'zh' ? opt.zh : opt.en) : '';
    };

    return (
        <div ref={trapRef} tabIndex={-1} className="fixed inset-0 z-50 bg-[var(--color-bg-white)] flex flex-col" role="dialog" aria-modal="true" aria-labelledby="post-composer-title">
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                <button
                    type="button"
                    onClick={handleClose}
                    disabled={isPosting}
                    aria-label={t('close') || 'Close'}
                    className="min-h-11 min-w-11 text-[var(--color-text-muted)]"
                >
                    <X size={24} />
                </button>
                <h3 id="post-composer-title" className="font-medium text-[17px]">{t('new_post') || 'New Moment'}</h3>
                <button
                    type="button"
                    onClick={handlePost}
                    disabled={isPosting || cloudBlocked || (!content.trim() && images.length === 0)}
                    className={cn(
                        "min-h-11 px-4 py-1.5 rounded-full font-medium text-[14px] transition-all",
                        content.trim() || images.length > 0
                            ? "bg-[var(--color-primary)] text-white"
                            : "bg-[var(--color-bg-app)] text-[var(--color-text-muted)]"
                    )}
                >
                    {t('post') || 'Post'}
                </button>
            </div>

            {/* User Info */}
            <div className="flex items-center gap-3 p-4">
                <div className="w-10 h-10 rounded-full overflow-hidden bg-[var(--color-primary)]">
                    <ProfileAvatar src={cloudMode ? null : userProfile.avatar} alt={ownName} fallback={
                        <div className="w-full h-full flex items-center justify-center text-white font-bold">
                            {ownName.charAt(0).toUpperCase()}
                        </div>
                    } />
                </div>
                <div className="flex flex-col">
                    <span className="font-medium text-[var(--color-text-main)]">
                        {ownName}
                    </span>
                    {/* Visibility Selector */}
                    <button
                        onClick={() => setShowVisibilityPicker(!showVisibilityPicker)}
                        disabled={isPosting}
                        aria-label={getVisibilityLabel()}
                        className="flex items-center gap-1 text-[12px] text-[var(--color-text-muted)] mt-0.5"
                    >
                        <Eye size={12} />
                        <span>{getVisibilityLabel()}</span>
                        <ChevronDown size={12} />
                    </button>
                </div>
            </div>

            {/* Visibility Picker Dropdown */}
            {showVisibilityPicker && (
                <div className="mx-4 mb-2 bg-[var(--color-bg-app)] rounded-lg overflow-hidden border border-[var(--color-border)]">
                    {visibilityOptions.map(opt => (
                        <button
                            key={opt.value}
                            onClick={() => {
                                setVisibility(opt.value);
                                setShowVisibilityPicker(false);
                            }}
                            className={cn(
                                "w-full flex items-center gap-3 px-4 py-3 text-left transition-colors",
                                visibility === opt.value ? "bg-[var(--color-primary)]/10" : "hover:bg-[var(--color-bg-hover)]"
                            )}
                        >
                            <span className="text-[18px]">{opt.icon}</span>
                            <span className="flex-1 text-[14px]">
                                {language === 'zh' ? opt.zh : opt.en}
                            </span>
                            {visibility === opt.value && (
                                <Check size={18} className="text-[var(--color-primary)]" />
                            )}
                        </button>
                    ))}
                </div>
            )}

            {/* Draft Banner */}
            {draftBanner && (
                <div className="mx-4 mb-2 flex items-center justify-between bg-[var(--color-primary)]/10 rounded-lg px-3 py-2">
                    <span className="text-[13px] text-[var(--color-primary)]">
                        {t('draft_restored') || 'Draft restored'}
                    </span>
                    <button
                        onClick={handleDiscard}
                        disabled={isPosting}
                        className="text-[12px] text-[var(--color-text-muted)] underline ml-3"
                    >
                        {t('discard_draft') || 'Discard'}
                    </button>
                </div>
            )}

            {cloudMode && <p className="px-4 pb-2 text-[12px] text-[var(--color-text-muted)]">{language === 'zh' ? '云端动态目前仅支持文本，不会上传图片或位置。' : 'Cloud moments currently support text only, not photos or location.'}</p>}
            {postError && <p role="alert" className="px-4 pb-2 text-sm text-red-500">{postError}</p>}
            {cloudMode && cloudNeedsRefresh && <button type="button" onClick={() => void refreshMoments()} className="mx-4 mb-2 text-left text-sm text-[var(--color-primary)]">{language === 'zh' ? '刷新云端动态后重试' : 'Refresh cloud moments before retrying'}</button>}
            {/* Content Area */}
            <div className="flex-1 overflow-y-auto px-4">
                <textarea
                    value={content}
                    disabled={isPosting}
                    maxLength={cloudMode ? 8000 : undefined}
                    onChange={(e) => setContent(e.target.value)}
                    placeholder={t('whats_new') || "What's on your mind?"}
                    className="w-full h-40 resize-none outline-none text-[16px] placeholder:text-[var(--color-text-light)]"
                    data-autofocus="true"
                />

                {/* Image Grid Preview */}
                {images.length > 0 && (
                    <div className={cn(
                        "grid gap-2 mt-4",
                        images.length === 1 && "grid-cols-1",
                        images.length === 2 && "grid-cols-2",
                        images.length >= 3 && "grid-cols-3"
                    )}>
                        {images.map((img, index) => (
                            <div key={img} className="relative aspect-square">
                                <img
                                    src={img}
                                    alt=""
                                    className="w-full h-full object-cover rounded-lg"
                                />
                                <button
                                    onClick={() => removeImage(index)}
                                    className="absolute top-1 right-1 w-6 h-6 bg-black/50 rounded-full flex items-center justify-center text-white"
                                >
                                    <X size={14} />
                                </button>
                            </div>
                        ))}
                    </div>
                )}

                {/* Location Display */}
                {location && (
                    <div className="flex items-center gap-2 mt-4 text-[var(--color-primary)]">
                        <MapPin size={16} />
                        <span className="text-[14px]">{location}</span>
                        <button
                            onClick={() => setLocation('')}
                            className="ml-auto text-[var(--color-text-muted)]"
                        >
                            <X size={16} />
                        </button>
                    </div>
                )}
            </div>

            {/* Location Picker Modal */}
            {showLocationPicker && (
                <div className="absolute inset-0 bg-[var(--color-bg-white)] z-10 flex flex-col">
                    <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                        <button onClick={() => setShowLocationPicker(false)} className="text-[var(--color-text-muted)]">
                            <X size={24} />
                        </button>
                        <h3 className="font-medium text-[17px]">{t('add_location') || 'Add Location'}</h3>
                        <div className="w-6" />
                    </div>

                    {/* Custom Location Input */}
                    <div className="p-4 border-b border-[var(--color-border)]">
                        <div className="flex gap-2">
                            <input
                                type="text"
                                value={customLocation}
                                onChange={(e) => setCustomLocation(e.target.value)}
                                placeholder={language === 'zh' ? '输入自定义位置...' : 'Enter custom location...'}
                                className="flex-1 px-3 py-2 bg-[var(--color-bg-app)] rounded-lg text-[14px] outline-none"
                            />
                            <button
                                onClick={handleCustomLocation}
                                disabled={!customLocation.trim()}
                                className={cn(
                                    "px-4 py-2 rounded-lg text-[14px] font-medium",
                                    customLocation.trim()
                                        ? "bg-[var(--color-primary)] text-white"
                                        : "bg-[var(--color-bg-app)] text-[var(--color-text-muted)]"
                                )}
                            >
                                {t('confirm') || 'OK'}
                            </button>
                        </div>
                    </div>

                    {/* Preset Locations */}
                    <div className="flex-1 overflow-y-auto">
                        {PRESET_LOCATIONS.map((loc) => (
                            <button
                                key={loc.en}
                                onClick={() => selectLocation(loc)}
                                className="w-full flex items-center gap-3 px-4 py-3 border-b border-[var(--color-border-light)] hover:bg-[var(--color-bg-app)]"
                            >
                                <MapPin size={18} className="text-[var(--color-text-muted)]" />
                                <span className="text-[14px]">{language === 'zh' ? loc.zh : loc.en}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {/* Bottom Actions */}
            {!cloudMode && <div className="border-t border-[var(--color-border)] px-4 py-3 flex gap-2">
                <input
                    type="file"
                    ref={fileInputRef}
                    accept="image/*"
                    multiple
                    onChange={handleImageSelect}
                    className="hidden"
                />
                <button
                    onClick={() => fileInputRef.current?.click()}
                    disabled={images.length >= 9}
                    className={cn(
                        "flex items-center gap-2 px-4 py-2 rounded-lg transition-colors",
                        images.length >= 9
                            ? "text-[var(--color-text-light)]"
                            : "text-[var(--color-primary)] hover:bg-[var(--color-bg-app)]"
                    )}
                >
                    <ImageIcon size={20} />
                    <span className="text-[14px]">
                        {t('add_photos') || 'Photos'} {images.length > 0 && `(${images.length}/9)`}
                    </span>
                </button>

                <button
                    onClick={() => setShowLocationPicker(true)}
                    className={cn(
                        "flex items-center gap-2 px-4 py-2 rounded-lg transition-colors",
                        location
                            ? "text-[var(--color-primary)]"
                            : "text-[var(--color-text-muted)] hover:bg-[var(--color-bg-app)]"
                    )}
                >
                    <MapPin size={20} />
                    <span className="text-[14px]">{t('location') || 'Location'}</span>
                </button>
            </div>}
        </div>
    );
}
