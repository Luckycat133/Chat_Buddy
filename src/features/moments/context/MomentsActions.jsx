import React, { createContext, useContext, useCallback, useMemo } from 'react';
import { INITIAL_PERSONAS } from '../../../data/personas';
import { useLanguage } from '../../../context/LanguageContext';
import {
    callMomentsAI,
    getTimeContext,
    getRandomLocation,
    evaluateInterestMatch,
} from '../services/momentsService';
import {
    buildCommentSuggestions,
    buildFallbackMomentComment,
    buildFallbackMomentPost,
    buildLocalMomentFeedback,
    buildMomentWritingAssistPrompt,
    createLocalWritingAssist,
    parseMomentAssistResponse,
} from '../services/momentsContentService';
import { HEART_REACTION } from '../services/momentsCloudService';
import {
    addPostReactionInList,
    appendCommentToPostList,
    buildLocalMomentPost,
    buildMomentComment,
    buildRepostStateUpdate,
    buildStoryEventSuffix,
    incrementShareInPostList,
    removeCommentFromPostList,
    resolveLocalizedPersonaName,
    togglePostLikeInList,
} from '../services/momentsPostBuilder';

const MomentsActionContext = createContext();

// eslint-disable-next-line react-refresh/only-export-components
export const useMomentsActions = () => {
    const context = useContext(MomentsActionContext);
    if (!context) throw new Error('useMomentsActions must be used within a MomentsProvider');
    return context;
};

export const MomentsActionProvider = ({
    children,
    setMomentsData,
    setImageApiKey,
    cloudMode = false,
    cloudSession,
    cloudGeneration,
}) => {
    const { language, resolvedAiLanguage } = useLanguage();
    const preferredLanguage = resolvedAiLanguage || language || 'zh';

    const getLocalizedName = useCallback(
        (authorId, targetLanguage = preferredLanguage) =>
            resolveLocalizedPersonaName(INITIAL_PERSONAS, authorId, targetLanguage),
        [preferredLanguage]
    );

    const createPostLocal = useCallback((content, images = [], video = null, authorId = 'user-me', options = {}) => {
        const newPost = buildLocalMomentPost(content, images, video, authorId, options, preferredLanguage);
        setMomentsData((prev) => ({
            ...prev,
            posts: [newPost, ...(prev.posts || [])],
        }));
        return newPost.id;
    }, [preferredLanguage, setMomentsData]);

    const createPost = createPostLocal;

    const deletePost = useCallback((postId) => {
        setMomentsData(prev => ({ ...prev, posts: (prev.posts || []).filter(post => post.id !== postId) }));
    }, [setMomentsData]);

    const toggleLike = useCallback((postId, userId = 'user-me') => {
        setMomentsData(prev => ({ ...prev, posts: togglePostLikeInList(prev.posts || [], postId, userId) }));
    }, [setMomentsData]);

    const addReaction = useCallback((postId, emoji, userId = 'user-me') => {
        setMomentsData(prev => ({ ...prev, posts: addPostReactionInList(prev.posts || [], postId, emoji, userId) }));
    }, [setMomentsData]);

    const addComment = useCallback((postId, content, authorId = 'user-me', replyTo = null) => {
        const newComment = buildMomentComment(content, authorId, replyTo, preferredLanguage);
        setMomentsData(prev => ({ ...prev, posts: appendCommentToPostList(prev.posts || [], postId, newComment) }));
        return newComment;
    }, [preferredLanguage, setMomentsData]);

    const deleteComment = useCallback((postId, commentId) => {
        setMomentsData((prev) => ({
            ...prev,
            posts: removeCommentFromPostList(prev.posts || [], postId, commentId),
        }));
    }, [setMomentsData]);

    const incrementShare = useCallback((postId, meta = {}) => {
        setMomentsData((prev) => ({
            ...prev,
            posts: incrementShareInPostList(prev.posts || [], postId, meta),
        }));
    }, [setMomentsData]);

    const repostPost = useCallback((postId, note = '', authorId = 'user-me') => {
        let repostedPostId = null;
        setMomentsData((prev) => {
            const outcome = buildRepostStateUpdate({
                posts: prev.posts || [],
                postId,
                note,
                authorId,
                preferredLanguage,
                getLocalizedName,
            });
            if (!outcome.posts) return prev;
            repostedPostId = outcome.repostId;
            return { ...prev, posts: outcome.posts };
        });
        return repostedPostId;
    }, [getLocalizedName, preferredLanguage, setMomentsData]);

    const setImageApiConfig = useCallback((apiKey, apiUrl) => {
        setImageApiKey(typeof apiKey === 'string' ? apiKey : '');
        setMomentsData((prev) => ({ ...prev, imageApiUrl: apiUrl }));
    }, [setImageApiKey, setMomentsData]);

    const saveDraft = useCallback((draft) => {
        setMomentsData((prev) => ({ ...prev, draft }));
    }, [setMomentsData]);

    const clearDraft = useCallback(() => {
        setMomentsData((prev) => ({ ...prev, draft: null }));
    }, [setMomentsData]);

    const generateWritingAssist = useCallback(async ({ content = '', location = '' } = {}) => {
        const fallback = createLocalWritingAssist({ content, language: preferredLanguage, location });
        if (!content.trim()) return fallback;

        const response = await callMomentsAI([
            { role: 'system', content: buildMomentWritingAssistPrompt(preferredLanguage) },
            { role: 'user', content: `Draft:\n${content}\n\nLocation: ${location || 'N/A'}` },
        ], 260);
        return parseMomentAssistResponse(response, preferredLanguage, fallback);
    }, [preferredLanguage]);

    const generateAIFeedback = useCallback(async (postId, aiId = null, postsSnapshot = []) => {
        const targetPost = postsSnapshot.find((post) => post.id === postId);
        if (!targetPost) return null;

        const postLanguage = targetPost.language || preferredLanguage;
        const persona = aiId
            ? INITIAL_PERSONAS.find((item) => item.id === aiId)
            : INITIAL_PERSONAS.find((item) => evaluateInterestMatch(targetPost.content, item.interests))
                || INITIAL_PERSONAS[0];

        const fallback = buildLocalMomentFeedback(targetPost, postLanguage);
        const normalizedFeedback = {
            ...fallback,
            authorId: persona?.id || 'ai-1',
            authorName: getLocalizedName(persona?.id, postLanguage),
            generatedAt: new Date().toISOString(),
        };

        setMomentsData((prev) => ({
            ...prev,
            posts: (prev.posts || []).map((post) => (
                post.id === postId ? { ...post, aiFeedback: normalizedFeedback } : post
            )),
        }));
        return normalizedFeedback;
    }, [getLocalizedName, preferredLanguage, setMomentsData]);

    const recordLocalPersonaMoment = useCallback((aiId, content, location) => {
        createPost(content, [], null, aiId, { location, language: preferredLanguage });
        setMomentsData((prev) => ({
            ...prev,
            lastAIPostTime: { ...prev.lastAIPostTime, [aiId]: Date.now() },
        }));
    }, [createPost, preferredLanguage, setMomentsData]);

    const generateDynamicAIPost = useCallback(async (aiId, _options = {}) => {
        const persona = INITIAL_PERSONAS.find((item) => item.id === aiId);
        if (!persona) return false;

        const location = getRandomLocation(aiId, preferredLanguage);
        const fallbackPost = buildFallbackMomentPost({
            persona,
            language: preferredLanguage,
            timeContext: getTimeContext(),
            location,
        });
        recordLocalPersonaMoment(aiId, fallbackPost, location);
        return true;
    }, [preferredLanguage, recordLocalPersonaMoment]);

    const generateAIComment = useCallback(async (postId, aiId, replyToComment = null, postsSnapshot = []) => {
        const post = postsSnapshot.find((item) => item.id === postId);
        const persona = INITIAL_PERSONAS.find((item) => item.id === aiId);
        if (!post || !persona) return null;

        const postLanguage = post.language || preferredLanguage;
        const fallbackComment = buildFallbackMomentComment({
            persona,
            language: postLanguage,
            postAuthorName: getLocalizedName(post.authorId, postLanguage),
            postContent: post.content,
            replyToComment,
        });

        const replyData = replyToComment
            ? {
                commentId: replyToComment.commentId,
                authorId: replyToComment.authorId,
                authorName: replyToComment.authorName,
            }
            : null;
        addComment(postId, fallbackComment, aiId, replyData);
        return fallbackComment;
    }, [addComment, getLocalizedName, preferredLanguage]);

    const generateStoryPost = useCallback(async (aiId, eventType, eventName) => {
        const persona = INITIAL_PERSONAS.find((item) => item.id === aiId);
        if (!persona) return false;

        const location = getRandomLocation(aiId, preferredLanguage);
        const fallbackPost = buildFallbackMomentPost({
            persona,
            language: preferredLanguage,
            timeContext: getTimeContext(),
            location,
        });
        const suffix = buildStoryEventSuffix(eventType, eventName, preferredLanguage);
        recordLocalPersonaMoment(aiId, `${fallbackPost} ${suffix}`, location);
        return true;
    }, [preferredLanguage, recordLocalPersonaMoment]);

    const local = {
        createPost,
        deletePost,
        toggleLike,
        addReaction,
        addComment,
        deleteComment,
        incrementShare,
        repostPost,
        setImageApiConfig,
        saveDraft,
        clearDraft,
        generateWritingAssist,
        generateAIFeedback,
        generateDynamicAIPost,
        generateAIComment,
        generateStoryPost,
        buildCommentSuggestions,
    };

    // Hosted actions never fall through to the legacy feed, even when the
    // caller is a template persona or an unsupported local-only control.
    const hosted = useMemo(() => {
        if (!cloudMode) return null;
        const unsupported = () => cloudSession.unsupported(cloudGeneration, 'This action is not available for cloud moments');
        return {
        createPost: (content, images = [], video = null, authorId = 'user-me', options = {}) =>
            cloudSession.createPost(cloudGeneration, content, images, video, authorId, { ...options, language: options.language || preferredLanguage }),
        deletePost: postId => cloudSession.remove(cloudGeneration, postId),
        toggleLike: (postId, userId = 'user-me') => cloudSession.reaction(cloudGeneration, postId, HEART_REACTION, userId),
        addReaction: (postId, emoji, userId = 'user-me') => cloudSession.reaction(cloudGeneration, postId, emoji, userId),
        addComment: (postId, content, authorId = 'user-me', replyTo = null) =>
            cloudSession.comment(cloudGeneration, postId, content, authorId, replyTo, preferredLanguage),
        deleteComment: unsupported, incrementShare: unsupported, repostPost: unsupported, setImageApiConfig: unsupported,
        saveDraft: draft => cloudSession.saveDraft(cloudGeneration, draft),
        clearDraft: () => cloudSession.clearDraft(cloudGeneration),
        generateWritingAssist: async ({ content = '', location = '' } = {}) => createLocalWritingAssist({ content, language: preferredLanguage, location }),
        generateAIFeedback: async () => null, generateDynamicAIPost: async () => false,
        generateAIComment: async () => null, generateStoryPost: async () => false, buildCommentSuggestions,
        };
    }, [cloudMode, cloudSession, cloudGeneration, preferredLanguage]);

    return (
        <MomentsActionContext.Provider value={cloudMode ? hosted : local}>
            {children}
        </MomentsActionContext.Provider>
    );
};
