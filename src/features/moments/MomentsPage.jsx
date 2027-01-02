import React, { useEffect, useMemo, useState } from 'react';
import { Camera, Hash, Image as ImageIcon, RefreshCw, Smile, Sparkles, X, Zap } from 'lucide-react';
import { useMoments } from './context/MomentsContext';
import { useUser } from '../../context/UserContext';
import { useLanguage } from '../../context/LanguageContext';
import MomentCard from './components/MomentCard';
import MomentsSidebar from './components/MomentsSidebar';
import PostComposer from './components/PostComposer';
import CommentsSheet from './components/CommentsSheet';
import { SkeletonList, SkeletonMomentCard } from '../../components/Skeleton';
import { cn } from '../../utils/cn';
import {announceFeedOpened} from './services/localMomentsStore';

// 从帖子中提取 trending hashtags
function extractTopHashtags(posts, limit = 5) {
    const tagCount = {};
    const RE = /#[\w\u3400-\u9fff-]+/g;
    posts.forEach(p => {
        const tags = (p.content || '').match(RE) || [];
        tags.forEach(t => { tagCount[t] = (tagCount[t] || 0) + 1; });
    });
    return Object.entries(tagCount).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([t]) => t);
}

// 顶部 AI 活跃通知条
function AIActivityBanner({ posts, language }) {
    // Compute time threshold once on mount using lazy initialization
    const [tenMinAgo] = useState(() => Date.now() - 10 * 60 * 1000);

    const activeCount = useMemo(() => {
        const threshold = tenMinAgo;
        const active = posts.filter(p => {
            const recentComment = (p.comments || []).some(
                c => c.authorId !== 'user-me' && new Date(c.createdAt).getTime() > threshold
            );
            return recentComment;
        });
        return active.length;
    }, [posts, tenMinAgo]);

    if (activeCount === 0) return null;

    return (
        <div className="flex items-center gap-2 rounded-2xl border border-[var(--color-primary)]/15 bg-[var(--color-primary)]/6 px-4 py-2.5">
            <Zap size={14} className="flex-shrink-0 text-[var(--color-primary)]" />
            <p className="text-[13px] text-[var(--color-text-main)]">
                {language === 'zh'
                    ? `你的动态最近很活跃，有 ${activeCount} 条帖子收到了 AI 互动。`
                    : `Your feed is active — ${activeCount} post${activeCount > 1 ? 's' : ''} got recent AI engagement.`}
            </p>
        </div>
    );
}

// Tab 筛选条
const TABS = ['all', 'mine', 'ai', 'with-media'];

function FeedTabs({ active, onChange, language }) {
    const labels = {
        all: language === 'zh' ? '全部' : 'All',
        mine: language === 'zh' ? '我的' : 'Mine',
        ai: language === 'zh' ? 'AI 动态' : 'AI Posts',
        'with-media': language === 'zh' ? '有图' : 'Media',
    };
    return (
        <div className="flex gap-0.5 overflow-x-auto hide-scrollbar border-b border-[var(--color-border-light)]">
            {TABS.map(tab => (
                <button
                    key={tab}
                    type="button"
                    onClick={() => onChange(tab)}
                    className={cn(
                        'relative min-h-11 flex-shrink-0 px-4 py-2 text-[13px] font-semibold transition-all',
                        active === tab
                            ? 'text-[var(--color-primary)] after:absolute after:bottom-0 after:left-2 after:right-2 after:h-[2px] after:rounded-full after:bg-[var(--color-primary)] after:content-[\'\']'
                            : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-main)]'
                    )}
                >
                    {labels[tab]}
                </button>
            ))}
        </div>
    );
}

export default function MomentsPage() {
    const { cloudViewKey } = useMoments();
    return <MomentsPageSession key={cloudViewKey} />;
}

function MomentsPageSession() {
    const {
        posts,
        cloudMode,
        cloudFeedCursor,
        cloudFeedLoading,
        cloudFeedError,
        cloudScope, cloudMutating, cloudNeedsRefresh, refreshMoments,
        loadMoreMoments,localReadFailed,localRetained,refreshLocalMoments,
    } = useMoments();
    const { userProfile, getDisplayName } = useUser();
    const { t, language } = useLanguage();

    const safePosts = useMemo(() => Array.isArray(posts) ? posts : [], [posts]);
    const safeUserProfile = useMemo(() => (userProfile && typeof userProfile === 'object') ? userProfile : { avatar: null }, [userProfile]);

    const [showComposer, setShowComposer] = useState(false);
    const [composerPrompt, setComposerPrompt] = useState('');
    const [selectedPost, setSelectedPost] = useState(null);
    const [scrolled, setScrolled] = useState(false);
    const [entranceLoading, setEntranceLoading] = useState(true);
    const [activeHashtag, setActiveHashtag] = useState(null);
    const [activeTab, setActiveTab] = useState('all');
    const [visibleCount, setVisibleCount] = useState(10);

    useEffect(()=>{
        if(cloudMode)return undefined;
        let cancelled=false;
        queueMicrotask(()=>{if(!cancelled)announceFeedOpened();});
        return ()=>{cancelled=true;};
    },[cloudMode]);
    // Simulate loading state for smooth entrance animation
    useEffect(() => {
        const timer = setTimeout(() => setEntranceLoading(false), 350);
        return () => clearTimeout(timer);
    }, []);

    const sortedPosts = useMemo(() =>
        [...safePosts].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
        [safePosts]
    );

    const filteredPosts = useMemo(() => {
        let result = sortedPosts;
        if (activeHashtag) {
            result = result.filter(p => p.content?.includes(activeHashtag));
        }
        if (activeTab === 'mine') result = result.filter(p => p.authorId === 'user-me');
        if (activeTab === 'ai') result = result.filter(p => cloudMode ? p.cloudActorType === 'character' : p.authorId !== 'user-me');
        if (activeTab === 'with-media') result = result.filter(p => (p.images || []).length > 0 || p.mediaUnavailableCount > 0);
        return result;
    }, [sortedPosts, activeHashtag, activeTab, cloudMode]);

    const paginatedPosts = filteredPosts.slice(0, visibleCount);
    const trendingTags = useMemo(() => extractTopHashtags(safePosts), [safePosts]);
    const isLoading = cloudMode ? cloudFeedLoading && safePosts.length === 0 : entranceLoading;
    const activeSelection=cloudMode?safePosts.find(post=>post.id===selectedPost?.id):selectedPost;
    const composeUnavailable=cloudMode?!cloudScope:localReadFailed;

    const handleLoadMore = () => {
        if (cloudMode) {
            if (cloudFeedCursor && visibleCount + 10 >= filteredPosts.length) {
                loadMoreMoments();
            }
            setVisibleCount(count => count + 10);
            return;
        }
        setVisibleCount(count => count + 10);
    };

    const openComposer = (prompt = '') => {
        if (composeUnavailable) return;
        setComposerPrompt(prompt);
        setShowComposer(true);
    };

    const closeComposer = () => {
        setShowComposer(false);
        setComposerPrompt('');
    };

    return (
        <div className="relative flex h-full w-full flex-col overflow-hidden bg-[var(--color-bg-app)]">
            {/* 背景装饰 — 使用克制的中性深色渐变，而非高饱和橙色 */}
            <div className="pointer-events-none absolute inset-0 opacity-60">
                <div className="absolute inset-x-0 top-0 h-[280px] bg-[radial-gradient(circle_at_top,_rgba(255,255,255,0.04),_transparent_70%)]" />
                <div className="absolute left-[-10%] top-[15%] h-64 w-64 rounded-full bg-[rgba(255,255,255,0.02)] blur-3xl" />
                <div className="absolute right-[-8%] top-[25%] h-80 w-80 rounded-full bg-[rgba(255,255,255,0.015)] blur-3xl" />
            </div>

            <div
                className="relative z-10 flex-1 overflow-y-auto custom-scrollbar pb-24 md:pb-0"
                onScroll={e => setScrolled(e.target.scrollTop > 48)}
            >
                {/* 粘性顶栏 */}
                <div className={cn(
                    'sticky top-0 z-20 border-b px-4 py-4 transition-all duration-300 md:px-6',
                    scrolled
                        ? 'glass-strong border-[var(--color-border-light)] backdrop-blur-xl'
                        : 'border-transparent bg-transparent'
                )}>
                    <div className="mx-auto flex w-full max-w-7xl items-center justify-between gap-4">
                        <div>
                            <h1 className="flex items-center gap-2 text-[24px] font-display font-bold text-[var(--color-text-main)]">
                                <Sparkles className="fill-current text-[var(--color-accent-gold)]" size={22} />
                                {t('moments') || '朋友圈'}
                            </h1>
                            <p className="mt-0.5 text-[13px] text-[var(--color-text-muted)]">
                                {language === 'zh'
                                    ? '把今天值得停一下的片段，写得更好看一点。'
                                    : 'Turn the moments worth pausing for into posts people want to reply to.'}
                            </p>
                        </div>

                        <button
                            type="button"
                            onClick={() => openComposer()}
                            disabled={composeUnavailable}
                            aria-label={t('share_moment') || (language === 'zh' ? '发布动态' : 'Share a Moment')}
                            className="inline-flex min-h-11 items-center gap-2 rounded-full border border-[var(--color-border)] bg-[var(--color-bg-white)] px-4 py-2 text-[13px] font-bold text-[var(--color-text-main)] shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md"
                        >
                            <Camera size={16} className="text-[var(--color-primary)]" />
                            <span className="hidden sm:inline">{t('share_moment') || '发布动态'}</span>
                        </button>
                    </div>
                </div>

                {/* 主内容区 */}
                <div className="mx-auto w-full max-w-7xl px-4 pb-24 pt-5 md:px-6">
                    <div className="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)] xl:grid-cols-[340px_minmax(0,1fr)]">
                        {/* 侧边栏 */}
                        <div className="order-2 lg:order-1">
                            <MomentsSidebar posts={safePosts} onUsePrompt={openComposer} />
                        </div>

                        {/* 主 Feed */}
                        <div className="order-1 space-y-4 lg:order-2">
                            {!cloudMode&&(localReadFailed||localRetained)&&<div role="alert" className="rounded-2xl border border-[var(--color-border)] p-4 text-sm">
                                {localReadFailed?(language==='zh'?'本地动态读取失败，原始数据仍保留。':'Local moments could not be read. The original data was retained.'):(language==='zh'?'部分旧动态或草稿不可用，原始记录仍保留。':'Some retained moments or drafts are unavailable. The original records were kept.')}
                                <button type="button" className="ml-2 text-[var(--color-primary)]" onClick={refreshLocalMoments}>{language==='zh'?'重新读取':'Retry reading'}</button>
                            </div>}

                            <section className="overflow-hidden rounded-[28px] border border-[var(--color-border)] bg-[var(--color-bg-white)] shadow-sm">
                                <div className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-center md:px-6">
                                    {/* 快速发帖按钮 */}
                                    <button
                                        type="button"
                                        onClick={() => openComposer()}
                                        disabled={composeUnavailable}
                                        className="group flex flex-1 items-center gap-3 rounded-[22px] border border-[var(--color-border)] bg-[var(--color-bg-white)] p-3.5 text-left transition-all hover:-translate-y-0.5 hover:shadow-md"
                                    >
                                        <div className="h-10 w-10 flex-shrink-0 overflow-hidden rounded-[12px] bg-[var(--color-bg-active)]">
                                            {safeUserProfile.avatar ? (
                                                <img src={safeUserProfile.avatar} alt="you" className="h-full w-full object-cover" />
                                            ) : (
                                                <div className="flex h-full w-full items-center justify-center font-bold text-[var(--color-primary)]">
                                                    {getDisplayName(language).charAt(0)}
                                                </div>
                                            )}
                                        </div>
                                        <div className="flex-1 rounded-full bg-[var(--color-bg-app)] px-4 py-2.5 text-[14px] text-[var(--color-text-muted)] transition-colors group-hover:text-[var(--color-text-main)]">
                                            {t('share_thoughts') || (language === 'zh' ? '有什么想跟大家分享的？' : "What's on your mind today?")}
                                        </div>
                                    </button>

                                    {/* 快速动作按钮 */}
                                    <div className="flex flex-shrink-0 gap-2">
                                        <button
                                            type="button"
                                            aria-label={language === 'zh' ? '写下瞬间' : 'Write a scene'}
                                            disabled={composeUnavailable}
                                            onClick={() => openComposer(language === 'zh'
                                                ? '刚才有个瞬间突然让我想慢下来，于是决定先把它记住。'
                                                : 'A tiny moment slowed me down today, so I wanted to save it before it disappeared.'
                                            )}
                                            className="min-h-11 min-w-11 flex items-center gap-1.5 rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg-white)] px-3 py-2.5 text-[13px] text-[var(--color-text-muted)] transition-all hover:border-[var(--color-primary)]/30 hover:text-[var(--color-primary)]"
                                        >
                                            <ImageIcon size={15} />
                                            <span className="hidden xs:inline">{language === 'zh' ? '写瞬间' : 'Scene'}</span>
                                        </button>
                                        <button
                                            type="button"
                                            aria-label={language === 'zh' ? '发布心情' : 'Share a mood'}
                                            onClick={() => openComposer(language === 'zh'
                                                ? '今天最想分享的不是大事，而是那个让我一下开心起来的小细节。'
                                                : 'The thing I want to share most today is not a big event, but a tiny detail that lifted my mood.'
                                            )}
                                            className="min-h-11 min-w-11 flex items-center gap-1.5 rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg-white)] px-3 py-2.5 text-[13px] text-[var(--color-text-muted)] transition-all hover:border-[var(--color-primary)]/30 hover:text-[var(--color-primary)]"
                                        >
                                            <Smile size={15} />
                                            <span className="hidden xs:inline">{language === 'zh' ? '发心情' : 'Mood'}</span>
                                        </button>
                                    </div>
                                </div>
                            </section>

                            {/* AI 活跃通知条 */}
                            {!isLoading && !cloudMode && <AIActivityBanner posts={safePosts} language={language} />}

                            {/* 热门话题横向滚动 */}
                            {trendingTags.length > 0 && !activeHashtag && (
                                <div className="flex items-center gap-2 overflow-x-auto hide-scrollbar py-1">
                                    <span className="flex-shrink-0 text-[12px] font-semibold text-[var(--color-text-muted)]">
                                        <Hash size={12} className="inline" />
                                    </span>
                                    {trendingTags.map(tag => (
                                        <button
                                            key={tag}
                                            type="button"
                                            onClick={() => { setActiveHashtag(tag); setVisibleCount(10); }}
                                            className="flex-shrink-0 rounded-full border border-[var(--color-border)] bg-[var(--color-bg-white)] px-3 py-1 text-[12px] font-medium text-[var(--color-text-main)] transition-all hover:border-[var(--color-primary)]/30 hover:bg-[var(--color-primary)]/5 hover:text-[var(--color-primary)]"
                                        >
                                            {tag}
                                        </button>
                                    ))}
                                </div>
                            )}

                            {/* Tab 筛选条 */}
                            <div className="flex items-center justify-between gap-3">
                                <FeedTabs active={activeTab} onChange={tab => { setActiveTab(tab); setActiveHashtag(null); setVisibleCount(10); }} language={language} />
                                {/* 话题筛选状态 */}
                                {activeHashtag && (
                                    <div className="flex items-center gap-1.5">
                                        <span className="rounded-full bg-[var(--color-primary)]/10 px-3 py-1 text-[12px] font-semibold text-[var(--color-primary)]">
                                            {activeHashtag}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => { setActiveHashtag(null); setVisibleCount(10); }}
                                            className="rounded-full p-1 text-[var(--color-text-muted)] hover:text-[var(--color-text-main)]"
                                        >
                                            <X size={13} />
                                        </button>
                                    </div>
                                )}
                            </div>

                            {cloudMode && cloudScope && (
                                <button type="button" onClick={() => { setVisibleCount(10); void refreshMoments(); }}
                                    disabled={cloudFeedLoading || cloudMutating} aria-label={language === 'zh' ? '刷新云端动态' : 'Refresh cloud moments'}
                                    className="min-h-11 flex items-center gap-2 text-[13px] text-[var(--color-primary)] disabled:opacity-50">
                                    <RefreshCw size={15} />{language === 'zh' ? '刷新动态' : 'Refresh moments'}
                                </button>
                            )}
                            {cloudMode && cloudNeedsRefresh && <p className="text-[13px] text-[var(--color-text-muted)]">{language === 'zh' ? '操作结果未确认，请先刷新。' : 'A write was not confirmed. Refresh before retrying.'}</p>}
                            {cloudMode && cloudFeedError && (
                                <div
                                    role="alert"
                                    className="rounded-2xl border border-red-500/25 bg-red-500/8 px-4 py-3 text-[13px] text-red-600 dark:text-red-300"
                                >
                                    {language === 'zh' ? '云端动态暂时不可用' : 'Cloud moments are temporarily unavailable'}
                                    <span className="ml-1 opacity-75">{cloudFeedError}</span>
                                </div>
                            )}

                            {/* 帖子列表 */}
                            {isLoading ? (
                                <SkeletonList count={3} skeleton={SkeletonMomentCard} className="space-y-4" />
                            ) : filteredPosts.length === 0 ? (
                                <div className="flex flex-col items-center justify-center rounded-[28px] border border-dashed border-[var(--color-border)] bg-[var(--color-bg-white)] px-6 py-20 text-center">
                                    <div className="flex h-16 w-16 items-center justify-center rounded-[20px] bg-[var(--color-bg-app)] shadow-inner">
                                        <Camera size={28} className="text-[var(--color-text-muted)]" />
                                    </div>
                                    <h3 className="mt-4 text-[17px] font-bold text-[var(--color-text-main)]">
                                        {cloudFeedError
                                            ? (language === 'zh' ? '暂时无法加载动态' : 'Moments could not be loaded')
                                            : (activeHashtag
                                                ? (language === 'zh' ? `没有关于 ${activeHashtag} 的动态` : `No posts tagged ${activeHashtag}`)
                                                : (t('no_posts') || (language === 'zh' ? '还没有动态' : 'Nothing here yet')))}
                                    </h3>
                                    {cloudMode && cloudFeedCursor && (
                                        <button type="button" disabled={cloudFeedLoading || cloudMutating} onClick={handleLoadMore}
                                            className="mt-3 text-sm text-[var(--color-primary)]">{language === 'zh' ? '加载更多动态' : 'Load more moments'}</button>
                                    )}
                                    <p className="mt-2 max-w-xs text-[13px] leading-6 text-[var(--color-text-muted)]">
                                        {activeHashtag
                                            ? (language === 'zh' ? '换一个话题看看，或者自己发一条来开个头。' : 'Try another topic, or post something new to start the conversation.')
                                            : (t('be_first') || (language === 'zh' ? '成为第一个分享动态的人吧。' : 'Be the first to share a moment with your AI friends.'))}
                                    </p>
                                    <button
                                        type="button"
                                        onClick={() => openComposer()}
                                        disabled={composeUnavailable}
                                        className="mt-5 inline-flex items-center gap-2 rounded-full bg-[var(--color-primary)] px-5 py-2.5 text-[13px] font-bold text-[var(--color-on-primary)] transition-all hover:-translate-y-0.5"
                                    >
                                        <Camera size={15} />
                                        {t('share_moment') || (language === 'zh' ? '发布动态' : 'Share a Moment')}
                                    </button>
                                </div>
                            ) : (
                                <>
                                    <div className="space-y-4">
                                        {paginatedPosts.map((post, index) => (
                                            <div
                                                key={post.id}
                                                className="animate-fade-slide-up"
                                                style={{ animationDelay: `${Math.min(index, 4) * 80}ms` }}
                                            >
                                                <MomentCard
                                                    post={post}
                                                    onCommentClick={setSelectedPost}
                                                    onHashtagClick={tag => {
                                                        setActiveHashtag(tag);
                                                        setActiveTab('all');
                                                        setVisibleCount(10);
                                                    }}
                                                />
                                            </div>
                                        ))}
                                    </div>

                                    {filteredPosts.length > visibleCount || (cloudMode && cloudFeedCursor) ? (
                                        <button
                                            type="button"
                                            onClick={handleLoadMore}
                                            disabled={cloudMode && (cloudFeedLoading || cloudMutating)}
                                            className="flex w-full items-center justify-center gap-2 rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg-white)] py-3 text-[13px] font-semibold text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-bg-hover)] disabled:cursor-wait disabled:opacity-60"
                                        >
                                            <RefreshCw size={14} className={cloudMode && cloudFeedLoading ? 'animate-spin' : ''} />
                                            {t('load_more') || (language === 'zh' ? '加载更多' : 'Load more')}
                                            {filteredPosts.length > visibleCount && (
                                                <span className="text-[var(--color-text-light)]">
                                                    ({filteredPosts.length - visibleCount} {language === 'zh' ? '条' : 'left'})
                                                </span>
                                            )}
                                        </button>
                                    ) : filteredPosts.length > 0 && visibleCount >= filteredPosts.length && (
                                        <div className="py-4 text-center text-[12px] text-[var(--color-text-muted)]">
                                            {language === 'zh' ? '已经到底啦 ·  · ' : 'You\'ve seen it all · · ·'}
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    </div>
                </div>
            </div>

            {/* 发帖弹窗 */}
            <PostComposer
                isOpen={showComposer}
                onClose={closeComposer}
                initialPrompt={composerPrompt}
            />

            {/* 评论弹窗 */}
            {activeSelection && (
                <CommentsSheet
                    key={activeSelection.id}
                    post={activeSelection}
                    onClose={() => setSelectedPost(null)}
                />
            )}
        </div>
    );
}
