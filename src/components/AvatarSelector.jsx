import React, { useState, useRef } from 'react';
import { X, Upload, Check } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import { cn } from '../utils/cn';
import AvatarUploadModal from './AvatarUploadModal';
import ProfileAvatar from './ProfileAvatar';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useAvatarDecode } from '../hooks/useAvatarDecode';
import { AVATAR_ACCEPT, QUICK_AVATAR_LIMIT, resizeAvatar } from '../utils/avatarImage';

// Preset avatars from public/avatars
// Default user avatars first, then character avatars
const DEFAULT_USER_AVATARS = [
    { id: 'default_male', name: 'Male', path: '/avatars/default_male.png' },
    { id: 'default_female', name: 'Female', path: '/avatars/default_female.png' },
    { id: 'default_abstract', name: 'Abstract', path: '/avatars/default_abstract.png' },
    { id: 'default_cat', name: 'Cat', path: '/avatars/default_cat.png' },
    { id: 'default_stardew_cat', name: 'Pixel Cat', path: '/avatars/default_stardew_cat.png' },
    { id: 'default_watercolor_dog', name: 'Puppy', path: '/avatars/default_watercolor_dog.png' },
    { id: 'default_watercolor_flower', name: 'Flower', path: '/avatars/default_watercolor_flower.png' },
    { id: 'default_watercolor_mountain', name: 'Mountain', path: '/avatars/default_watercolor_mountain.png' },
    { id: 'default_watercolor_bird', name: 'Bird', path: '/avatars/default_watercolor_bird.png' },
    { id: 'default_watercolor_coffee', name: 'Coffee', path: '/avatars/default_watercolor_coffee.png' },
    { id: 'default_watercolor_splash', name: 'Splash', path: '/avatars/default_watercolor_splash.png' },
    { id: 'default_clay', name: 'Cloud', path: '/avatars/default_clay.png' },
    { id: 'default_robot', name: 'Robot', path: '/avatars/default_robot.png' },
    { id: 'default_minimalist', name: 'Minimalist', path: '/avatars/default_minimalist.png' },
    { id: 'default_cyberpunk', name: 'Cyberpunk', path: '/avatars/default_cyberpunk.png' },
];

const CHARACTER_AVATARS = [
    { id: 'miku', name: 'Miku', path: '/avatars/avatar_miku.png' },
    { id: 'rem', name: 'Rem', path: '/avatars/avatar_rem.png' },
    { id: 'rin', name: 'Rin', path: '/avatars/avatar_rin.png' },
    { id: 'naruto', name: 'Naruto', path: '/avatars/avatar_naruto.png' },
    { id: 'l', name: 'L', path: '/avatars/avatar_l.png' },
    { id: 'zerotwo', name: 'Zero Two', path: '/avatars/avatar_zerotwo.png' },
    { id: 'asuna', name: 'Asuna', path: '/avatars/avatar_asuna.png' },
    { id: 'gojo', name: 'Gojo', path: '/avatars/avatar_gojo.png' },
    { id: 'bella', name: 'Bella', path: '/avatars/avatar_bella.png' },
    { id: 'luna', name: 'Luna', path: '/avatars/avatar_luna.png' },
    { id: 'max', name: 'Max', path: '/avatars/avatar_max.png' },
    { id: 'oliver', name: 'Oliver', path: '/avatars/avatar_oliver.png' },
    { id: 'sophie', name: 'Sophie', path: '/avatars/avatar_sophie.png' },
];

const PRESET_AVATARS = [...DEFAULT_USER_AVATARS, ...CHARACTER_AVATARS];

export default function AvatarSelector(props) {
    return props.isOpen ? <AvatarSelectorSession {...props} /> : null;
}

function AvatarSelectorSession({ onClose, currentAvatar, onSelect }) {
    const { t } = useLanguage();
    const [selectedAvatar, setSelectedAvatar] = useState(currentAvatar ?? null);
    const [showAdvancedUploader, setShowAdvancedUploader] = useState(false);
    const fileInputRef = useRef(null);
    const { busy: isUploading, error, select, cancel } = useAvatarDecode(QUICK_AVATAR_LIMIT);
    const handleCancel = () => { cancel(); onClose(); };
    const dialogRef = useFocusTrap(!showAdvancedUploader, handleCancel);

    const handlePresetSelect = (avatarPath) => { cancel(); setSelectedAvatar(avatarPath); };
    const handleFileUpload = e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) void select(file, decoded => setSelectedAvatar(resizeAvatar(decoded)));
    };
    const handleConfirm = () => {
        if (isUploading || showAdvancedUploader) return;
        cancel();
        onSelect(selectedAvatar);
        onClose();
    };

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t('select_avatar')} inert={showAdvancedUploader || undefined} className="bg-[var(--color-bg-white)] rounded-xl w-[90%] max-w-md max-h-[80vh] overflow-hidden animate-scale-in">
                {/* Header */}
                <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                    <button type="button" aria-label={t('cancel')} onClick={handleCancel} className="text-[var(--color-text-muted)]">
                        <X size={24} />
                    </button>
                    <h3 className="font-medium text-[17px]">{t('select_avatar') || 'Select Avatar'}</h3>
                    <button
                        type="button"
                        disabled={isUploading || showAdvancedUploader}
                        onClick={handleConfirm}
                        className="text-[var(--color-primary)] font-medium"
                    >
                        {t('confirm') || 'Confirm'}
                    </button>
                </div>

                {/* Preview */}
                <div className="flex justify-center py-6 bg-[var(--color-bg-app)]">
                    <div className="relative">
                        <div className="w-24 h-24 rounded-full overflow-hidden border-4 border-white shadow-lg">
                            <ProfileAvatar src={selectedAvatar} alt={t('avatar_preview_alt')} fallback={
                                <div className="w-full h-full bg-[var(--color-primary)] flex items-center justify-center text-[var(--color-on-primary)] text-3xl font-bold">?</div>
                            } />
                        </div>
                    </div>
                </div>

                {/* Upload Button */}
                <div className="px-4 py-3 border-b border-[var(--color-border)]">
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept={AVATAR_ACCEPT}
                        onChange={handleFileUpload}
                        className="hidden"
                    />
                    <button
                        onClick={() => fileInputRef.current?.click()}
                        disabled={isUploading}
                        className={cn(
                            "w-full py-3 rounded-lg flex items-center justify-center gap-2 font-medium transition-all",
                            "bg-[var(--color-primary-light)] text-[var(--color-primary)]",
                            "hover:bg-[var(--color-primary)] hover:text-[var(--color-on-primary)]",
                            isUploading && "opacity-50 cursor-not-allowed"
                        )}
                    >
                        <Upload size={20} />
                        {isUploading ? (t('uploading') || 'Uploading...') : (t('upload_avatar') || 'Upload Photo')}
                    </button>
                    <button
                        type="button"
                        onClick={() => { cancel(); setShowAdvancedUploader(true); }}
                        className="w-full mt-2 py-2 rounded-lg border border-[var(--color-border)] text-[var(--color-text-main)] text-sm hover:bg-[var(--color-bg-hover)] transition-colors"
                    >
                        {t('crop_avatar') || 'Crop Avatar'}
                    </button>
                    <p className="mt-2 text-xs text-[var(--color-text-muted)]">{t('avatar_quick_hint')}</p>
                </div>

                {error && <p role="alert" className="px-4 py-2 text-sm text-[var(--color-danger)]">{t(error)}</p>}

                {/* Preset Avatars */}
                <div className="p-4 overflow-y-auto max-h-[300px]">
                    <h4 className="text-[var(--color-text-muted)] text-sm mb-3">
                        {t('preset_avatars') || 'Preset Avatars'}
                    </h4>
                    <div className="grid grid-cols-4 gap-3">
                        {PRESET_AVATARS.map((avatar) => (
                            <button
                                key={avatar.id}
                                type="button"
                                aria-label={avatar.name}
                                aria-pressed={selectedAvatar === avatar.path}
                                onClick={() => handlePresetSelect(avatar.path)}
                                className={cn(
                                    "relative aspect-square rounded-lg overflow-hidden border-2 transition-all",
                                    selectedAvatar === avatar.path
                                        ? "border-[var(--color-primary)] ring-2 ring-[var(--color-primary-light)]"
                                        : "border-transparent hover:border-[var(--color-border)]"
                                )}
                            >
                                <img
                                    src={avatar.path}
                                    alt={avatar.name}
                                    className="w-full h-full object-cover"
                                />
                                {selectedAvatar === avatar.path && (
                                    <div className="absolute inset-0 bg-[var(--color-primary)]/20 flex items-center justify-center">
                                        <div className="w-6 h-6 rounded-full bg-[var(--color-primary)] flex items-center justify-center">
                                            <Check size={14} className="text-white" />
                                        </div>
                                    </div>
                                )}
                            </button>
                        ))}
                    </div>
                </div>
            </div>

            {showAdvancedUploader && (
                <AvatarUploadModal
                    isOpen={showAdvancedUploader}
                    onClose={() => setShowAdvancedUploader(false)}
                    currentAvatar={selectedAvatar}
                    onUpload={(base64) => {
                        setSelectedAvatar(base64);
                        setShowAdvancedUploader(false);
                    }}
                />
            )}
        </div>
    );
}
