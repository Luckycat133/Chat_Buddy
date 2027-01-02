import React, { useCallback } from 'react';
import { INITIAL_PERSONAS } from '../../../data/personas';
import { MomentsStateProvider, useMomentsState } from './MomentsState';
import { MomentsActionProvider, useMomentsActions } from './MomentsActions';
import {publiclyVisible} from '../services/localMomentsStore';
import {useLocalMomentsRuntime} from './useLocalMomentsRuntime';


// Facade Hook
// eslint-disable-next-line react-refresh/only-export-components
export const useMoments = () => {
    const state = useMomentsState();
    const actions = useMomentsActions();

    // Selectors / Helpers
    const getAuthor = useCallback((authorId) => {
        if (authorId === 'user-me') {
            return { id: 'user-me', name: 'You', name_zh: '我', avatar: null };
        }
        const cloudActor = state.actorNames?.[authorId];
        if (cloudActor) {
            return {
                id: authorId,
                name: cloudActor.publicName || authorId,
                isCloudActor: true,
            };
        }
        return INITIAL_PERSONAS.find(p => p.id === authorId) || { id: authorId, name: 'Unknown', avatar: null };
    }, [state.actorNames]);

    const getImageApiConfig = useCallback(() => {
        return {
            apiKey: state.imageApiKey || '',
            apiUrl: state.imageApiUrl || ''
        };
    }, [state.imageApiKey, state.imageApiUrl]);

    const getAIAccessibleContent = useCallback((aiId) => {
        const posts=state.cloudMode?[]:(state.posts||[]).filter(publiclyVisible);
        // Get AI's own posts
        const ownPosts = posts.filter(p => p.authorId === aiId).slice(0, 5);
        // Get posts AI has interacted with
        const interactedPosts = posts.filter(p =>
            p.likes.includes(aiId) ||
            p.comments.some(c => c.authorId === aiId)
        ).slice(0, 5);
        // Get recent user posts
        const userPosts = posts.filter(p => p.authorId === 'user-me').slice(0, 3);

        return {
            ownPosts,
            interactedPosts,
            userPosts,
            summary: `${ownPosts.length} own posts, ${interactedPosts.length} interactions, ${userPosts.length} user posts`
        };
    }, [state.posts, state.cloudMode]);

    return {
        ...state,
        ...actions,
        getAuthor,
        getImageApiConfig,
        getAIAccessibleContent,
    };
};

export const MomentsProvider = ({ children }) => {
    return (
        <MomentsStateProvider>
            <InternalMomentsProvider>
                {children}
            </InternalMomentsProvider>
        </MomentsStateProvider>
    );
};

// Internal provider to access state/actions for AI Hook
const InternalMomentsProvider = ({ children }) => {
    const {
        localSnapshot,
        setImageApiKey,
        cloudMode,
        cloudSession,
        cloudGeneration,
    } = useMomentsState();

    return (
        <MomentsActionProvider
            localSnapshot={localSnapshot}
            setImageApiKey={setImageApiKey}
            cloudMode={cloudMode}
            cloudSession={cloudSession}
            cloudGeneration={cloudGeneration}
        >
            {!cloudMode && <MomentsAIOrchestrator />}
            {children}
        </MomentsActionProvider>
    );
};

// Runtime timers belong to the local archive generation. Hosted mode never mounts them.
const MomentsAIOrchestrator=()=>{
    const {localGeneration}=useMomentsState();
    const actions=useMomentsActions();
    useLocalMomentsRuntime(actions,localGeneration);
    return null;
};
