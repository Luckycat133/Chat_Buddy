import React, { createContext, useContext, useCallback } from 'react';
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
import {
    DEFAULT_AUDIENCE_POLICY,
    HEART_REACTION,
    createCloudInteraction,
    createCloudMoment,
    mapCloudMoment,
    newClientInteractionKey,
} from '../services/momentsCloudService';
import {
    addPostReactionInList,
    appendCommentToPostList,
    buildCloudPendingMomentPost,
    buildLocalMomentPost,
    buildMomentComment,
    buildRepostStateUpdate,
    buildStoryEventSuffix,
    incrementShareInPostList,
    removeCommentFromPostList,
    resolveLocalizedPersonaName,
    restorePostLikesInList,
    restorePostReactionInList,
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
    setCloudFeedError = () => {},
    cloudMode = false,
    actorNames = {},
    posts = [],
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

    const createPost = useCallback((content, images = [], video = null, authorId = 'user-me', options = {}) => {
        if (!cloudMode || authorId !== 'user-me') {
            return createPostLocal(content, images, video, authorId, options);
        }

        const placeholder = buildCloudPendingMomentPost(content, images, video, options, preferredLanguage);
        setMomentsData((prev) => ({ ...prev, posts: [placeholder, ...(prev.posts || [])] }));
        setCloudFeedError(null);

        (async () => {
            try {
                const created = await createCloudMoment({
                    content: placeholder.content,
                    audiencePolicy: DEFAULT_AUDIENCE_POLICY,
                    mediaAssets: [],
                });
                const moment = created?.moment || created;
                const mappedPost = mapCloudMoment(moment, new Map(Object.entries(actorNames)));
                if (!mappedPost) throw new Error('Cloud moment response was invalid');

                setMomentsData((prev) => ({
                    ...prev,
                    posts: (prev.posts || []).map((post) => (
                        post.id === placeholder.id ? mappedPost : post
                    )),
                }));
            } catch (error) {
                setMomentsData((prev) => ({
                    ...prev,
                    posts: (prev.posts || []).filter((post) => post.id !== placeholder.id),
                }));
                setCloudFeedError(error?.message || 'Failed to create cloud moment');
            }
        })();

        return placeholder.id;
    }, [actorNames, cloudMode, createPostLocal, preferredLanguage, setCloudFeedError, setMomentsData]);

    const deletePost = useCallback((postId) => {
        setMomentsData((prev) => ({
            ...prev,
            posts: (prev.posts || []).filter((post) => post.id !== postId),
        }));
    }, [setMomentsData]);

    const toggleLike = useCallback((postId, userId = 'user-me') => {
        const targetPost = posts.find((post) => post.id === postId);
        if (cloudMode && userId === 'user-me' && targetPost) {
            const previousLikes = Array.isArray(targetPost.likes) ? targetPost.likes : [];
            const hadLiked = previousLikes.includes(userId);

            setMomentsData((prev) => ({
                ...prev,
                posts: togglePostLikeInList(prev.posts || [], postId, userId),
            }));

            if (hadLiked) return;
            setCloudFeedError(null);
            createCloudInteraction(postId, {
                type: 'reaction',
                content: HEART_REACTION,
                clientIdempotencyKey: newClientInteractionKey(),
            }).catch((error) => {
                setMomentsData((prev) => ({
                    ...prev,
                    posts: restorePostLikesInList(prev.posts || [], postId, previousLikes),
                }));
                setCloudFeedError(error?.message || 'Failed to like cloud moment');
            });
            return;
        }

        setMomentsData((prev) => ({
            ...prev,
            posts: togglePostLikeInList(prev.posts || [], postId, userId),
        }));
    }, [cloudMode, posts, setCloudFeedError, setMomentsData]);

    const addReaction = useCallback((postId, emoji, userId = 'user-me') => {
        const targetPost = posts.find((post) => post.id === postId);
        if (cloudMode && userId === 'user-me' && targetPost) {
            const previousUsers = Array.isArray(targetPost.reactions?.[emoji])
                ? targetPost.reactions[emoji]
                : [];
            if (previousUsers.includes(userId)) return;

            setMomentsData((prev) => ({
                ...prev,
                posts: addPostReactionInList(prev.posts || [], postId, emoji, userId),
            }));
            setCloudFeedError(null);
            createCloudInteraction(postId, {
                type: 'reaction',
                content: emoji,
                clientIdempotencyKey: newClientInteractionKey(),
            }).catch((error) => {
                setMomentsData((prev) => ({
                    ...prev,
                    posts: restorePostReactionInList(prev.posts || [], postId, emoji, previousUsers),
                }));
                setCloudFeedError(error?.message || 'Failed to react to cloud moment');
            });
            return;
        }

        setMomentsData((prev) => ({
            ...prev,
            posts: addPostReactionInList(prev.posts || [], postId, emoji, userId),
        }));
    }, [cloudMode, posts, setCloudFeedError, setMomentsData]);

    const addComment = useCallback((postId, content, authorId = 'user-me', replyTo = null) => {
        const newComment = buildMomentComment(content, authorId, replyTo, preferredLanguage);
        setMomentsData((prev) => ({
            ...prev,
            posts: appendCommentToPostList(prev.posts || [], postId, newComment),
        }));

        if (cloudMode && authorId === 'user-me' && posts.some((post) => post.id === postId)) {
            setCloudFeedError(null);
            createCloudInteraction(postId, {
                type: 'comment',
                content: newComment.content,
                clientIdempotencyKey: newClientInteractionKey(),
            }).catch((error) => {
                setMomentsData((prev) => ({
                    ...prev,
                    posts: removeCommentFromPostList(prev.posts || [], postId, newComment.id),
                }));
                setCloudFeedError(error?.message || 'Failed to comment on cloud moment');
            });
        }

        return newComment;
    }, [cloudMode, posts, preferredLanguage, setCloudFeedError, setMomentsData]);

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

    const value = {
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

    return (
        <MomentsActionContext.Provider value={value}>
            {children}
        </MomentsActionContext.Provider>
    );
};
