import React, { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useLocalStorage } from '../../../hooks/useLocalStorage';
import { cloudEnabled, loadTokens } from '../../../api/cloud-adapter';
import { useCloudAccountScope } from '../../chat/hooks/useCloudConversationScope';
import { createCloudMomentsSession } from './cloudMomentsSession';

const MomentsStateContext = createContext();
const DEFAULT_MOMENTS_DATA = { posts: [], lastAIPostTime: {}, imageApiUrl: '', draft: null, lastStoryEventDate: null };
const noLocalWrite = () => {};

// eslint-disable-next-line react-refresh/only-export-components
export const useMomentsState = () => {
    const context = useContext(MomentsStateContext);
    if (!context) throw new Error('useMomentsState must be used within a MomentsProvider');
    return context;
};

export const MomentsStateProvider = ({ children }) => {
    const [storedMoments, setLocalMoments] = useLocalStorage('chat-buddy-moments', DEFAULT_MOMENTS_DATA);
    const [imageApiKey, setImageApiKey] = useState('');
    const cloudMode = cloudEnabled();
    const accountScope = useCloudAccountScope();
    const scope = cloudMode ? accountScope : null;
    const viewerId = scope ? loadTokens().actorId : null;
    const cloudSession = useMemo(() => createCloudMomentsSession(scope, viewerId), [scope, viewerId]);
    const cloud = useSyncExternalStore(cloudSession.subscribe, cloudSession.getSnapshot, cloudSession.getSnapshot);

    useLayoutEffect(() => {
        if (!cloudMode) return undefined;
        cloudSession.connect();
        return () => cloudSession.disconnect();
    }, [cloudMode, cloudSession]);
    useEffect(() => {
        if (!cloudMode || !scope) return undefined;
        let cancelled = false;
        queueMicrotask(() => { if (!cancelled) void cloudSession.start(); });
        return () => { cancelled = true; };
    }, [cloudMode, scope, cloudSession]);

    // Legacy local credentials are still removed in local mode. Hosted mode
    // never rewrites or adopts the compatibility store, including old cloud
    // rows from versions that mistakenly persisted them there.
    useEffect(() => {
        if (cloudMode || !storedMoments || !Object.hasOwn(storedMoments, 'imageApiKey')) return;
        setLocalMoments(({ imageApiKey: _legacyKey, ...rest }) => rest);
    }, [cloudMode, storedMoments, setLocalMoments]);

    const local = useMemo(() => ({ ...DEFAULT_MOMENTS_DATA, ...storedMoments, posts: (Array.isArray(storedMoments?.posts) ? storedMoments.posts : []).filter(post => post && !post.cloud) }), [storedMoments]);
    const momentsData = cloudMode ? { ...DEFAULT_MOMENTS_DATA, posts: cloud.posts, draft: cloud.draft } : local;
    const value = {
        momentsData, setMomentsData: cloudMode ? noLocalWrite : setLocalMoments,
        posts: momentsData.posts || [], lastAIPostTime: momentsData.lastAIPostTime || {},
        imageApiKey: cloudMode ? '' : imageApiKey, setImageApiKey: cloudMode ? noLocalWrite : setImageApiKey,
        imageApiUrl: momentsData.imageApiUrl, draft: momentsData.draft || null, lastStoryEventDate: momentsData.lastStoryEventDate || null,
        cloudMode, cloudScope: scope, cloudSession, cloudGeneration: cloud.generation, cloudViewKey: cloudMode ? JSON.stringify([scope, cloud.generation]) : 'local',
        actorNames: cloudMode ? cloud.actorNames : {}, cloudFeedCursor: cloudMode ? cloud.cloudFeedCursor : null,
        cloudFeedLoading: cloudMode && cloud.cloudFeedLoading, cloudFeedError: cloudMode ? cloud.cloudFeedError : null,
        cloudReady: cloudMode && cloud.cloudReady, cloudMutating: cloudMode && cloud.cloudMutating,
        cloudNeedsRefresh: cloudMode && cloud.cloudNeedsRefresh,
        refreshMoments: cloudSession.refresh, loadMoreMoments: cloudSession.loadMore,
    };
    return <MomentsStateContext.Provider value={value}>{children}</MomentsStateContext.Provider>;
};
