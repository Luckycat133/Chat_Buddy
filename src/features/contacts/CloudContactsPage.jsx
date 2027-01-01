import React, { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, Search, Users } from 'lucide-react';
import { configuredCloudBaseUrl, loadTokensForBase } from '../../api/cloud-session';
import { useLanguage } from '../../context/LanguageContext';
import { useCloudAccountScope } from '../chat/hooks/useCloudConversationScope';
import { createCloudContactsSession } from './cloudContactsSession';

const text = {
    en: {
        title: 'Cloud contacts', refresh: 'Refresh cloud contacts', search: 'Search cloud contacts',
        signIn: 'Sign in to view cloud contacts.', loading: 'Loading cloud contacts…',
        acceptedTitle: 'Accepted friends', directoryTitle: 'Directory and other contacts', requestsTitle: 'Friend requests',
        emptyAccepted: 'No accepted friends returned.', emptyDirectory: 'No other contacts returned.',
        emptyRequests: 'No friend requests returned.', accepted: 'Accepted friend', directory: 'Directory contact',
        requested: 'Relationship requested', pending: 'Request pending', declined: 'Declined relationship',
        deleted: 'Former contact', blocked: 'Blocked relationship', conflict: 'Conflicting relationship records',
        unavailable: 'Actor unavailable', outside: 'Contact outside this directory', character: 'Character', human: 'Human',
        incoming: 'Incoming request', outgoing: 'Outgoing request', send: 'Send friend request',
        accept: 'Accept', decline: 'Decline', ignore: 'Ignore', cancel: 'Cancel request', remove: 'Remove friend',
        block: 'Block contact', unblock: 'Release my block', chats: 'Open chats',
        limit: 'The server returned its latest 200 relationships or requests. Older records may not be listed; new requests are disabled until the available state is complete.',
        scope: 'The directory is not a list of friends. Local groups, remarks, affinity and direct-chat creation are not synchronized from this screen.',
        requestNotice: 'The server acknowledged the request operation. Check the current request list.',
        decisionNotice: 'The server reports request status:', relationshipNotice: 'The server reports relationship state:',
        refreshBeforeRetry: 'Refresh the contacts before trying another action.', uncertain: 'The server outcome is unconfirmed.',
        groupUnavailable: 'Friend groups are local-only in this Web client.', back: 'Back to cloud contacts',
        confirmRemove: name => `Remove friendship with ${name} on the server?`,
        confirmBlock: name => `Block contact with ${name} on the server?`,
        confirmUnblock: name => `Release only your own block of ${name}? Another block may remain.`,
        requestStatus: { pending: 'Pending', accepted: 'Accepted', declined: 'Declined', ignored: 'Ignored', cancelled: 'Cancelled', expired: 'Expired' },
    },
    zh: {
        title: '云端联系人', refresh: '刷新云端联系人', search: '搜索云端联系人',
        signIn: '登录后查看云端联系人。', loading: '正在加载云端联系人…',
        acceptedTitle: '已接受的好友', directoryTitle: '通讯录与其他联系人', requestsTitle: '好友申请',
        emptyAccepted: '暂无返回的已接受好友。', emptyDirectory: '暂无返回的其他联系人。',
        emptyRequests: '暂无返回的好友申请。', accepted: '已接受好友', directory: '通讯录联系人',
        requested: '关系申请中', pending: '申请待处理', declined: '已拒绝的关系', deleted: '曾经的联系人',
        blocked: '关系已屏蔽', conflict: '关系记录存在冲突', unavailable: '联系人不可用',
        outside: '不在当前通讯录的联系人', character: '角色', human: '真人',
        incoming: '收到的申请', outgoing: '发出的申请', send: '发送好友申请', accept: '接受', decline: '拒绝',
        ignore: '忽略', cancel: '取消申请', remove: '删除好友', block: '屏蔽联系人', unblock: '解除我自己的屏蔽', chats: '打开聊天列表',
        limit: '服务端仅返回最近200条关系或申请。更早记录可能未列出；当前记录不完整时不发起新申请。',
        scope: '通讯录不等于好友列表。本页面不把本地分组、备注、亲密度或创建私聊伪装成云端操作。',
        requestNotice: '服务端已确认收到申请操作。请查看当前申请列表。',
        decisionNotice: '服务端返回申请状态：', relationshipNotice: '服务端返回关系状态：',
        refreshBeforeRetry: '请先刷新联系人，再尝试其他操作。', uncertain: '服务端操作结果尚未确认。',
        groupUnavailable: '此Web客户端的好友分组仅保存在本地。', back: '返回云端联系人',
        confirmRemove: name => `确认在服务端删除与 ${name} 的好友关系？`,
        confirmBlock: name => `确认在服务端屏蔽 ${name}？`,
        confirmUnblock: name => `仅解除你自己对 ${name} 的屏蔽？对方的屏蔽可能仍然存在。`,
        requestStatus: { pending: '待处理', accepted: '已接受', declined: '已拒绝', ignored: '已忽略', cancelled: '已取消', expired: '已过期' },
    },
};

function contactName(actor, peerId, t) {
    return actor?.publicName?.trim() || `${t.outside} · ${peerId.slice(-8)}`;
}
const actionClass = 'min-h-10 rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-sm font-medium text-[var(--color-primary)] disabled:opacity-50';
function Action({ children, disabled, onClick }) {
    return <button type="button" className={actionClass} disabled={disabled} onClick={onClick}>{children}</button>;
}
function ContactCard({ contact, name, disabled, t, mutate }) {
    const { actor, peerId, relationship, state, canRequest, conflict } = contact;
    const relationAction = (action, question) => {
        if (window.confirm(question(name))) void mutate({ type: 'relationship', id: relationship.id, action });
    };
    return <article aria-label={name} className="rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-white)] p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
                <h3 className="break-words font-semibold">{name}</h3>
                <p className="text-sm text-[var(--color-text-muted)]"><span>{t[state]}</span>{actor && <span> · {t[actor.type]}</span>}</p>
                {actor && actor.status !== 'active' && <p className="text-sm text-[var(--color-text-muted)]">{t.unavailable}</p>}
                {conflict && state !== 'conflict' && <p className="text-sm text-[var(--color-text-muted)]">{t.conflict}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
                {canRequest && <Action disabled={disabled} onClick={() => void mutate({ type: 'request', peerId })}>{t.send}</Action>}
                {relationship && state === 'accepted' && <>
                    <Action disabled={disabled} onClick={() => relationAction('delete', t.confirmRemove)}>{t.remove}</Action>
                    <Action disabled={disabled} onClick={() => relationAction('block', t.confirmBlock)}>{t.block}</Action>
                </>}
                {relationship && state === 'blocked' &&
                    <Action disabled={disabled} onClick={() => relationAction('unblock', t.confirmUnblock)}>{t.unblock}</Action>}
            </div>
        </div>
    </article>;
}

function RequestCard({ row, name, contact, t, disabled, mutate }) {
    const direction = row.direction === 'incoming' ? t.incoming : t.outgoing;
    const pending = row.status === 'pending';
    const cannotAccept = !contact || contact.conflict || contact.state === 'blocked' ||
        Boolean(contact.actor && contact.actor.status !== 'active');
    const decide = decision => void mutate({ type: 'decision', id: row.id, decision });
    return <article aria-label={`${direction}: ${name}`} className="rounded-xl border border-[var(--color-border)] p-4">
        <h3 className="break-words font-semibold">{name}</h3>
        <p className="text-sm text-[var(--color-text-muted)]">{direction} · {t.requestStatus[row.status]}</p>
        {row.note && <p className="mt-2 whitespace-pre-wrap break-words text-sm">{row.note}</p>}
        {pending && <div className="mt-3 flex flex-wrap gap-2">
            {row.direction === 'incoming' ? <>
                <Action disabled={disabled || cannotAccept} onClick={() => decide('accepted')}>{t.accept}</Action>
                <Action disabled={disabled} onClick={() => decide('declined')}>{t.decline}</Action>
                <Action disabled={disabled} onClick={() => decide('ignored')}>{t.ignore}</Action>
            </> : <Action disabled={disabled} onClick={() => decide('cancelled')}>{t.cancel}</Action>}
        </div>}
    </article>;
}

function ContactView({ state, session, t }) {
    const [search, setSearch] = useState('');
    const { snapshot, busy, status, error, notice, generation, uncertain } = state;
    const mutate = intent => session.mutate(generation, intent);
    const contacts = snapshot?.contacts ?? [];
    // Public names are not unique actor identities. Disambiguate collisions
    // using the already-authorized ID, never a guessed profile or local remark.
    const names = new Map(), counts = new Map();
    for (const row of contacts) {
        const name = contactName(row.actor, row.peerId, t);
        names.set(row.peerId, name);
        counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const row of contacts) {
        const name = names.get(row.peerId);
        if (counts.get(name) > 1) names.set(row.peerId, `${name} · ${row.peerId}`);
    }
    const visible = contacts.filter(row => names.get(row.peerId).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
        .sort((a, b) => names.get(a.peerId).localeCompare(names.get(b.peerId)) || a.peerId.localeCompare(b.peerId));
    const friends = visible.filter(row => row.state === 'accepted');
    const other = visible.filter(row => row.state !== 'accepted');
    return <div className="page-container custom-scrollbar">
        <div className="page-content space-y-4">
            <header className="page-header">
                <div className="page-header-icon"><Users size={22} className="text-[var(--color-primary)]" /></div>
                <div><h1 className="page-header-title">{t.title}</h1><Link to="/chats" className="text-sm text-[var(--color-primary)]">{t.chats}</Link></div>
                <div className="flex-1" />
                {status !== 'signedOut' && <button type="button" aria-label={t.refresh} disabled={busy}
                    onClick={() => void session.refresh()} className="btn btn-ghost btn-icon disabled:opacity-50"><RefreshCw size={20} /></button>}
            </header>
            <p className="text-sm text-[var(--color-text-muted)]">{t.scope}</p>
            {notice && <p role="status" className="text-sm text-[var(--color-text-muted)]">
                {notice.type === 'request' ? t.requestNotice : notice.type === 'decision'
                    ? `${t.decisionNotice} ${t.requestStatus[notice.status]}`
                    : `${t.relationshipNotice} ${t[notice.status]}`}
            </p>}
            {status === 'signedOut' ? <p role="status">{t.signIn}</p>
                : status === 'loading' ? <p role="status">{t.loading}</p>
                    : status === 'error' ? <div role="alert" className="rounded-xl border border-[var(--color-border)] p-4">
                        {uncertain && <p>{t.uncertain}</p>}<p>{error}</p><p className="text-sm text-[var(--color-text-muted)]">{t.refreshBeforeRetry}</p>
                    </div> : snapshot && <>
                        {(snapshot.relationshipLimited || snapshot.requestLimited) && <p role="status" className="text-sm">{t.limit}</p>}
                        <div className="relative">
                            <Search size={18} className="absolute left-3 top-3 text-[var(--color-text-muted)]" />
                            <input type="search" aria-label={t.search} placeholder={t.search} value={search} onChange={e => setSearch(e.target.value)}
                                className="w-full rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-white)] py-2 pl-10 pr-3" />
                        </div>
                        <section aria-label={t.acceptedTitle} className="space-y-2"><h2 className="text-lg font-semibold">{t.acceptedTitle}</h2>
                            {friends.length ? friends.map(contact => <ContactCard key={contact.peerId} contact={contact} name={names.get(contact.peerId)} disabled={busy} t={t} mutate={mutate} />)
                                : <p className="text-sm text-[var(--color-text-muted)]">{t.emptyAccepted}</p>}</section>
                        <section aria-label={t.directoryTitle} className="space-y-2"><h2 className="text-lg font-semibold">{t.directoryTitle}</h2>
                            {other.length ? other.map(contact => <ContactCard key={contact.peerId} contact={contact} name={names.get(contact.peerId)} disabled={busy} t={t} mutate={mutate} />)
                                : <p className="text-sm text-[var(--color-text-muted)]">{t.emptyDirectory}</p>}</section>
                        <section aria-label={t.requestsTitle} className="space-y-2"><h2 className="text-lg font-semibold">{t.requestsTitle}</h2>
                            {snapshot.requests.length ? snapshot.requests.map(row => <RequestCard key={row.id} row={row} name={names.get(row.peerId) ?? contactName(row.peer, row.peerId, t)}
                                contact={snapshot.contacts.find(contact => contact.peerId === row.peerId)} t={t} disabled={busy} mutate={mutate} />)
                                : <p className="text-sm text-[var(--color-text-muted)]">{t.emptyRequests}</p>}</section>
                    </>}
        </div>
    </div>;
}

export default function CloudContactsPage() {
    const { language } = useLanguage();
    const t = text[language === 'zh' ? 'zh' : 'en'];
    const scope = useCloudAccountScope();
    const viewerId = scope ? loadTokensForBase(configuredCloudBaseUrl()).actorId : null;
    const session = useMemo(() => createCloudContactsSession(scope, viewerId), [scope, viewerId]);
    const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
    useLayoutEffect(() => { session.connect(); return () => session.disconnect(); }, [session]);
    useEffect(() => {
        let cancelled = false;
        queueMicrotask(() => { if (!cancelled) void session.refresh(); });
        return () => { cancelled = true; };
    }, [session]);
    return <ContactView key={JSON.stringify([scope, state.generation])} state={state} session={session} t={t} />;
}

export function CloudFriendGroupsUnavailable() {
    const { language } = useLanguage();
    const t = text[language === 'zh' ? 'zh' : 'en'];
    return <div className="page-container"><div className="page-content space-y-4">
        <h1 className="page-header-title">{t.title}</h1>
        <p>{t.groupUnavailable}</p>
        <Link to="/friends" className="text-[var(--color-primary)]">{t.back}</Link>
    </div></div>;
}
