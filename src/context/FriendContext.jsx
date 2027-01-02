import React, { createContext, useContext, useCallback, useMemo, useEffect, useState } from 'react';
import { ACTIVITY_TYPES, getProjectedMeta, mutateFriendData, readFriendDataSnapshot } from '../services/storage/friendDataStore';
import { FRIEND_DATA_KEY, FRIEND_DATA_CHANGE, FRIEND_DATA_CHANNEL, receiveFriendDataChange } from '../services/storage/friendDataAuthority';

const FriendContext = createContext();

// eslint-disable-next-line react-refresh/only-export-components
export const useFriend = () => {
    const context = useContext(FriendContext);
    if (!context) throw new Error('useFriend must be used within a FriendProvider');
    return context;
};

// Default signatures for AI friends (used when no custom signature)
const DEFAULT_SIGNATURES = {
    'ai-1': { en: 'Dreaming under the stars ✨', zh: '在星空下做梦 ✨' },
    'ai-2': { en: 'Coding something cool 🎮', zh: '正在写很酷的代码 🎮' },
    'ai-3': { en: 'Cooking up something yummy! 🍰', zh: '正在做美味的食物！🍰' },
    'ai-4': { en: 'Lost in a good book 📖', zh: '沉浸在好书之中 📖' },
    'ai-5': { en: 'Ready for a workout! 💪', zh: '准备好锻炼了！💪' },
    'ai-miku': { en: 'Singing my heart out! ♪', zh: '用心歌唱！♪' },
    'ai-rem': { en: 'Here to serve, Master 🫖', zh: '主人，我在这里为您服务 🫖' },
    'ai-rin': { en: 'Perfecting my craft 💎', zh: '追求完美 💎' },
    'ai-naruto': { en: 'Training to be Hokage! 🍥', zh: '朝着火影的目标训练！🍥' },
    'ai-l': { en: 'Thinking... probability: 97% 🔍', zh: '思考中...概率：97% 🔍' },
    'ai-zerotwo': { en: 'Looking for my Darling 🌸', zh: '寻找我的Darling 🌸' },
    'ai-asuna': { en: 'Ready for adventure ⚔️', zh: '准备好冒险了 ⚔️' },
    'ai-gojo': { en: 'The strongest is here 😎', zh: '最强的人来了 😎' },
    'agent-coder': { en: 'Ready to debug your code 💻', zh: '准备好调试你的代码 💻' },
    'agent-muse': { en: 'Crafting words into magic ✍️', zh: '将文字变成魔法 ✍️' },
    'agent-scholar': { en: 'Searching for truth 🔬', zh: '探索真理 🔬' },
    'agent-sensei': { en: 'What do you want to learn today? 📚', zh: '今天想学什么？📚' },
    'agent-aurora': { en: 'Here to listen 💗', zh: '在这里倾听 💗' },
    'agent-pixel': { en: 'Creating visual magic 🎨', zh: '创造视觉魔法 🎨' }
};

const UNREADABLE_VIEW = Object.freeze({ groups: [], friendMeta: {}, interactions: {} });
function readState() {
    try { return { snapshot: readFriendDataSnapshot(), friendDataReadFailed: false }; }
    catch { return { snapshot: null, friendDataReadFailed: true }; }
}

export const FriendProvider = ({ children }) => {
    const [{ snapshot, friendDataReadFailed }, publish] = useState(readState);
    const view = snapshot?.view || UNREADABLE_VIEW;
    const { groups, friendMeta, interactions, unavailableGroups, hasRetainedIssues } = view;
    const retryFriendDataRead = useCallback(() => {
        const state = readState();
        publish(state);
        return state.snapshot;
    }, []);

    useEffect(() => {
        const refresh = () => retryFriendDataRead();
        const storageChanged = event => { if (event.key === FRIEND_DATA_KEY || event.key === null) refresh(); };
        const visible = () => { if (!document.hidden) refresh(); };
        globalThis.addEventListener(FRIEND_DATA_CHANGE, refresh);
        globalThis.addEventListener('storage', storageChanged);
        globalThis.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', visible);
        let channel;
        try {
            if (typeof BroadcastChannel === 'function') {
                channel = new BroadcastChannel(FRIEND_DATA_CHANNEL);
                channel.onmessage = event => { if (receiveFriendDataChange(event.data)) refresh(); };
            }
        } catch { /* native storage events and focus refresh still work */ }
        return () => {
            globalThis.removeEventListener(FRIEND_DATA_CHANGE, refresh);
            globalThis.removeEventListener('storage', storageChanged);
            globalThis.removeEventListener('focus', refresh);
            document.removeEventListener('visibilitychange', visible);
            channel?.close();
        };
    }, [retryFriendDataRead]);

    // All commands return durable receipts. Forms may pass the snapshot they
    // opened with and cancel a pending native lock on unmount or cancellation.
    const submit = useCallback((operation, opened = snapshot, signal) =>
        mutateFriendData(opened, operation, signal), [snapshot]);
    const addGroup = useCallback((name, name_en, color, icon, opened, signal) =>
        submit({ kind: 'addGroup', fields: { name, name_en: name_en || name, color: color || '#808080', icon: icon || '📁' } }, opened, signal), [submit]);
    const updateGroup = useCallback((id, fields, opened, signal) =>
        submit({ kind: 'updateGroup', id, fields }, opened, signal), [submit]);
    const deleteGroup = useCallback((id, opened, signal) =>
        submit({ kind: 'deleteGroup', id }, opened, signal), [submit]);
    const toggleStar = useCallback((id, opened, signal) =>
        submit({ kind: 'meta', id, field: 'starred', toggle: true }, opened, signal), [submit]);
    const setStarred = useCallback((id, value, opened, signal) =>
        submit({ kind: 'meta', id, field: 'starred', value }, opened, signal), [submit]);
    const togglePinned = useCallback((id, opened, signal) =>
        submit({ kind: 'meta', id, field: 'pinned', toggle: true }, opened, signal), [submit]);
    const setRemark = useCallback((id, remark, opened, signal) =>
        submit({ kind: 'meta', id, field: 'remark', value: typeof remark === 'string' ? remark.slice(0, 20) : remark }, opened, signal), [submit]);
    const setSignature = useCallback((id, signature, opened, signal) =>
        submit({ kind: 'meta', id, field: 'signature', value: typeof signature === 'string' ? signature.slice(0, 50) : signature }, opened, signal), [submit]);
    const setFriendGroup = useCallback((id, groupId, opened, signal) =>
        submit({ kind: 'meta', id, field: 'groupId', value: groupId }, opened, signal), [submit]);
    const recordInteraction = useCallback((id, type, opened, signal) =>
        submit({ kind: 'interaction', id, type }, opened, signal), [submit]);

    const getFriendMeta = useCallback(friendId => getProjectedMeta(view, friendId), [view]);
    const getDisplayName = useCallback((friend, language = 'en') => {
        const remark = getFriendMeta(friend.id).remark;
        return remark || (language === 'zh' ? (friend.name_zh || friend.name) : friend.name) || '';
    }, [getFriendMeta]);
    const getFriendGroup = useCallback(friendId => {
        const groupId = getFriendMeta(friendId).groupId;
        return groups.find(group => group.id === groupId) || null;
    }, [getFriendMeta, groups]);
    const getFriendsInGroup = useCallback((groupId, allFriends) =>
        allFriends.filter(friend => getFriendMeta(friend.id).groupId === groupId), [getFriendMeta]);
    const getStarredFriends = useCallback(allFriends =>
        allFriends.filter(friend => getFriendMeta(friend.id).starred), [getFriendMeta]);
    const getUngroupedFriends = useCallback(allFriends =>
        allFriends.filter(friend => !getFriendMeta(friend.id).groupId), [getFriendMeta]);
    const getSignature = useCallback((friendId, language = 'en') => {
        const signature = getFriendMeta(friendId).signature;
        if (signature) return signature;
        const defaultSig = Object.hasOwn(DEFAULT_SIGNATURES, friendId) ? DEFAULT_SIGNATURES[friendId] : null;
        if (defaultSig) return language === 'zh' ? defaultSig.zh : defaultSig.en;
        return language === 'zh' ? '这个AI很神秘，什么都没写~' : 'This AI is mysterious...';
    }, [getFriendMeta]);

    const getRecentActivity = useCallback((friendId, language = 'en') => {
        const friendInteractions = Object.hasOwn(interactions, friendId) ? interactions[friendId] : [];
        if (friendInteractions.length === 0) return null;

        const latest = friendInteractions[0];
        const activity = Object.hasOwn(ACTIVITY_TYPES, latest.type) ? ACTIVITY_TYPES[latest.type] : null;
        if (!activity) return null;

        const timestamp = new Date(latest.timestamp);
        const now = new Date();
        const diffMs = now - timestamp;
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffMs / 86400000);

        let timeAgo;
        if (language === 'zh') {
            if (diffMins < 1) timeAgo = '刚刚';
            else if (diffMins < 60) timeAgo = `${diffMins}分钟前`;
            else if (diffHours < 24) timeAgo = `${diffHours}小时前`;
            else if (diffDays < 7) timeAgo = `${diffDays}天前`;
            else timeAgo = timestamp.toLocaleDateString('zh-CN');
        } else {
            if (diffMins < 1) timeAgo = 'just now';
            else if (diffMins < 60) timeAgo = `${diffMins}m ago`;
            else if (diffHours < 24) timeAgo = `${diffHours}h ago`;
            else if (diffDays < 7) timeAgo = `${diffDays}d ago`;
            else timeAgo = timestamp.toLocaleDateString('en-US');
        }

        return {
            text: language === 'zh' ? activity.zh : activity.en,
            timeAgo,
            timestamp: latest.timestamp
        };
    }, [interactions]);

    const getFriendSubtitle = useCallback((friendId, language = 'en') => ({
        signature: getSignature(friendId, language), recentActivity: getRecentActivity(friendId, language),
    }), [getSignature, getRecentActivity]);

    const value = useMemo(() => ({
        friendSnapshot: snapshot, friendDataReadFailed, retryFriendDataRead, unavailableGroups, hasRetainedIssues,
        groups, friendMeta, interactions, addGroup, updateGroup, deleteGroup,
        getFriendMeta, toggleStar, setStarred, setRemark, setFriendGroup, togglePinned,
        getDisplayName, getFriendGroup, getFriendsInGroup, getStarredFriends, getUngroupedFriends,
        getSignature, setSignature, recordInteraction, getRecentActivity, getFriendSubtitle,
    }), [snapshot, friendDataReadFailed, retryFriendDataRead, unavailableGroups, hasRetainedIssues, groups, friendMeta, interactions,
        addGroup, updateGroup, deleteGroup, getFriendMeta, toggleStar, setStarred, setRemark, setFriendGroup, togglePinned,
        getDisplayName, getFriendGroup, getFriendsInGroup, getStarredFriends, getUngroupedFriends,
        getSignature, setSignature, recordInteraction, getRecentActivity, getFriendSubtitle]);
    return <FriendContext.Provider value={value}>{children}</FriendContext.Provider>;
};
