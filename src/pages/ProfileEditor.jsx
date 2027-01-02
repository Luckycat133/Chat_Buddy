import React, { useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft, Camera, User, Edit2 } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import { useUser } from '../context/UserContext';
import AvatarSelector from '../components/AvatarSelector';
import ProfileAvatar from '../components/ProfileAvatar';
import { cn } from '../utils/cn';

export default function ProfileEditor() {
    const navigate = useNavigate();
    const { t, language } = useLanguage();
    const { profileSnapshot, retryProfileRead, saveProfile } = useUser();
    const [opened, setOpened] = useState(profileSnapshot);
    const [nickname, setNickname] = useState(profileSnapshot?.view.nickname || '');
    const [signature, setSignature] = useState(profileSnapshot?.view.signature || '');
    const [avatar, setAvatar] = useState(profileSnapshot?.view.avatar ?? null);
    const [showAvatarSelector, setShowAvatarSelector] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [saveError, setSaveError] = useState(null);
    const [nicknameError, setNicknameError] = useState('');
    const active = useRef(false);
    const saving = useRef(false);
    const saveController = useRef(null);
    useLayoutEffect(() => {
        active.current = true;
        return () => { active.current = false; saveController.current?.abort(); };
    }, []);
    const leave = () => { active.current = false; saveController.current?.abort(); navigate('/profile', { replace: true }); };
    const reload = () => {
        const latest = retryProfileRead();
        if (!latest) { setSaveError('profile_read_failed'); return; }
        setOpened(latest);
        setNickname(latest.view.nickname);
        setSignature(latest.view.signature);
        setAvatar(latest.view.avatar);
        setNicknameError('');
        setSaveError(null);
    };

    if (!opened) return (
        <div className="flex-1 p-4 bg-[var(--color-bg-app)]">
            <p role="alert" className="mb-4 text-[var(--color-text-main)]">{t('profile_read_failed')}</p>
            <button type="button" onClick={reload} className="py-2 mr-6 text-[var(--color-primary)]">{t('profile_read_again')}</button>
            <button type="button" onClick={leave} className="py-2 text-[var(--color-text-muted)]">{t('cancel')}</button>
        </div>
    );

    const handleSave = async () => {
        if (saving.current) return;
        const normalizedNickname = nickname.trim().slice(0, 20);
        if (!normalizedNickname) { setNicknameError(t('nickname_required')); return; }
        const changes = {};
        if (nickname !== opened.view.nickname && normalizedNickname !== opened.view.nickname) changes.nickname = normalizedNickname;
        if (signature !== opened.view.signature) changes.signature = signature.slice(0, 100);
        if (avatar !== opened.view.avatar) changes.avatar = avatar;
        saving.current = true;
        setIsSaving(true);
        setSaveError(null);
        const controller = new AbortController();
        saveController.current = controller;
        const receipt = await saveProfile(opened, changes, () => active.current, controller.signal);
        if (saveController.current === controller) saveController.current = null;
        if (!active.current) return;
        saving.current = false;
        setIsSaving(false);
        if (!receipt.ok) { setSaveError(receipt.error); return; }
        leave();
    };
    const displayName = nickname.trim() || (language === 'zh' ? '你' : 'You');
    return (
        <div className="flex-1 h-full bg-[var(--color-bg-app)] overflow-y-auto">
            {/* Header */}
            <div className="bg-[var(--color-bg-white)] sticky top-0 z-10 flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                <button onClick={leave} className="flex items-center text-[var(--color-primary)]">
                    <ChevronLeft size={24} />
                    <span>{t('cancel') || 'Cancel'}</span>
                </button>
                <h1 className="font-medium text-[17px]">{t('edit_profile') || 'Edit Profile'}</h1>
                <button
                    onClick={handleSave}
                    disabled={isSaving}
                    className={cn(
                        "text-[var(--color-primary)] font-medium",
                        isSaving && "opacity-50"
                    )}
                >
                    {t('save') || 'Save'}
                </button>
            </div>

            {saveError && (
                <p role="alert" className="px-4 py-2 text-sm text-red-500">
                    {t(saveError)}
                </p>
            )}
            {(saveError === 'profile_conflict' || saveError === 'profile_read_failed') && (
                <button type="button" disabled={isSaving} onClick={reload} className="px-4 py-2 text-[var(--color-primary)]">
                    {t('profile_reload_discard')}
                </button>
            )}

            <p className="px-4 pt-3 text-xs text-[var(--color-text-muted)]">{t('local_profile_scope')}</p>

            {/* Avatar Section */}
            <div className="bg-[var(--color-bg-white)] mt-2 py-6">
                <div className="flex flex-col items-center">
                    <button
                        type="button"
                        disabled={isSaving}
                        aria-label={t('avatar')}
                        onClick={() => setShowAvatarSelector(true)}
                        className="relative group"
                    >
                        <div className="w-24 h-24 rounded-full overflow-hidden border-4 border-white shadow-lg">
                            <ProfileAvatar src={avatar} alt={t('avatar')} fallback={
                                <div className="w-full h-full bg-[var(--color-primary)] flex items-center justify-center text-[var(--color-on-primary)] text-3xl font-bold">
                                    {displayName.charAt(0).toUpperCase()}
                                </div>
                            } />
                        </div>
                        <div className="absolute inset-0 rounded-full bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                            <Camera size={28} className="text-white" />
                        </div>
                    </button>
                    <span className="mt-2 text-[var(--color-text-muted)] text-sm">
                        {t('avatar') || 'Avatar'} · {t('profile_avatar_draft')}
                    </span>
                </div>
            </div>

            {/* Nickname Section */}
            <div className="bg-[var(--color-bg-white)] mt-2">
                <div className="px-4 py-3 border-b border-[var(--color-border-light)]">
                    <label htmlFor="local-profile-nickname" className="block text-[var(--color-text-muted)] text-sm mb-2">
                        {t('nickname') || 'Nickname'}
                    </label>
                    <div className="flex items-center gap-3">
                        <User size={20} className="text-[var(--color-text-muted)]" />
                        <input
                            id="local-profile-nickname"
                            type="text"
                            value={nickname}
                            disabled={isSaving}
                            onChange={(e) => {
                                setNickname(e.target.value);
                                if (e.target.value.trim()) setNicknameError('');
                            }}
                            placeholder={t('nickname_placeholder') || 'Enter your nickname'}
                            maxLength={20}
                            className="flex-1 py-2 text-[16px] bg-transparent outline-none placeholder:text-[var(--color-text-light)]"
                        />
                        <span className="text-[var(--color-text-light)] text-sm">
                            {nickname.length}/20
                        </span>
                    </div>
                    {nicknameError && (
                        <p className="text-sm text-red-500 mt-2">{nicknameError}</p>
                    )}
                </div>
            </div>

            {/* Signature Section */}
            <div className="bg-[var(--color-bg-white)] mt-2">
                <div className="px-4 py-3">
                    <label htmlFor="local-profile-signature" className="block text-[var(--color-text-muted)] text-sm mb-2">
                        {t('signature') || 'Signature / Status'}
                    </label>
                    <div className="flex items-start gap-3">
                        <Edit2 size={20} className="text-[var(--color-text-muted)] mt-2" />
                        <div className="flex-1">
                            <textarea
                                id="local-profile-signature"
                                value={signature}
                                disabled={isSaving}
                                onChange={(e) => setSignature(e.target.value)}
                                placeholder={t('signature_placeholder') || 'Say something about yourself...'}
                                maxLength={100}
                                rows={3}
                                className="w-full py-2 text-[16px] bg-transparent outline-none resize-none placeholder:text-[var(--color-text-light)]"
                            />
                            <div className="text-right text-[var(--color-text-light)] text-sm">
                                {signature.length}/100
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* User ID (Read Only) */}
            <div className="bg-[var(--color-bg-white)] mt-2">
                <div className="px-4 py-3 flex items-center justify-between">
                    <span className="text-[var(--color-text-muted)]">{t('user_id') || 'User ID'}</span>
                    <span className="text-[var(--color-text-main)]">{opened.view.id}</span>
                </div>
            </div>

            {/* Avatar Selector Modal */}
            {showAvatarSelector && (
                <AvatarSelector
                    isOpen={showAvatarSelector}
                    onClose={() => setShowAvatarSelector(false)}
                    currentAvatar={avatar}
                    onSelect={setAvatar}
                />
            )}
        </div>
    );
}
