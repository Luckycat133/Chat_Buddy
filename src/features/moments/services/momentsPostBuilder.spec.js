import { describe, expect, it } from 'vitest';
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
} from './momentsPostBuilder';

describe('momentsPostBuilder', () => {
    const personas = [{ id: 'ai-1', name: 'Luna', name_zh: '露娜' }];

    it('resolves localized persona names and builds sanitized local/cloud posts', () => {
        expect(resolveLocalizedPersonaName(personas, 'user-me', 'zh')).toBe('你');
        expect(resolveLocalizedPersonaName(personas, 'user-me', 'en')).toBe('You');
        expect(resolveLocalizedPersonaName(personas, 'ai-1', 'zh')).toBe('露娜');
        expect(resolveLocalizedPersonaName(personas, 'ai-1', 'en')).toBe('Luna');
        expect(resolveLocalizedPersonaName(personas, 'missing', 'en')).toBe('Unknown');

        const localPost = buildLocalMomentPost(
            '  Morning walk  ',
            ['https://example.com/a.jpg', 'javascript:alert(1)'],
            null,
            'user-me',
            { hashtags: ['walk', 'walk', ''], location: 'Park' },
            'en'
        );
        expect(localPost.images).toEqual(['https://example.com/a.jpg']);
        expect(localPost.hashtags).toEqual(['walk']);
        expect(localPost.location).toBe('Park');

        const cloudPending = buildCloudPendingMomentPost('Hello cloud', [], null, {}, 'en');
        expect(cloudPending.cloud).toBe(true);
        expect(cloudPending.pending).toBe(true);
        expect(cloudPending.id.startsWith('cloud-post-pending-')).toBe(true);
    });

    it('updates likes, reactions, comments, shares, and reposts immutably with clean rollbacks', () => {
        const initial = [buildLocalMomentPost('Hello', [], null, 'ai-1', {}, 'en')];
        const postId = initial[0].id;

        const liked = togglePostLikeInList(initial, postId, 'user-me');
        expect(liked[0].likes).toEqual(['user-me']);
        const unliked = togglePostLikeInList(liked, postId, 'user-me');
        expect(unliked[0].likes).toEqual([]);
        expect(restorePostLikesInList(liked, postId, [])[0].likes).toEqual([]);

        const reacted = addPostReactionInList(initial, postId, '🔥', 'user-me');
        expect(reacted[0].reactions).toEqual({ '🔥': ['user-me'] });
        const rolledBackReaction = restorePostReactionInList(reacted, postId, '🔥', []);
        expect(rolledBackReaction[0].reactions).toEqual({});

        const comment = buildMomentComment('Nice shot!', 'user-me', null, 'en');
        const withComment = appendCommentToPostList(initial, postId, comment);
        expect(withComment[0].comments).toHaveLength(1);
        expect(removeCommentFromPostList(withComment, postId, comment.id)[0].comments).toEqual([]);

        const shared = incrementShareInPostList(initial, postId, { sharerId: 'user-me', target: 'chat' });
        expect(shared[0].shareCount).toBe(1);
        expect(shared[0].shares).toHaveLength(1);

        const repostResult = buildRepostStateUpdate({
            posts: initial,
            postId,
            note: 'Sharing this!',
            authorId: 'user-me',
            preferredLanguage: 'en',
            getLocalizedName: (id, lang) => resolveLocalizedPersonaName(personas, id, lang),
        });
        expect(repostResult.posts).toHaveLength(2);
        expect(repostResult.posts[0].repostOf.authorName).toBe('Luna');
        expect(repostResult.posts[1].shareCount).toBe(1);

        expect(buildStoryEventSuffix('birthday', '', 'zh')).toContain('生日');
        expect(buildStoryEventSuffix('festival', 'Mid-Autumn', 'en')).toContain('Mid-Autumn');
    });
});
