import React, { createContext, useContext, useCallback, useRef, useMemo, useState } from 'react';
import { getCheckInStatus as resolveCheckInStatus } from '../utils/checkInStatus';

const SocialContext = createContext();
const SOCIAL_KEY = 'chat-buddy-social';

// eslint-disable-next-line react-refresh/only-export-components
export const useSocial = () => {
    const context = useContext(SocialContext);
    if (!context) throw new Error('useSocial must be used within a SocialProvider');
    return context;
};

// Default social data
const DEFAULT_SOCIAL_DATA = {
    intimacy: {}, // { personaId: number (0-100) }
    achievements: [], // [{ id, name, unlockedAt, personaId? }]
    checkIns: [], // [{ date: 'YYYY-MM-DD', points }]
    points: 0,
    gifts: [], // [{ id, recipientId, giftType, sentAt }]
    streakDays: 0,
    lastCheckIn: null,
    dailyTasks: { date: '', completed: [], progress: {} }
};

// Daily task definitions
const CHECK_IN_TASK = { id: 'task_checkin', icon: '📅', points: 0, target: 1, unit: 'checkin' };
const GIFT_TASK = { id: 'task_gift', icon: '🎁', points: 10, target: 1, unit: 'gift' };
const DAILY_TASKS = [
    CHECK_IN_TASK,
    { id: 'task_messages', icon: '💬', points: 20, target: 5, unit: 'messages' },
    { id: 'task_game', icon: '🎮', points: 30, target: 1, unit: 'game' },
    { id: 'task_sticker', icon: '😄', points: 15, target: 1, unit: 'sticker' },
    GIFT_TASK,
    { id: 'task_chat3', icon: '👥', points: 50, target: 3, unit: 'characters' },
];

// Achievement definitions
const ACHIEVEMENTS = [
    { id: 'first_chat', name: '初次对话', name_en: 'First Chat', desc: '和AI开始第一次对话', points: 10 },
    { id: 'chat_master', name: '聊天达人', name_en: 'Chat Master', desc: '发送100条消息', points: 50 },
    { id: 'group_creator', name: '群聊创建者', name_en: 'Group Creator', desc: '创建第一个群聊', points: 20 },
    { id: 'early_bird', name: '早起的鸟', name_en: 'Early Bird', desc: '早上6点前签到', points: 30 },
    { id: 'night_owl', name: '夜猫子', name_en: 'Night Owl', desc: '凌晨12点后聊天', points: 30 },
    { id: 'streak_7', name: '周连续签到', name_en: '7 Day Streak', desc: '连续签到7天', points: 100 },
    { id: 'streak_30', name: '月连续签到', name_en: '30 Day Streak', desc: '连续签到30天', points: 500 },
    { id: 'best_friend', name: '最佳好友', name_en: 'Best Friend', desc: '与一个AI亲密度达到100', points: 200 },
    { id: 'gift_giver', name: '送礼达人', name_en: 'Gift Giver', desc: '送出10个礼物', points: 50 },
    { id: 'social_butterfly', name: '社交达人', name_en: 'Social Butterfly', desc: '和5个不同的AI聊天', points: 80 },
    { id: 'moment_star', name: '朋友圈之星', name_en: 'Moment Star', desc: '发布10条动态', points: 60 },
];

// Gift definitions
const GIFTS = [
    { id: 'flower', name: '鲜花', name_en: 'Flower', emoji: '🌹', intimacyBoost: 5, cost: 10 },
    { id: 'cake', name: '蛋糕', name_en: 'Cake', emoji: '🎂', intimacyBoost: 10, cost: 20 },
    { id: 'heart', name: '爱心', name_en: 'Heart', emoji: '❤️', intimacyBoost: 15, cost: 30 },
    { id: 'star', name: '星星', name_en: 'Star', emoji: '⭐', intimacyBoost: 20, cost: 50 },
    { id: 'diamond', name: '钻石', name_en: 'Diamond', emoji: '💎', intimacyBoost: 50, cost: 100 },
    { id: 'crown', name: '皇冠', name_en: 'Crown', emoji: '👑', intimacyBoost: 100, cost: 200 },
];

function readSocialSnapshot() {
    try {
        const raw = window.localStorage.getItem(SOCIAL_KEY);
        const data = raw === null ? DEFAULT_SOCIAL_DATA : JSON.parse(raw);
        if (data && typeof data === 'object' && !Array.isArray(data)) {
            return { raw, data };
        }
    } catch {
        // An unreadable snapshot is not equivalent to an empty account.
    }
    return { raw: undefined, data: DEFAULT_SOCIAL_DATA };
}

function isCurrentSnapshot(snapshot) {
    if (snapshot.raw === undefined) return false;
    try {
        return window.localStorage.getItem(SOCIAL_KEY) === snapshot.raw;
    } catch {
        return false;
    }
}

function dailyTasksFor(tasks, today) {
    return tasks?.date === today ? tasks : {
        date: today, completed: [], progress: {},
    };
}

function withTaskProgress(data, task, increment, today) {
    const dt = dailyTasksFor(data.dailyTasks, today);
    if (dt.completed.includes(task.id)) return data;
    const progress = Math.min((dt.progress[task.id] || 0) + increment, task.target);
    const completed = progress >= task.target;
    return {
        ...data,
        dailyTasks: {
            ...dt,
            progress: { ...dt.progress, [task.id]: progress },
            completed: completed ? [...dt.completed, task.id] : dt.completed,
        },
        points: completed && task.points > 0 ? data.points + task.points : data.points,
    };
}

function withIntimacy(data, personaId, amount) {
    return {
        ...data,
        intimacy: {
            ...data.intimacy,
            [personaId]: Math.min(100, (data.intimacy[personaId] || 0) + amount),
        },
    };
}

function withAchievement(data, achievement, personaId, unlockedAt) {
    if (data.achievements.some(a => a.id === achievement.id)) return data;
    return {
        ...data,
        achievements: [...data.achievements, { id: achievement.id, personaId, unlockedAt }],
        points: data.points + achievement.points,
    };
}

const CHAT_INTIMACY_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes

export const SocialProvider = ({ children }) => {
    const [snapshot, setSnapshot] = useState(readSocialSnapshot);
    const { data: socialData } = snapshot;
    const committed = useRef(snapshot);

    // All writers of this key share the latest committed snapshot, even before
    // React rerenders. Never write from a React updater (it may execute twice).
    const commitSocial = useCallback((update) => {
        const previous = committed.current;
        const unavailable = { ok: false, reason: 'snapshot_unavailable' };
        if (previous.raw === undefined) return unavailable;
        let next;
        let result;
        try {
            const change = update(previous.data);
            result = change.result;
            if (change.data === previous.data) {
                return isCurrentSnapshot(previous) ? { ok: true, result } : unavailable;
            }
            next = { raw: JSON.stringify(change.data), data: change.data };
            // Reject known drift before replacing the full value. This is not
            // a compare-and-swap with another tab.
            if (!isCurrentSnapshot(previous)) return unavailable;
            window.localStorage.setItem(SOCIAL_KEY, next.raw);
        } catch {
            return { ok: false, reason: 'save_failed' };
        }

        committed.current = next;
        setSnapshot(next);
        return { ok: true, result };
    }, []);

    const setSocialData = useCallback(update => (
        commitSocial(data => ({ data: update(data) }))
    ), [commitSocial]);

    // T06: Cooldown map for chat-based intimacy gain
    const chatIntimacyCooldowns = useRef(new Map());

    // ========== Intimacy System ==========

    const getIntimacy = useCallback((personaId) => {
        return socialData.intimacy[personaId] || 0;
    }, [socialData.intimacy]);

    const addIntimacy = useCallback((personaId, amount = 1) => (
        setSocialData(prev => withIntimacy(prev, personaId, amount)).ok
    ), [setSocialData]);

    // T06: Chat-based intimacy gain with cooldown
    const addChatIntimacy = useCallback((personaId) => {
        const now = Date.now();
        const lastGain = chatIntimacyCooldowns.current.get(personaId) || 0;
        if (now - lastGain < CHAT_INTIMACY_COOLDOWN_MS) return;
        if (addIntimacy(personaId, 1)) {
            chatIntimacyCooldowns.current.set(personaId, now);
        }
    }, [addIntimacy]);

    const getIntimacyLevel = useCallback((personaId) => {
        const intimacy = getIntimacy(personaId);
        if (intimacy >= 80) return { level: 5, name: '挚友', name_en: 'Soulmate', color: '#FFD700' };
        if (intimacy >= 60) return { level: 4, name: '密友', name_en: 'Close Friend', color: '#FF69B4' };
        if (intimacy >= 40) return { level: 3, name: '好友', name_en: 'Good Friend', color: '#4ECDC4' };
        if (intimacy >= 20) return { level: 2, name: '朋友', name_en: 'Friend', color: '#87CEEB' };
        return { level: 1, name: '相识', name_en: 'Acquaintance', color: '#C0C0C0' };
    }, [getIntimacy]);

    // ========== Achievement System ==========

    const unlockAchievement = useCallback((achievementId, personaId = null) => {
        const achievement = ACHIEVEMENTS.find(a => a.id === achievementId);
        if (!achievement) return false;

        const unlockedAt = new Date().toISOString();
        const commit = commitSocial(data => {
            const next = withAchievement(data, achievement, personaId, unlockedAt);
            return { data: next, result: next === data ? false : achievement };
        });
        return commit.ok && commit.result;
    }, [commitSocial]);

    const hasAchievement = useCallback((achievementId) => {
        return socialData.achievements.some(a => a.id === achievementId);
    }, [socialData.achievements]);

    const getAchievements = useCallback(() => {
        return ACHIEVEMENTS.map(a => ({
            ...a,
            unlocked: socialData.achievements.some(ua => ua.id === a.id),
            unlockedAt: socialData.achievements.find(ua => ua.id === a.id)?.unlockedAt
        }));
    }, [socialData.achievements]);

    // ========== Daily Check-in ==========

    const getCheckInStatus = useCallback((today) => (
        isCurrentSnapshot(snapshot) ? resolveCheckInStatus(snapshot.data, today) : 'unavailable'
    ), [snapshot]);

    const checkIn = useCallback(() => {
        const now = new Date();
        const today = now.toISOString().split('T')[0];
        const commit = commitSocial(data => {
            const status = resolveCheckInStatus(data, today);
            if (status !== 'pending') {
                return {
                    data,
                    result: {
                        success: false,
                        reason: status === 'complete' ? 'already_checked_in' : 'checkin_unavailable',
                    },
                };
            }

            const yesterday = new Date(now);
            yesterday.setUTCDate(yesterday.getUTCDate() - 1);
            const yesterdayStr = yesterday.toISOString().split('T')[0];
            const streak = data.lastCheckIn === yesterdayStr ? data.streakDays + 1 : 1;
            const points = 10 + Math.min(streak * 2, 20);
            let next = {
                ...data,
                checkIns: [...data.checkIns, { date: today, points }],
                points: data.points + points,
                streakDays: streak,
                lastCheckIn: today,
            };

            const rewards = [];
            if (streak >= 7) rewards.push('streak_7');
            if (streak >= 30) rewards.push('streak_30');
            if (now.getHours() < 6) rewards.push('early_bird');
            for (const id of rewards) {
                const reward = ACHIEVEMENTS.find(achievement => achievement.id === id);
                next = withAchievement(next, reward, null, now.toISOString());
            }

            return {
                data: withTaskProgress(next, CHECK_IN_TASK, 1, today),
                result: { success: true, points, streak },
            };
        });
        if (commit.ok) return commit.result;
        return {
            success: false,
            reason: commit.reason === 'snapshot_unavailable' ? 'checkin_unavailable' : 'checkin_save_failed',
        };
    }, [commitSocial]);

    const hasCheckedInToday = useCallback(() => {
        const today = new Date().toISOString().split('T')[0];
        return socialData.lastCheckIn === today;
    }, [socialData.lastCheckIn]);

    // ========== Gift System ==========

    const sendGift = useCallback((recipientId, giftId) => {
        const gift = GIFTS.find(g => g.id === giftId);
        if (!gift) return { success: false, reason: 'invalid_gift' };
        const sentAt = new Date().toISOString();
        const today = sentAt.slice(0, 10);

        const commit = commitSocial(data => {
            const dt = dailyTasksFor(data.dailyTasks, today);
            if (!Number.isFinite(data.points) || !Array.isArray(data.gifts)
                || !Array.isArray(data.achievements) || !data.intimacy
                || typeof data.intimacy !== 'object' || Array.isArray(data.intimacy)
                || !Array.isArray(dt.completed) || !dt.progress
                || typeof dt.progress !== 'object' || Array.isArray(dt.progress)) {
                return { data, result: { success: false, reason: 'gift_storage_unavailable' } };
            }
            if (data.points < gift.cost) {
                return { data, result: { success: false, reason: 'insufficient_points' } };
            }

            let next = withIntimacy({
                ...data,
                points: data.points - gift.cost,
                gifts: [...data.gifts, { id: giftId, recipientId, sentAt }],
            }, recipientId, gift.intimacyBoost);
            if (next.gifts.length >= 10) {
                const reward = ACHIEVEMENTS.find(achievement => achievement.id === 'gift_giver');
                next = withAchievement(next, reward, null, sentAt);
            }
            return {
                data: withTaskProgress(next, GIFT_TASK, 1, today),
                result: { success: true, gift, newIntimacy: next.intimacy[recipientId] },
            };
        });
        if (commit.ok) return commit.result;
        return {
            success: false,
            reason: commit.reason === 'snapshot_unavailable' ? 'gift_storage_unavailable' : 'gift_save_failed',
        };
    }, [commitSocial]);

    const getGiftHistory = useCallback((recipientId = null) => {
        if (recipientId) {
            return socialData.gifts.filter(g => g.recipientId === recipientId);
        }
        return socialData.gifts;
    }, [socialData.gifts]);

    // ========== Points ==========

    const addPoints = useCallback((amount) => {
        setSocialData(prev => ({
            ...prev,
            points: prev.points + amount
        }));
    }, [setSocialData]);

    // ========== Daily Task System ==========

    const getDailyTasks = useCallback(() => {
        const today = new Date().toISOString().split('T')[0];
        const dt = dailyTasksFor(socialData.dailyTasks, today);
        return DAILY_TASKS.map(task => ({
            ...task,
            progress: dt.progress[task.id] || 0,
            completed: dt.completed.includes(task.id),
            claimed: dt.completed.includes(task.id),
        }));
    }, [socialData.dailyTasks]);

    // Update task progress. Automatically completes and awards points when target reached.
    const updateTaskProgress = useCallback((taskId, increment = 1) => {
        const task = DAILY_TASKS.find(t => t.id === taskId);
        if (!task) return;
        const today = new Date().toISOString().split('T')[0];
        setSocialData(prev => withTaskProgress(prev, task, increment, today));
    }, [setSocialData]);

    const getDailyTaskProgress = useCallback(() => {
        const tasks = getDailyTasks();
        const completed = tasks.filter(t => t.completed).length;
        const totalPoints = tasks.filter(t => t.completed).reduce((sum, t) => sum + t.points, 0);
        return { completed, total: tasks.length, totalPoints };
    }, [getDailyTasks]);

    const value = useMemo(() => ({
        // Data
        socialData,
        points: socialData.points,
        streakDays: socialData.streakDays,

        // Intimacy
        getIntimacy,
        addIntimacy,
        addChatIntimacy,
        getIntimacyLevel,

        // Achievements
        achievements: ACHIEVEMENTS,
        unlockAchievement,
        hasAchievement,
        getAchievements,

        // Check-in
        getCheckInStatus,
        checkIn,
        hasCheckedInToday,

        // Gifts
        gifts: GIFTS,
        sendGift,
        getGiftHistory,

        // Points
        addPoints,

        // Daily Tasks
        dailyTaskDefs: DAILY_TASKS,
        getDailyTasks,
        updateTaskProgress,
        getDailyTaskProgress,
    }), [
        socialData,
        getIntimacy,
        addIntimacy,
        addChatIntimacy,
        getIntimacyLevel,
        unlockAchievement,
        hasAchievement,
        getAchievements,
        getCheckInStatus,
        checkIn,
        hasCheckedInToday,
        sendGift,
        getGiftHistory,
        addPoints,
        getDailyTasks,
        updateTaskProgress,
        getDailyTaskProgress,
    ]);

    return (
        <SocialContext.Provider value={value}>
            {children}
        </SocialContext.Provider>
    );
};
