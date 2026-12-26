import React, { createContext, useContext, useCallback, useMemo, useState } from 'react';

const UserContext = createContext();

// eslint-disable-next-line react-refresh/only-export-components
export const useUser = () => {
    const context = useContext(UserContext);
    if (!context) throw new Error('useUser must be used within a UserProvider');
    return context;
};

const DEFAULT_PROFILE = {
    id: 'user-me',
    nickname: '',
    avatar: null,
    signature: '',
    createdAt: new Date().toISOString()
};

const PROFILE_KEY = 'chat-buddy-user-profile';

function readProfile() {
    const raw = window.localStorage.getItem(PROFILE_KEY);
    if (raw === null) return DEFAULT_PROFILE;
    const profile = JSON.parse(raw);
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
        throw new Error('Invalid local profile');
    }
    return profile;
}

function readProfileState() {
    try {
        return { userProfile: readProfile(), profileReadFailed: false };
    } catch {
        // A fallback for display is not an editable copy of an unread profile.
        return { userProfile: DEFAULT_PROFILE, profileReadFailed: true };
    }
}

export const UserProvider = ({ children }) => {
    const [{ userProfile, profileReadFailed }, publishProfile] = useState(readProfileState);
    const retryProfileRead = useCallback(() => publishProfile(readProfileState()), []);

    // Write once, outside React's state updater. A failed write must not publish
    // a partial profile or cause the editor to navigate away.
    const setUserProfile = useCallback((value) => {
        try {
            const next = typeof value === 'function' ? value(readProfile()) : value;
            window.localStorage.setItem(PROFILE_KEY, JSON.stringify(next));
            publishProfile({ userProfile: next, profileReadFailed: false });
            return true;
        } catch {
            return false;
        }
    }, []);

    const updateProfileDetails = useCallback((nickname, signature, opened) => {
        const normalized = nickname.trim().slice(0, 20);
        if (!normalized) return false;
        // Merge only edits made in this form, not a stale copy of the other field.
        const changes = {};
        if (!opened || (nickname !== opened.nickname && normalized !== opened.nickname)) {
            changes.nickname = normalized;
        }
        if (!opened || signature !== opened.signature) changes.signature = signature.slice(0, 100);
        if (!Object.keys(changes).length) {
            const current = readProfileState();
            if (current.profileReadFailed) return false;
            publishProfile(current);
            return true;
        }
        return setUserProfile(prev => ({ ...prev, ...changes }));
    }, [setUserProfile]);

    // Update nickname
    const updateNickname = useCallback((nickname) => {
        const normalized = nickname.trim().slice(0, 20);
        if (!normalized) return false;

        setUserProfile(prev => ({
            ...prev,
            nickname: normalized // Max 20 chars
        }));
        return true;
    }, [setUserProfile]);

    // Update avatar (path or base64 data URL)
    const updateAvatar = useCallback((avatar) => {
        setUserProfile(prev => ({
            ...prev,
            avatar
        }));
    }, [setUserProfile]);

    // Update signature/status
    const updateSignature = useCallback((signature) => {
        setUserProfile(prev => ({
            ...prev,
            signature: signature.slice(0, 100) // Max 100 chars
        }));
    }, [setUserProfile]);

    // Reset profile to defaults
    const resetProfile = useCallback(() => {
        setUserProfile({
            ...DEFAULT_PROFILE,
            createdAt: new Date().toISOString()
        });
    }, [setUserProfile]);

    // Get display name (nickname or default)
    const getDisplayName = useCallback((language = 'en') => {
        if (userProfile.nickname) return userProfile.nickname;
        return language === 'zh' ? '你' : 'You';
    }, [userProfile.nickname]);

    const value = useMemo(() => ({
        userProfile,
        profileReadFailed,
        retryProfileRead,
        updateProfileDetails,
        updateNickname,
        updateAvatar,
        updateSignature,
        resetProfile,
        getDisplayName
    }), [userProfile, profileReadFailed, retryProfileRead, updateProfileDetails, updateNickname, updateAvatar, updateSignature, resetProfile, getDisplayName]);

    return (
        <UserContext.Provider value={value}>
            {children}
        </UserContext.Provider>
    );
};
