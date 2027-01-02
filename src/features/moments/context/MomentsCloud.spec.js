import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../../../context/LanguageContext';
import { saveTokens, clearTokens } from '../../../api/cloud-session';
import { MomentsStateProvider, useMomentsState } from './MomentsState';
import { MomentsActionProvider, useMomentsActions } from './MomentsActions';

const mocks = vi.hoisted(() => ({
    cloudEnabled: vi.fn(),
    loadTokens: vi.fn(),
    authedCloudFetch: vi.fn(),
    fetchCloudActorNames: vi.fn(),
    fetchCloudMomentFeed: vi.fn(),
    createCloudMoment: vi.fn(),
    createCloudInteraction: vi.fn(),
    deleteCloudMoment: vi.fn(),
    mapCloudFeedItem: vi.fn(),
    mapCloudMoment: vi.fn(),
    newClientInteractionKey: vi.fn(),
}));

vi.mock('../../../api/cloud-adapter', () => ({
    cloudEnabled: mocks.cloudEnabled,
    loadTokens: mocks.loadTokens,
    authedCloudFetch: mocks.authedCloudFetch,
    boundCloudFetch: mocks.authedCloudFetch,
}));

vi.mock('../services/momentsCloudService', async original => ({
    ...await original(),
    HEART_REACTION: '❤️',
    DEFAULT_AUDIENCE_POLICY: {
        allowedActorIds: [],
        class: 'public_within_graph',
    },
    fetchCloudActorNames: mocks.fetchCloudActorNames,
    fetchCloudMomentFeed: mocks.fetchCloudMomentFeed,
    createCloudMoment: mocks.createCloudMoment,
    createCloudInteraction: mocks.createCloudInteraction,
    deleteCloudMoment: mocks.deleteCloudMoment,
    mapCloudFeedItem: mocks.mapCloudFeedItem,
    mapCloudMoment: mocks.mapCloudMoment,
    newClientInteractionKey: mocks.newClientInteractionKey,
}));

const VIEWER_ID = '11111111-1111-4111-8111-111111111111';
const FRIEND_ID = '22222222-2222-4222-8222-222222222222';
const SERVER_POST_ID = '33333333-3333-4333-8333-333333333333';
const SECOND_ACTOR_ID = '66666666-6666-4666-8666-666666666666';
const SECOND_ID = '77777777-7777-4777-8777-777777777777';
function tokens(actorId = VIEWER_ID, accountId = 'account') {
    return { accessToken: 'synthetic-access-' + actorId, refreshToken: 'synthetic-refresh-' + actorId,
        accessExpiresAt: '2099-01-01T00:00:00.000Z', refreshExpiresAt: '2099-01-02T00:00:00.000Z', actorId, accountId };
}
function switchUser(actorId, accountId) {
    const next = tokens(actorId, accountId);
    mocks.loadTokens.mockReturnValue(next);
    saveTokens(next);
}
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
function postRow(id = SERVER_POST_ID, actorId = VIEWER_ID, content = 'synthetic moment') {
    return { id, actorId, content, createdAt: '2026-09-25T12:00:00.000Z', audiencePolicy: { allowedActorIds: [], class: 'public_within_graph' } };
}

let latest = null;

function mapMoment(moment, actorNameById = new Map(), viewerId = VIEWER_ID) {
    return {
        id: moment.id,
        authorId: moment.actorId === viewerId ? 'user-me' : moment.actorId,
        cloudActorId: moment.actorId,
        cloud: true,
        content: moment.content,
        images: [],
        video: null,
        location: null,
        visibility: moment.audiencePolicy?.class || 'public_within_graph',
        language: 'zh',
        storyTitle: null,
        hashtags: [],
        createdAt: moment.createdAt,
        likes: [],
        comments: [],
        reactions: {},
        reactionCount: 0,
        commentCount: 0,
        shareCount: 0,
        shares: [],
        aiFeedback: null,
        aiAssist: null,
        repostOf: null,
        cloudAuthorName: moment.actorId === viewerId ? null : (actorNameById.get(moment.actorId)?.publicName || null),
    };
}

function receipt(momentId, payload, actorId = VIEWER_ID) {
    return { id: crypto.randomUUID(), momentId, actorId, type: payload.type, content: payload.content ?? null,
        parentInteractionId: payload.parentInteractionId ?? null, clientIdempotencyKey: payload.clientIdempotencyKey, createdAt: '2026-09-25T12:00:00.000Z' };
}

function feedItem(moment) {
    return {
        moment,
        reactionCount: 0,
        commentCount: 0,
        viewerInteractions: [],
    };
}

function Harness() {
    const state = useMomentsState();
    return React.createElement(
        MomentsActionProvider,
        {
            localSnapshot: state.localSnapshot,
            setImageApiKey: state.setImageApiKey,
            cloudMode: state.cloudMode,
            cloudSession: state.cloudSession,
            cloudGeneration: state.cloudGeneration,
        },
        React.createElement(Probe),
    );
}

function Probe() {
    const state = useMomentsState();
    const actions = useMomentsActions();
    React.useEffect(() => {
        latest = { ...state, ...actions };
    }, [state, actions]);
    return React.createElement('output', {
        'aria-label': 'moments-state',
        children: JSON.stringify({
            posts: state.posts,
            actorNames: state.actorNames,
            cursor: state.cloudFeedCursor,
            loading: state.cloudFeedLoading,
            error: state.cloudFeedError,
        }),
    });
}

function renderMoments() {
    return render(
        React.createElement(
            LanguageProvider,
            null,
            React.createElement(
                MomentsStateProvider,
                null,
                React.createElement(Harness),
            ),
        ),
    );
}

function setLocalPosts(posts) {
    localStorage.setItem('chat-buddy-moments', JSON.stringify({
        posts,
        lastAIPostTime: {},
        imageApiUrl: '',
        draft: null,
        lastStoryEventDate: null,
    }));
}

function localPost(id = 'local-post') {
    return {
        id,
        authorId: 'ai-1',
        content: 'local fake post',
        images: [],
        video: null,
        createdAt: '2026-09-25T10:00:00.000Z',
        likes: [],
        comments: [],
        reactions: {},
        shareCount: 0,
        shares: [],
    };
}

describe('Moments cloud wiring', () => {
    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        latest = null;
        vi.resetAllMocks();
        mocks.cloudEnabled.mockReturnValue(true);
        mocks.loadTokens.mockReturnValue({
            accessToken: 'access',
            refreshToken: 'refresh',
            actorId: VIEWER_ID,
            accountId: 'account',
        });
        saveTokens(tokens());
        mocks.newClientInteractionKey.mockReturnValue('idem-non-empty');
        mocks.deleteCloudMoment.mockResolvedValue({ ok: true, id: SERVER_POST_ID });
        const actorNames = new Map([
            [VIEWER_ID, { id: VIEWER_ID, publicName: 'Viewer' }],
            [FRIEND_ID, { id: FRIEND_ID, publicName: 'Cloud Friend' }],
        ]);
        mocks.fetchCloudActorNames.mockResolvedValue(actorNames);
        mocks.fetchCloudMomentFeed.mockResolvedValue({ items: [], nextCursor: null });
        mocks.createCloudMoment.mockImplementation(async ({ content, audiencePolicy }) => ({ ...postRow(SERVER_POST_ID, mocks.loadTokens().actorId, content), audiencePolicy }));
        mocks.createCloudInteraction.mockImplementation(async (postId, payload) => ({
            interaction: receipt(postId, payload, mocks.loadTokens().actorId), duplicate: false,
        }));
        mocks.mapCloudFeedItem.mockImplementation((item, viewerActorId, actorNameById) => mapMoment(item.moment, actorNameById, viewerActorId));
        mocks.mapCloudMoment.mockImplementation((moment, viewerActorId, actorNameById) => mapMoment(moment, actorNameById, viewerActorId));
    });

    it('loads and maps the authoritative cloud feed on mount', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({
            items: [
                feedItem({
                    id: '55555555-5555-4555-8555-555555555555',
                    actorId: VIEWER_ID,
                    content: 'new viewer post',
                    createdAt: '2026-09-25T11:00:00.000Z',
                    audiencePolicy: { class: 'public_within_graph' },
                }),
                feedItem({
                    id: '44444444-4444-4444-8444-444444444444',
                    actorId: FRIEND_ID,
                    content: 'older friend post',
                    createdAt: '2026-09-25T09:00:00.000Z',
                    audiencePolicy: { class: 'public_within_graph' },
                }),
            ],
            nextCursor: 'next-page',
        });
        setLocalPosts([localPost()]);

        renderMoments();

        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        expect(mocks.fetchCloudActorNames).toHaveBeenCalledTimes(1);
        expect(mocks.fetchCloudMomentFeed).toHaveBeenCalledWith({ cursor: null, limit: 20, signal: expect.any(AbortSignal) });
        expect(latest.posts.map(post => post.id)).toEqual([
            '55555555-5555-4555-8555-555555555555',
            '44444444-4444-4444-8444-444444444444',
        ]);
        expect(latest.posts[0].authorId).toBe('user-me');
        expect(latest.posts[1].authorId).toBe(FRIEND_ID);
        expect(latest.posts[1].cloudAuthorName).toBe('Cloud Friend');
        expect(latest.actorNames[FRIEND_ID].publicName).toBe('Cloud Friend');
        expect(latest.cloudFeedCursor).toBe('next-page');
    });

    it('hides stale local posts before the first cloud request starts', async () => {
        setLocalPosts([localPost()]);
        mocks.fetchCloudMomentFeed.mockReturnValueOnce(new Promise(() => {}));
        const firstPaints = [];
        function ProbeFirstPaint() {
            const { posts } = useMomentsState();
            React.useLayoutEffect(() => { firstPaints.push(posts.map(post => post.id)); }, [posts]);
            return null;
        }

        render(React.createElement(MomentsStateProvider, null, React.createElement(ProbeFirstPaint)));
        expect(firstPaints[0]).toEqual([]);
        await waitFor(() => expect(mocks.fetchCloudMomentFeed).toHaveBeenCalledTimes(1));
    });

    it('keeps cloud feed failures empty instead of restoring local fake data', async () => {
        setLocalPosts([localPost()]);
        mocks.fetchCloudMomentFeed.mockRejectedValueOnce(new Error('feed unavailable'));

        renderMoments();

        await waitFor(() => expect(latest.cloudFeedError).toContain('feed unavailable'));
        expect(latest.posts).toEqual([]);
        expect(latest.cloudFeedCursor).toBe(null);
    });

    it('loads the next cloud page with the saved cursor and deduplicates posts', async () => {
        mocks.fetchCloudMomentFeed
            .mockResolvedValueOnce({
                items: [feedItem({
                    id: '55555555-5555-4555-8555-555555555555',
                    actorId: VIEWER_ID,
                    content: 'first',
                    createdAt: '2026-09-25T11:00:00.000Z',
                })],
                nextCursor: 'next-page',
            })
            .mockResolvedValueOnce({
                items: [
                    feedItem({
                        id: '55555555-5555-4555-8555-555555555555',
                        actorId: VIEWER_ID,
                        content: 'duplicate',
                        createdAt: '2026-09-25T11:00:00.000Z',
                    }),
                    feedItem({
                        id: '44444444-4444-4444-8444-444444444444',
                        actorId: FRIEND_ID,
                        content: 'second page',
                        createdAt: '2026-09-25T08:00:00.000Z',
                    }),
                ],
                nextCursor: null,
            });
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedCursor).toBe('next-page'));

        await act(async () => latest.loadMoreMoments());

        expect(mocks.fetchCloudMomentFeed).toHaveBeenLastCalledWith({ cursor: 'next-page', limit: 20, signal: expect.any(AbortSignal) });
        expect(latest.posts).toHaveLength(2);
        expect(latest.cloudFeedCursor).toBe(null);
    });

    it('optimistically creates a human post and replaces it with the mapped server moment', async () => {
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));

        act(() => { void latest.createPost('human cloud post', [], null, 'user-me', { language: 'en' }); });
        expect(latest.posts[0].authorId).toBe('user-me');
        expect(latest.posts[0].content).toBe('human cloud post');
        expect(latest.posts[0].pending).toBe(true);

        await waitFor(() => expect(latest.posts[0].id).toBe(SERVER_POST_ID));
        expect(latest.posts[0].pending).toBeUndefined();
        expect(mocks.createCloudMoment).toHaveBeenCalledWith({
            content: 'human cloud post',
            audiencePolicy: {
                allowedActorIds: [],
                class: 'public_within_graph',
            },
            mediaAssets: [], signal: expect.any(AbortSignal),
        });
    });

    it('rolls a failed human post back', async () => {
        mocks.createCloudMoment.mockRejectedValueOnce(new Error('create failed'));
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));

        act(() => { void latest.createPost('will fail', [], null, 'user-me'); });
        await waitFor(() => expect(latest.cloudFeedError).toContain('create failed'));
        expect(latest.posts).toEqual([]);
    });

    it('creates an idempotent cloud reaction for a human like, keeps confirmed reactions, and rolls failures back', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({ items: [feedItem(postRow(SERVER_POST_ID, FRIEND_ID, 'like me')), feedItem(postRow(SECOND_ID, FRIEND_ID, 'other'))], nextCursor: null });
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        const postId = latest.posts[0].id;
        act(() => { void latest.toggleLike(postId, 'user-me'); });
        expect(latest.posts[0].likes).toContain('user-me');
        await waitFor(() => expect(latest.cloudMutating).toBe(false));
        expect(mocks.createCloudInteraction).toHaveBeenCalledWith(postId, { type: 'reaction', content: '❤️', clientIdempotencyKey: 'idem-non-empty' }, { signal: expect.any(AbortSignal) });
        await act(async () => latest.toggleLike(postId, 'user-me'));
        expect(mocks.createCloudInteraction).toHaveBeenCalledTimes(1);
        expect(latest.posts[0].likes).toContain('user-me');
        mocks.createCloudInteraction.mockRejectedValueOnce(new Error('like failed'));
        await act(async () => latest.toggleLike(SECOND_ID, 'user-me'));
        expect(latest.cloudFeedError).toContain('like failed');
        expect(latest.posts.find(row => row.id === SECOND_ID).likes).not.toContain('user-me');
        expect(latest.cloudNeedsRefresh).toBe(true);
    });

    it('creates an idempotent cloud reaction for a human emoji and rolls failures back', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({
            items: [feedItem({
                id: '55555555-5555-4555-8555-555555555555',
                actorId: FRIEND_ID,
                content: 'react to me',
                createdAt: '2026-09-25T11:00:00.000Z',
            })],
            nextCursor: null,
        });
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        const postId = latest.posts[0].id;

        act(() => { void latest.addReaction(postId, '🔥', 'user-me'); });
        expect(latest.posts[0].reactions['🔥']).toEqual(['user-me']);
        await waitFor(() => expect(latest.cloudMutating).toBe(false));
        expect(mocks.createCloudInteraction).toHaveBeenCalledWith(postId, {
            type: 'reaction',
            content: '🔥',
            clientIdempotencyKey: 'idem-non-empty',
        }, { signal: expect.any(AbortSignal) });

        mocks.createCloudInteraction.mockRejectedValueOnce(new Error('reaction failed'));
        act(() => { void latest.addReaction(postId, '🎉', 'user-me'); });
        await waitFor(() => expect(latest.cloudFeedError).toContain('reaction failed'));
        expect(latest.posts[0].reactions['🎉']).toBeUndefined();
    });

    it('creates cloud comments and rolls a failed optimistic comment back', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({
            items: [feedItem({
                id: '55555555-5555-4555-8555-555555555555',
                actorId: FRIEND_ID,
                content: 'comment me',
                createdAt: '2026-09-25T11:00:00.000Z',
            })],
            nextCursor: null,
        });
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        const postId = latest.posts[0].id;

        act(() => { void latest.addComment(postId, 'first comment', 'user-me', null); });
        expect(latest.posts[0].comments).toHaveLength(1);
        await waitFor(() => expect(latest.cloudMutating).toBe(false));
        expect(mocks.createCloudInteraction).toHaveBeenCalledWith(postId, {
            type: 'comment',
            content: 'first comment',
            clientIdempotencyKey: 'idem-non-empty',
        }, { signal: expect.any(AbortSignal) });

        mocks.createCloudInteraction.mockRejectedValueOnce(new Error('comment failed'));
        act(() => { void latest.addComment(postId, 'failing comment', 'user-me', null); });
        await waitFor(() => expect(latest.cloudFeedError).toContain('comment failed'));
        expect(latest.posts[0].comments).toHaveLength(1);
    });

    it('keeps AI persona create, like, and comment paths entirely local when legacy mode is selected', async () => {
        mocks.cloudEnabled.mockReturnValue(false);
        setLocalPosts([{ ...localPost(SERVER_POST_ID), authorId: 'user-me' }]);
        renderMoments();
        await act(async () => expect(await latest.createPost('AI post', [], null, 'ai-1')).toMatchObject({success:true}));
        const aiPost = latest.posts.find(post => post.authorId === 'ai-1');
        expect(aiPost).toBeDefined();
        await act(async () => expect(await latest.toggleLike(SERVER_POST_ID, 'ai-1')).toMatchObject({success:true}));
        await act(async () => expect(await latest.addComment(SERVER_POST_ID, 'AI comment', 'ai-1')).toMatchObject({success:true}));
        expect(mocks.createCloudMoment).not.toHaveBeenCalled();
        expect(mocks.createCloudInteraction).not.toHaveBeenCalled();
        const localOwn = latest.posts.find(post => post.id === SERVER_POST_ID);
        expect(localOwn.likes).toContain('ai-1');
        expect(localOwn.comments[0].authorId).toBe('ai-1');
    });

    it('keeps real local compatibility history intact and never serializes cloud feed into it', async () => {
        setLocalPosts([localPost('local-history')]);
        const before = localStorage.getItem('chat-buddy-moments');
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({ items: [feedItem(postRow())], nextCursor: null });
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        expect(latest.posts.map(row => row.id)).toEqual([SERVER_POST_ID]);
        expect(localStorage.getItem('chat-buddy-moments')).toBe(before);
    });

    it('fences a late first page and reloads only the new account after a replacement', async () => {
        const late = deferred();
        mocks.fetchCloudMomentFeed.mockReturnValueOnce(late.promise)
            .mockResolvedValueOnce({ items: [feedItem(postRow(SECOND_ID, SECOND_ACTOR_ID, 'new account post'))], nextCursor: null });
        renderMoments();
        await waitFor(() => expect(mocks.fetchCloudMomentFeed).toHaveBeenCalledTimes(1));
        act(() => switchUser(SECOND_ACTOR_ID, 'another-account'));
        await act(async () => late.resolve({ items: [feedItem(postRow(SERVER_POST_ID, VIEWER_ID, 'obsolete account post'))], nextCursor: null }));
        await waitFor(() => expect(mocks.fetchCloudMomentFeed).toHaveBeenCalledTimes(2));
        expect(latest.posts.map(row => row.id)).toEqual([SECOND_ID]);
    });

    it('clears the feed and cloud draft on sign-out without starting a replacement demo session', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({ items: [feedItem(postRow())], nextCursor: null });
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        act(() => latest.saveDraft({ content: 'synthetic current-account draft', images: [], location: '' }));
        act(() => { mocks.loadTokens.mockReturnValue({}); clearTokens(); });
        await waitFor(() => expect(latest.posts).toEqual([]));
        expect(latest.draft).toBeNull();
        expect(mocks.fetchCloudMomentFeed).toHaveBeenCalledTimes(1);
    });

    it('publishes an only-me post with the restricted empty allowlist and rejects unsupported media or selected audiences', async () => {
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        await act(async () => latest.createPost('private text', [], null, 'user-me', { visibility: 'private' }));
        expect(mocks.createCloudMoment).toHaveBeenCalledWith(expect.objectContaining({
            content: 'private text', audiencePolicy: { allowedActorIds: [], class: 'restricted' },
        }));
        mocks.createCloudMoment.mockClear();
        await act(async () => latest.createPost('unsupported selection', [], null, 'user-me', { visibility: 'partial' }));
        await act(async () => latest.createPost('unsupported image', ['data:image/png;base64,aGVsbG8='], null, 'user-me'));
        expect(mocks.createCloudMoment).not.toHaveBeenCalled();
    });

    it('deletes an own cloud post only through the actual acknowledged server deletion', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({ items: [feedItem(postRow())], nextCursor: null });
        const late = deferred();
        mocks.deleteCloudMoment.mockReturnValueOnce(late.promise);
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        act(() => { void latest.deletePost(SERVER_POST_ID); });
        expect(mocks.deleteCloudMoment).toHaveBeenCalledTimes(1);
        expect(latest.posts.map(row => row.id)).toContain(SERVER_POST_ID);
        await act(async () => late.resolve({ ok: true, id: SERVER_POST_ID }));
        expect(latest.posts).toEqual([]);
    });

    it('does not create two independent cloud likes from the same rapid click burst', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({ items: [feedItem(postRow(SERVER_POST_ID, FRIEND_ID))], nextCursor: null });
        const late = deferred();
        mocks.createCloudInteraction.mockReturnValue(late.promise);
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        let other;
        act(() => { void latest.toggleLike(SERVER_POST_ID); void latest.toggleLike(SERVER_POST_ID); other = latest.addReaction(SERVER_POST_ID, '🔥'); });
        expect(mocks.createCloudInteraction).toHaveBeenCalledTimes(1);
        await expect(other).resolves.toMatchObject({ success: false });
        await act(async () => late.resolve({ interaction: receipt(SERVER_POST_ID, mocks.createCloudInteraction.mock.calls[0][1]), duplicate: false }));
        expect(latest.posts[0].likes).toEqual(['user-me']);
    });

    it('does not let local AI actions synthesize server-authoritative cloud posts or interactions', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({ items: [feedItem(postRow())], nextCursor: null });
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedLoading).toBe(false));
        act(() => {
            latest.createPost('fake persona post', [], null, 'ai-1');
            latest.toggleLike(SERVER_POST_ID, 'ai-1');
            latest.addComment(SERVER_POST_ID, 'fake persona reply', 'ai-1');
        });
        expect(latest.posts.map(row => row.id)).toEqual([SERVER_POST_ID]);
        expect(latest.posts[0].likes).toEqual([]);
        expect(latest.posts[0].comments).toEqual([]);
        expect(mocks.createCloudMoment).not.toHaveBeenCalled();
        expect(mocks.createCloudInteraction).not.toHaveBeenCalled();
    });

    it('requires an authoritative refresh after a lost interaction response and preserves its idempotency key across explicit retry', async () => {
        const row = feedItem(postRow(SERVER_POST_ID, FRIEND_ID));
        mocks.fetchCloudMomentFeed.mockResolvedValue({ items: [row], nextCursor: null });
        mocks.newClientInteractionKey.mockReturnValueOnce('first-client-key').mockReturnValueOnce('different-key');
        mocks.createCloudInteraction.mockRejectedValueOnce(new Error('lost response'));
        renderMoments();
        await waitFor(() => expect(latest.cloudReady).toBe(true));
        await act(async () => latest.addComment(SERVER_POST_ID, 'same explicit comment', 'user-me'));
        expect(latest.cloudNeedsRefresh).toBe(true);
        expect(latest.posts[0].comments).toHaveLength(0);
        await act(async () => latest.addComment(SERVER_POST_ID, 'same explicit comment', 'user-me'));
        expect(mocks.createCloudInteraction).toHaveBeenCalledTimes(1);
        await act(async () => latest.refreshMoments());
        expect(latest.cloudNeedsRefresh).toBe(false);
        await act(async () => latest.addComment(SERVER_POST_ID, 'same explicit comment', 'user-me'));
        expect(mocks.createCloudInteraction).toHaveBeenCalledTimes(2);
        expect(mocks.createCloudInteraction.mock.calls.map(call => call[1].clientIdempotencyKey)).toEqual(['first-client-key', 'first-client-key']);
        expect(latest.posts[0].comments).toHaveLength(1);
        expect(latest.posts[0].comments[0].cloudInteractionId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('coalesces duplicate paging, keeps the authoritative order, and rejects a nonadvancing cursor', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({ items: [feedItem(postRow(SERVER_POST_ID, FRIEND_ID, 'first'))], nextCursor: 'page-2' });
        const late = deferred();
        mocks.fetchCloudMomentFeed.mockReturnValueOnce(late.promise);
        renderMoments();
        await waitFor(() => expect(latest.cloudFeedCursor).toBe('page-2'));
        act(() => { void latest.loadMoreMoments(); void latest.loadMoreMoments(); });
        expect(mocks.fetchCloudMomentFeed).toHaveBeenCalledTimes(2);
        await act(async () => late.resolve({ items: [feedItem(postRow(SECOND_ID, FRIEND_ID, 'second'))], nextCursor: 'page-2' }));
        expect(latest.cloudFeedError).toContain('Invalid cloud moments page');
        expect(latest.posts.map(row => row.id)).toEqual([SERVER_POST_ID]);
        expect(latest.cloudFeedCursor).toBe('page-2');
    });

    it('a revoked interaction clears the previously loaded view instead of continuing to show writable stale data', async () => {
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({ items: [feedItem(postRow(SERVER_POST_ID, FRIEND_ID))], nextCursor: null });
        mocks.createCloudInteraction.mockRejectedValueOnce(Object.assign(new Error('revoked'), { status: 403 }));
        renderMoments();
        await waitFor(() => expect(latest.cloudReady).toBe(true));
        await act(async () => latest.toggleLike(SERVER_POST_ID));
        expect(latest.posts).toEqual([]);
        expect(latest.cloudReady).toBe(false);
        expect(latest.cloudFeedError).toContain('revoked');
    });

    it('fences a late successful post and its draft after account replacement', async () => {
        const late = deferred();
        mocks.createCloudMoment.mockReturnValueOnce(late.promise);
        mocks.fetchCloudMomentFeed.mockResolvedValueOnce({ items: [], nextCursor: null })
            .mockResolvedValueOnce({ items: [feedItem(postRow(SECOND_ID, SECOND_ACTOR_ID))], nextCursor: null });
        renderMoments();
        await waitFor(() => expect(latest.cloudReady).toBe(true));
        act(() => latest.saveDraft({ content: 'old owner draft' }));
        act(() => { void latest.createPost('old pending post', [], null, 'user-me'); });
        expect(latest.posts[0].pending).toBe(true);
        act(() => switchUser(SECOND_ACTOR_ID, 'second-account'));
        await waitFor(() => expect(latest.posts.map(row => row.id)).toEqual([SECOND_ID]));
        act(() => latest.saveDraft({ content: 'new owner draft' }));
        await act(async () => late.resolve(postRow(SERVER_POST_ID, VIEWER_ID, 'old pending post')));
        expect(latest.posts.map(row => row.id)).toEqual([SECOND_ID]);
        expect(latest.draft.content).toBe('new owner draft');
    });

    it('legacy mode never adopts old unowned cloud rows while preserving the original raw cache', () => {
        mocks.cloudEnabled.mockReturnValue(false);
        setLocalPosts([localPost('local-history'), { ...localPost(SERVER_POST_ID), cloud: true }]);
        const before = localStorage.getItem('chat-buddy-moments');
        renderMoments();
        expect(latest.posts.map(row => row.id)).toEqual(['local-history']);
        expect(localStorage.getItem('chat-buddy-moments')).toBe(before);
    });

    it('uses no cloud calls and confirms persisted local creation when cloud mode is off', async () => {
        mocks.cloudEnabled.mockReturnValue(false);
        setLocalPosts([localPost('existing')]);
        renderMoments();

        expect(mocks.fetchCloudActorNames).not.toHaveBeenCalled();
        expect(mocks.fetchCloudMomentFeed).not.toHaveBeenCalled();
        let receipt;await act(async () => {receipt=await latest.createPost('local new post', [], null, 'user-me');});
        expect(receipt).toMatchObject({success:true,id:expect.any(String)});
        expect(JSON.parse(localStorage.getItem('chat-buddy-moments')).posts[0].id).toBe(receipt.id);
        expect(latest.posts[0].authorId).toBe('user-me');
        expect(latest.posts[0].content).toBe('local new post');
        expect(latest.cloudFeedLoading).toBe(false);
    });
});
