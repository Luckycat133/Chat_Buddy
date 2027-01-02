import React, { createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {DEFAULT_MOMENTS_DATA,MOMENTS_EVENT,MOMENTS_CHANNEL,readMomentsSnapshot,receiveMomentsChange,receiveMomentsStorage,mutateMoments,changed,unchanged,success,draftGuard,withoutLegacyMomentCredential} from '../services/localMomentsStore';
import { cloudEnabled, loadTokens } from '../../../api/cloud-adapter';
import { useCloudAccountScope } from '../../chat/hooks/useCloudConversationScope';
import { createCloudMomentsSession } from './cloudMomentsSession';

const MomentsStateContext = createContext();
const noLocalWrite = () => {};

// eslint-disable-next-line react-refresh/only-export-components
export const useMomentsState = () => {
    const context = useContext(MomentsStateContext);
    if (!context) throw new Error('useMomentsState must be used within a MomentsProvider');
    return context;
};

export const MomentsStateProvider = ({ children }) => {
    const cloudMode = cloudEnabled();
    const [localSnapshot,setLocalSnapshot]=useState(()=>cloudMode?null:readMomentsSnapshot());
    const [imageKey,setImageKey]=useState(null);
    const refreshLocalMoments=useCallback(()=>setLocalSnapshot(readMomentsSnapshot()),[]);
    useEffect(()=>{
        if(cloudMode)return undefined;
        const storage=e=>{if(receiveMomentsStorage(e))refreshLocalMoments();};
        const visible=()=>{if(!document.hidden)refreshLocalMoments();};
        globalThis.addEventListener(MOMENTS_EVENT,refreshLocalMoments);
        globalThis.addEventListener('storage',storage);
        globalThis.addEventListener('focus',refreshLocalMoments);
        document.addEventListener('visibilitychange',visible);
        let channel;
        try{if(typeof BroadcastChannel==='function'){
            channel=new BroadcastChannel(MOMENTS_CHANNEL);
            channel.onmessage=e=>{if(receiveMomentsChange(e.data))refreshLocalMoments();};
        }}catch{/* storage/focus remain */}
        let cancelled=false;queueMicrotask(()=>{if(!cancelled)refreshLocalMoments();});
        return ()=>{
            cancelled=true;
            globalThis.removeEventListener(MOMENTS_EVENT,refreshLocalMoments);
            globalThis.removeEventListener('storage',storage);
            globalThis.removeEventListener('focus',refreshLocalMoments);
            document.removeEventListener('visibilitychange',visible);
            channel?.close();
        };
    },[cloudMode,refreshLocalMoments]);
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

    // Keep the legacy key cleanup, but it may not overwrite a restore,
    // unreadable archive or another tab's newer record.
    useEffect(() => {
        if (cloudMode || !localSnapshot?.record || !Object.hasOwn(localSnapshot.record, 'imageApiKey')) return;
        void mutateMoments(localSnapshot,({record})=>{
            if(!Object.hasOwn(record,'imageApiKey'))return unchanged(record,success());
            return changed(withoutLegacyMomentCredential(record));
        });
    }, [cloudMode,localSnapshot]);

    const localGeneration=localSnapshot?.epoch??0;
    const setImageApiKey=useCallback(key=>setImageKey({epoch:localGeneration,key}),[localGeneration]);
    const momentsData=cloudMode?{...DEFAULT_MOMENTS_DATA,posts:cloud.posts,draft:cloud.draft}:localSnapshot?.view??DEFAULT_MOMENTS_DATA;
    const value = {
        momentsData, localSnapshot, localGeneration, localDraftGuard:cloudMode?null:draftGuard(localSnapshot),
        localReadFailed:!cloudMode&&!localSnapshot?.record, localRetained:!cloudMode&&Boolean(localSnapshot?.retained),
        refreshLocalMoments,
        posts: momentsData.posts || [], lastAIPostTime: momentsData.lastAIPostTime || {},
        imageApiKey:cloudMode||imageKey?.epoch!==localGeneration?'':imageKey.key, setImageApiKey: cloudMode ? noLocalWrite : setImageApiKey,
        imageApiUrl: momentsData.imageApiUrl, draft: momentsData.draft || null, lastStoryEventDate: momentsData.lastStoryEventDate || null,
        cloudMode, cloudScope: scope, cloudSession, cloudGeneration: cloud.generation, cloudViewKey: cloudMode ? JSON.stringify([scope, cloud.generation]) : JSON.stringify(['local',localGeneration]),
        actorNames: cloudMode ? cloud.actorNames : {}, cloudFeedCursor: cloudMode ? cloud.cloudFeedCursor : null,
        cloudFeedLoading: cloudMode && cloud.cloudFeedLoading, cloudFeedError: cloudMode ? cloud.cloudFeedError : null,
        cloudReady: cloudMode && cloud.cloudReady, cloudMutating: cloudMode && cloud.cloudMutating,
        cloudNeedsRefresh: cloudMode && cloud.cloudNeedsRefresh,
        refreshMoments: cloudSession.refresh, loadMoreMoments: cloudSession.loadMore,
    };
    return <MomentsStateContext.Provider value={value}>{children}</MomentsStateContext.Provider>;
};
