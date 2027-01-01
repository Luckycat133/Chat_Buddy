import React, { createContext, useContext, useState, useEffect, useCallback, useLayoutEffect, useRef } from 'react';
import imageStorage from '../../services/storage/ImageStorageService';
import { GLOBAL_BACKGROUND_KEY, CHAT_BACKGROUNDS_KEY, BACKGROUND_CHANGE_EVENT, BACKGROUND_CHANGE_CHANNEL,
    BACKGROUND_CHANGE_SOURCE, withBackgroundMutation, withBackgroundMediaOperation, isInlineBackgroundImage } from '../../services/storage/backgroundAuthority';
import { projectBackground, manualBackground, effectiveBackground, referencedImageIds, isStoredImageId } from './services/backgroundConfig';
import { readBackgroundSettings, emptyBackgroundSettings, commitBackground, commitCustomBackground } from './services/backgroundSettingsStore';

const BackgroundContext = createContext();
const EMPTY_IMAGES = new Map();
const dayNow = () => { const hour = new Date().getHours(); return hour >= 6 && hour < 18; };
const initialView = () => {
    try { return { settings: readBackgroundSettings(), status: 'ready', mediaRevision: 0 }; }
    catch { return { settings: emptyBackgroundSettings(), status: 'error', mediaRevision: 0 }; }
};

// eslint-disable-next-line react-refresh/only-export-components
export const useBackground = () => {
    const context = useContext(BackgroundContext);
    if (!context) throw new Error('useBackground must be used within a BackgroundProvider');
    return context;
};

export const BackgroundProvider = ({ children }) => {
    const [view, setView] = useState(initialView);
    const [isDay, setIsDay] = useState(dayNow);
    const [media, setMedia] = useState({ key: null, images: EMPTY_IMAGES, states: EMPTY_IMAGES });
    const lifetime = useRef({ active: false, generation: 0, authority: 0, refresh: 0 });

    useLayoutEffect(() => {
        const life = lifetime.current;
        life.active = true;
        return () => { life.active = false; life.generation++; life.refresh++; };
    }, []);

    // The ticket can be captured before asynchronous file reading/decoding so
    // even a restore completed before the actual image write fences that work.
    const captureBackgroundAuthority = useCallback(() => {
        const life = lifetime.current;
        const { generation, authority } = life;
        return () => life.active && life.generation === generation && life.authority === authority;
    }, []);

    const refresh = useCallback(async (external = false) => {
        const life = lifetime.current;
        const generation = life.generation, ticket = ++life.refresh;
        if (external) life.authority++;
        const current = () => life.active && life.generation === generation && life.refresh === ticket;
        if (!current()) return;
        // Retire cached bytes before consulting the restored store, even if
        // the new record has exactly the same image ID. Do not show an old
        // global/per-chat config during an external replacement.
        setView(previous => ({ ...previous, mediaRevision: previous.mediaRevision + 1, status: 'loading',
            settings: external ? emptyBackgroundSettings() : previous.settings }));
        try {
            const migration = await imageStorage.migrateFromLocalStorage();
            const settings = await withBackgroundMutation(readBackgroundSettings);
            if (current()) setView(previous => ({ ...previous, settings, status: migration?.ok === false ? 'migration_error' : 'ready' }));
        } catch {
            if (current()) setView(previous => ({ ...previous, settings: emptyBackgroundSettings(), status: 'error' }));
        }
    }, []);

    useEffect(() => {
        let active = true;
        queueMicrotask(() => { if (active) void refresh(); });
        const updated = () => void refresh(true);
        const storageChanged = event => {
            if (event.key == null || [GLOBAL_BACKGROUND_KEY, CHAT_BACKGROUNDS_KEY,
                'background:global-theme', 'background:chat-backgrounds'].includes(event.key)) updated();
        };
        const focus = () => { setIsDay(dayNow()); void refresh(); };
        const visible = () => { if (document.visibilityState === 'visible') focus(); };
        globalThis.addEventListener(BACKGROUND_CHANGE_EVENT, updated);
        globalThis.addEventListener('storage', storageChanged);
        globalThis.addEventListener('focus', focus);
        document.addEventListener('visibilitychange', visible);
        let channel;
        try {
            if (typeof BroadcastChannel === 'function') {
                channel = new BroadcastChannel(BACKGROUND_CHANGE_CHANNEL);
                channel.onmessage = event => { if (event.data?.source !== BACKGROUND_CHANGE_SOURCE) updated(); };
            }
        } catch { /* focus and localStorage event remain available */ }
        const clock = setInterval(() => setIsDay(dayNow()), 60_000);
        return () => {
            active = false;
            clearInterval(clock);
            globalThis.removeEventListener(BACKGROUND_CHANGE_EVENT, updated);
            globalThis.removeEventListener('storage', storageChanged);
            globalThis.removeEventListener('focus', focus);
            document.removeEventListener('visibilitychange', visible);
            channel?.close();
        };
    }, [refresh]);

    // Only configured image IDs belong to this view; detached or failed IDs
    // do not accumulate a permanent cache. Changing a slider does not reload
    // unchanged bytes. Data URLs and explicit URLs are not IndexedDB keys.
    const mediaKey = JSON.stringify([view.mediaRevision, referencedImageIds(view.settings)]);
    useEffect(() => {
        let active = true;
        const [, ids] = JSON.parse(mediaKey);
        if (!ids.length) {
            queueMicrotask(() => { if (active) setMedia({ key: mediaKey, images: EMPTY_IMAGES, states: EMPTY_IMAGES }); });
            return () => { active = false; };
        }
        const load = async () => {
            const images = new Map(), states = new Map();
            try {
                await withBackgroundMediaOperation(async () => {
                    await Promise.all(ids.map(async id => {
                        try {
                            const value = await imageStorage.getImage(id);
                            if (isInlineBackgroundImage(value)) { images.set(id, value); states.set(id, 'ready'); }
                            else states.set(id, value ? 'error' : 'missing');
                        } catch { states.set(id, 'error'); }
                    }));
                });
            } catch { for (const id of ids) states.set(id, 'error'); }
            if (active) setMedia({ key: mediaKey, images, states });
        };
        void load();
        return () => { active = false; };
    }, [mediaKey]);

    const mutate = useCallback(async (options, imageData) => {
        const authoritative = captureBackgroundAuthority();
        const isCurrent = () => authoritative() && (!options.isCurrent || options.isCurrent());
        const request = { ...options, isCurrent };
        const receipt = imageData === undefined ? await commitBackground(request) : await commitCustomBackground(request, imageData);
        if (receipt.status === 'applied' && authoritative()) {
            // The operation has already committed. A modal closing after
            // this receipt cannot undo it. Retire any older pending refresh.
            lifetime.current.refresh++;
            try {
                const settings = readBackgroundSettings();
                setView(previous => ({ ...previous, settings, status: 'ready' }));
            } catch {
                setView(previous => ({ ...previous, settings: receipt.settings, status: 'error' }));
            }
        }
        return receipt;
    }, [captureBackgroundAuthority]);

    const setGlobalTheme = useCallback((config, options = {}) => mutate({ ...options, chatId: null, patch: config, replace: true }), [mutate]);
    const setBackgroundForChat = useCallback((chatId, config, options = {}) => mutate({ ...options, chatId, patch: config, replace: true }), [mutate]);
    const updateBackground = useCallback((chatId, personaId, patch, options = {}) => mutate({ ...options, chatId, personaId, patch }), [mutate]);
    const saveCustomBackground = useCallback((chatId, personaId, imageData, options = {}) => mutate({ ...options, chatId, personaId }, imageData), [mutate]);
    const clearBackgroundForChat = useCallback(chatId => mutate({ chatId, remove: true, patch: {} }), [mutate]);
    const getBackgroundConfiguration = useCallback((chatId, personaId) => projectBackground(manualBackground(view.settings, chatId, personaId)), [view.settings]);
    const getBackgroundForChat = useCallback((chatId, personaId) => effectiveBackground(manualBackground(view.settings, chatId, personaId), isDay), [view.settings, isDay]);
    const reportImageDecodeFailure = useCallback((id, bytes) => setMedia(previous => {
        if (previous.key !== mediaKey || previous.images.get(id) !== bytes) return previous;
        const images = new Map(previous.images), states = new Map(previous.states);
        images.delete(id);
        states.set(id, 'error');
        return { ...previous, images, states };
    }), [mediaKey]);
    const imageUrls = media.key === mediaKey ? media.images : EMPTY_IMAGES;
    const imageStates = media.key === mediaKey ? media.states : EMPTY_IMAGES;
    const imageStatus = value => isStoredImageId(value) ? imageStates.get(value) || 'loading' : 'direct';

    return <BackgroundContext.Provider value={{
        globalTheme: projectBackground(view.settings.globalTheme), chatBackgrounds: view.settings.chatBackgrounds,
        imageUrls, imageStatus, reportImageDecodeFailure, mediaRevision: view.mediaRevision, backgroundStorageStatus: view.status,
        setGlobalTheme, setBackgroundForChat, updateBackground, saveCustomBackground, clearBackgroundForChat,
        getBackgroundConfiguration, getBackgroundForChat, captureBackgroundAuthority, refreshBackgrounds: refresh,
    }}>{children}</BackgroundContext.Provider>;
};
