import React, { createContext, useContext, useCallback, useEffect, useMemo, useState } from 'react';
import { profileView, readProfileSnapshot, saveProfilePatch, resetSavedProfile } from '../services/storage/profileStore';
import {
    PROFILE_KEY, PROFILE_CHANGE_EVENT, PROFILE_CHANGE_CHANNEL, receiveProfileChange,
} from '../services/storage/profileAuthority';

const UserContext = createContext();
// eslint-disable-next-line react-refresh/only-export-components
export const useOptionalUser = () => useContext(UserContext);

// eslint-disable-next-line react-refresh/only-export-components
export const useUser = () => {
    const context = useOptionalUser();
    if (!context) throw new Error('useUser must be used within a UserProvider');
    return context;
};

function readState() {
    try { return { snapshot: readProfileSnapshot(), profileReadFailed: false }; }
    catch { return { snapshot: null, profileReadFailed: true }; }
}
const EMPTY_PROFILE = profileView(null);

export const UserProvider = ({ children }) => {
    const [{ snapshot, profileReadFailed }, publishProfile] = useState(readState);
    const userProfile = snapshot?.view || EMPTY_PROFILE;
    const retryProfileRead = useCallback(() => {
        const result = readState();
        publishProfile(result);
        return result.snapshot;
    }, []);

    useEffect(() => {
        const refresh = () => retryProfileRead();
        const storageChanged = event => { if (event.key === PROFILE_KEY || event.key === null) refresh(); };
        const visible = () => { if (!document.hidden) refresh(); };
        globalThis.addEventListener(PROFILE_CHANGE_EVENT, refresh);
        globalThis.addEventListener('storage', storageChanged);
        globalThis.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', visible);
        let channel;
        try {
            if (typeof BroadcastChannel === 'function') {
                channel = new BroadcastChannel(PROFILE_CHANGE_CHANNEL);
                channel.onmessage = event => { if (receiveProfileChange(event.data)) refresh(); };
            }
        } catch { /* native storage events and focus refresh still work */ }
        return () => {
            globalThis.removeEventListener(PROFILE_CHANGE_EVENT, refresh);
            globalThis.removeEventListener('storage', storageChanged);
            globalThis.removeEventListener('focus', refresh);
            document.removeEventListener('visibilitychange', visible);
            channel?.close();
        };
    }, [retryProfileRead]);

    const saveProfile = useCallback((opened, changes, isCurrent, signal) => saveProfilePatch(opened, changes, isCurrent, signal), []);
    // Legacy convenience methods still operate on the same profile record;
    // callers now get a real asynchronous write receipt instead of optimism.
    const updateFields = useCallback(async (changes) => {
        try { return (await saveProfilePatch(readProfileSnapshot(), changes)).ok; }
        catch { return false; }
    }, []);
    const updateProfileDetails = useCallback(async (nickname, signature, opened) => {
        if (typeof nickname !== 'string' || !nickname.trim() || typeof signature !== 'string') return false;
        let current;
        try { current = readProfileSnapshot(); } catch { return false; }
        const normalized = nickname.trim().slice(0, 20);
        const changes = {};
        if (!opened || (nickname !== opened.nickname && normalized !== opened.nickname)) {
            if (opened && current.view.nickname !== opened.nickname && current.view.nickname !== normalized) return false;
            changes.nickname = normalized;
        }
        if (!opened || signature !== opened.signature) {
            if (opened && current.view.signature !== opened.signature && current.view.signature !== signature) return false;
            changes.signature = signature.slice(0, 100);
        }
        return (await saveProfilePatch(current, changes)).ok;
    }, []);
    const updateNickname = useCallback(nickname => typeof nickname === 'string' && nickname.trim()
        ? updateFields({ nickname: nickname.trim().slice(0, 20) }) : Promise.resolve(false), [updateFields]);
    const updateAvatar = useCallback(avatar => updateFields({ avatar }), [updateFields]);
    const updateSignature = useCallback(signature => typeof signature === 'string'
        ? updateFields({ signature: signature.slice(0, 100) }) : Promise.resolve(false), [updateFields]);
    const resetProfile = useCallback(() => resetSavedProfile(), []);
    const getDisplayName = useCallback((language = 'en') => userProfile.nickname || (language === 'zh' ? '你' : 'You'), [userProfile.nickname]);

    const value = useMemo(() => ({
        userProfile, profileSnapshot: snapshot, profileReadFailed, retryProfileRead, saveProfile,
        updateProfileDetails, updateNickname, updateAvatar, updateSignature, resetProfile, getDisplayName,
    }), [userProfile, snapshot, profileReadFailed, retryProfileRead, saveProfile, updateProfileDetails, updateNickname, updateAvatar, updateSignature, resetProfile, getDisplayName]);
    return <UserContext.Provider value={value}>{children}</UserContext.Provider>;
};
