import { detectMomentLanguage, sanitizeMomentText } from './momentsContentService';
import { isRenderableMomentImage } from './momentsMediaService';

export function createMomentId(prefix) {
    return `${prefix}-${Date.now()}-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2, 10)}`;
}

export function resolveLocalizedPersonaName(personas, authorId, targetLanguage = 'zh') {
    if (authorId === 'user-me') {
        return targetLanguage === 'zh' ? '你' : 'You';
    }
    const persona = (personas || []).find((item) => item.id === authorId);
    if (!persona) return targetLanguage === 'zh' ? '未知角色' : 'Unknown';
    return targetLanguage === 'zh' ? (persona.name_zh || persona.name) : persona.name;
}

export function buildLocalMomentPost(
    content,
    images = [],
    video = null,
    authorId = 'user-me',
    options = {},
    preferredLanguage = 'zh'
) {
    const {
        location = null,
        visibility = 'public',
        visibleTo = null,
        hiddenFrom = null,
        language: postLanguage = preferredLanguage,
        storyTitle = null,
        hashtags = [],
        aiFeedback = null,
        aiAssist = null,
        repostOf = null,
        shareCount = 0,
        shares = [],
    } = options;

    return {
        id: createMomentId('post'),
        authorId,
        content: sanitizeMomentText(content, postLanguage),
        images: (Array.isArray(images) ? images : []).filter(isRenderableMomentImage),
        video,
        location,
        visibility,
        visibleTo,
        hiddenFrom,
        language: postLanguage,
        storyTitle,
        hashtags: [...new Set(Array.isArray(hashtags) ? hashtags.filter(Boolean) : [])],
        createdAt: new Date().toISOString(),
        likes: [],
        comments: [],
        reactions: {},
        shareCount,
        shares,
        aiFeedback,
        aiAssist,
        repostOf,
    };
}

export function buildCloudPendingMomentPost(
    content,
    images = [],
    video = null,
    options = {},
    preferredLanguage = 'zh'
) {
    const {
        location = null,
        visibility = 'public',
        visibleTo = null,
        hiddenFrom = null,
        language: postLanguage = preferredLanguage,
    } = options;

    return {
        id: createMomentId('cloud-post-pending'),
        authorId: 'user-me',
        content: sanitizeMomentText(content, postLanguage),
        images: (Array.isArray(images) ? images : []).filter(isRenderableMomentImage),
        video,
        location,
        visibility,
        visibleTo,
        hiddenFrom,
        language: postLanguage,
        storyTitle: null,
        hashtags: [],
        createdAt: new Date().toISOString(),
        likes: [],
        comments: [],
        reactions: {},
        shareCount: 0,
        shares: [],
        aiFeedback: null,
        aiAssist: null,
        repostOf: null,
        cloud: true,
        pending: true,
    };
}

export function togglePostLikeInList(posts = [], postId, userId = 'user-me') {
    return posts.map((post) => {
        if (post.id !== postId) return post;
        const likes = Array.isArray(post.likes) ? post.likes : [];
        const hasLiked = likes.includes(userId);
        return {
            ...post,
            likes: hasLiked ? likes.filter((id) => id !== userId) : [...likes, userId],
        };
    });
}

export function restorePostLikesInList(posts = [], postId, previousLikes = []) {
    return posts.map((post) => (post.id === postId ? { ...post, likes: previousLikes } : post));
}

export function addPostReactionInList(posts = [], postId, emoji, userId = 'user-me') {
    return posts.map((post) => {
        if (post.id !== postId) return post;
        const reactions = { ...(post.reactions || {}) };
        const users = Array.isArray(reactions[emoji]) ? reactions[emoji] : [];
        if (!users.includes(userId)) {
            reactions[emoji] = [...users, userId];
        }
        return { ...post, reactions };
    });
}

export function restorePostReactionInList(posts = [], postId, emoji, previousUsers = []) {
    return posts.map((post) => {
        if (post.id !== postId) return post;
        const reactions = { ...(post.reactions || {}) };
        if (previousUsers.length > 0) {
            reactions[emoji] = previousUsers;
        } else {
            delete reactions[emoji];
        }
        return { ...post, reactions };
    });
}

export function buildMomentComment(content, authorId = 'user-me', replyTo = null, preferredLanguage = 'zh') {
    const detectedLanguage = detectMomentLanguage(content);
    const commentLanguage = detectedLanguage === 'en' || detectedLanguage === 'zh'
        ? detectedLanguage
        : preferredLanguage;
    return {
        id: createMomentId('cmt'),
        authorId,
        content: sanitizeMomentText(content, commentLanguage),
        createdAt: new Date().toISOString(),
        replyTo,
    };
}

export function appendCommentToPostList(posts = [], postId, comment) {
    return posts.map((post) => (
        post.id === postId
            ? { ...post, comments: [...(post.comments || []), comment] }
            : post
    ));
}

export function removeCommentFromPostList(posts = [], postId, commentId) {
    return posts.map((post) => (
        post.id === postId
            ? { ...post, comments: (post.comments || []).filter((c) => c.id !== commentId) }
            : post
    ));
}

export function incrementShareInPostList(posts = [], postId, meta = {}) {
    const {
        sharerId = 'user-me',
        target = 'chat',
        targetId = null,
    } = meta;
    return posts.map((post) => {
        if (post.id !== postId) return post;
        return {
            ...post,
            shareCount: (post.shareCount || 0) + 1,
            shares: [
                ...(post.shares || []),
                {
                    id: createMomentId('share'),
                    sharerId,
                    target,
                    targetId,
                    createdAt: new Date().toISOString(),
                },
            ],
        };
    });
}

export function buildRepostStateUpdate({
    posts = [],
    postId,
    note = '',
    authorId = 'user-me',
    preferredLanguage = 'zh',
    getLocalizedName,
}) {
    const sourcePost = posts.find((post) => post.id === postId);
    if (!sourcePost) return { repostId: null, posts: null };

    const postLanguage = sourcePost.language || preferredLanguage;
    const repost = {
        id: createMomentId('post'),
        authorId,
        content: sanitizeMomentText(note, postLanguage),
        images: [],
        video: null,
        location: sourcePost.location || null,
        visibility: 'public',
        visibleTo: null,
        hiddenFrom: null,
        language: postLanguage,
        storyTitle: null,
        hashtags: sourcePost.hashtags || [],
        createdAt: new Date().toISOString(),
        likes: [],
        comments: [],
        reactions: {},
        shareCount: 0,
        shares: [],
        aiFeedback: null,
        aiAssist: null,
        repostOf: {
            id: sourcePost.id,
            authorId: sourcePost.authorId,
            authorName: getLocalizedName(sourcePost.authorId, postLanguage),
            content: sourcePost.content,
            images: sourcePost.images || [],
            location: sourcePost.location || null,
            storyTitle: sourcePost.storyTitle || null,
        },
    };

    const nextPosts = [
        repost,
        ...posts.map((post) => {
            if (post.id !== postId) return post;
            return {
                ...post,
                shareCount: (post.shareCount || 0) + 1,
                shares: [
                    ...(post.shares || []),
                    {
                        id: createMomentId('share'),
                        sharerId: authorId,
                        target: 'moments',
                        targetId: repost.id,
                        createdAt: repost.createdAt,
                    },
                ],
            };
        }),
    ];
    return { repostId: repost.id, posts: nextPosts };
}

export function buildStoryEventSuffix(eventType, eventName, preferredLanguage = 'zh') {
    if (preferredLanguage === 'zh') {
        return eventType === 'birthday'
            ? '今天也想把这份生日的小开心分享给你。'
            : `今天是${eventName || '特别的日子'}，愿你也有一点轻松的节日心情。`;
    }
    return eventType === 'birthday'
        ? 'Sharing a small birthday joy with you today.'
        : `It is ${eventName || 'a special day'}—hope it brings you a lighter moment.`;
}
