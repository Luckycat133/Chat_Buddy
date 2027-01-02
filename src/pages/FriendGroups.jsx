import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft, Plus, Edit2, Trash2, Users } from 'lucide-react';
import { useFriend } from '../context/FriendContext';
import { useFriendDataMutation } from '../hooks/useFriendDataMutation';
import { useChat } from '../features/chat/context/ChatContext';
import { useLanguage } from '../context/LanguageContext';
import { cn } from '../utils/cn';
import { cloudEnabled } from '../api/cloud-adapter';
import { CloudFriendGroupsUnavailable } from '../features/contacts/CloudContactsPage';

// Preset colors for groups
const PRESET_COLORS = [
    '#FF6B9D', '#4ECDC4', '#45B7D1', '#96CEB4',
    '#FFEAA7', '#DDA0DD', '#98D8C8', '#F7DC6F',
    '#BB8FCE', '#85C1E9', '#F8B500', '#FF6F61'
];

// Preset icons for groups
const PRESET_ICONS = [
    '🌸', '📚', '🎮', '🎵', '💼', '❤️',
    '⭐', '🔥', '💎', '🎯', '🌟', '🎨'
];

export default function FriendGroups() {
    return cloudEnabled() ? <CloudFriendGroupsUnavailable /> : <LegacyFriendGroups />;
}

function LegacyFriendGroups() {
    const navigate = useNavigate();
    const { groups, addGroup, updateGroup, deleteGroup, getFriendsInGroup, friendSnapshot,
        friendDataReadFailed, retryFriendDataRead, unavailableGroups, hasRetainedIssues } = useFriend();
    const { pending, error, run, cancel } = useFriendDataMutation();
    const { personas } = useChat();
    const { t, language } = useLanguage();

    const [editingGroup, setEditingGroup] = useState(null);
    const [opened, setOpened] = useState(null);
    const [isAdding, setIsAdding] = useState(false);
    const [newGroupName, setNewGroupName] = useState('');
    const [newGroupNameEn, setNewGroupNameEn] = useState('');
    const [newGroupColor, setNewGroupColor] = useState(PRESET_COLORS[0]);
    const [newGroupIcon, setNewGroupIcon] = useState(PRESET_ICONS[0]);

    const resetForm = () => {
        cancel();
        setIsAdding(false);
        setEditingGroup(null);
        setOpened(null);
        setNewGroupName('');
        setNewGroupNameEn('');
    };

    const handleSave = () => {
        if (!opened || pending || !newGroupName.trim()) return;
        const fields = { name: newGroupName.trim(), name_en: newGroupNameEn.trim() || newGroupName.trim(),
            color: newGroupColor, icon: newGroupIcon };
        if (editingGroup) {
            const patch = Object.fromEntries(Object.entries(fields).filter(([key, value]) => editingGroup[key] !== value));
            run(signal => updateGroup(editingGroup.id, patch, opened, signal), resetForm);
        } else run(signal => addGroup(fields.name, fields.name_en, fields.color, fields.icon, opened, signal), resetForm);
    };

    const handleDeleteGroup = groupId => {
        if (pending || friendDataReadFailed || !confirm(t('confirm_delete_group'))) return;
        run(signal => deleteGroup(groupId, friendSnapshot, signal), () => {
            if (editingGroup?.id === groupId) resetForm();
        });
    };

    const startEditing = (group, snapshot = friendSnapshot) => {
        cancel();
        setOpened(snapshot);
        setEditingGroup(group);
        setNewGroupName(group.name);
        setNewGroupNameEn(group.name_en);
        setNewGroupColor(group.color);
        setNewGroupIcon(group.icon);
        setIsAdding(false);
    };

    const startAdding = () => {
        cancel();
        setOpened(friendSnapshot);
        setIsAdding(true);
        setEditingGroup(null);
        setNewGroupName('');
        setNewGroupNameEn('');
        setNewGroupColor(PRESET_COLORS[Math.floor(Math.random() * PRESET_COLORS.length)]);
        setNewGroupIcon(PRESET_ICONS[Math.floor(Math.random() * PRESET_ICONS.length)]);
    };

    const reload = () => {
        const latest = retryFriendDataRead();
        const current = latest?.view.groups.find(group => group.id === editingGroup?.id);
        if (current) startEditing(current, latest);
        else resetForm();
    };
    const dataError = friendDataReadFailed ? 'friend_data_read_failed' : error;

    return (
        <div className="flex-1 h-full bg-[var(--color-bg-app)] overflow-y-auto pb-16 md:pb-0">
            {/* Header */}
            <div className="bg-[var(--color-bg-white)] sticky top-0 z-10 flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                <button aria-label={t('back') || 'Back'} onClick={() => { cancel(); navigate(-1); }} className="flex items-center text-[var(--color-primary)]">
                    <ChevronLeft size={24} />
                </button>
                <h1 className="font-medium text-[17px]">{t('friend_groups') || 'Friend Groups'}</h1>
                <button type="button" aria-label={t('add_group')} onClick={startAdding} disabled={pending || friendDataReadFailed} className="text-[var(--color-primary)] disabled:opacity-50">
                    <Plus size={24} />
                </button>
            </div>

            <p className="px-4 pt-3 text-sm text-[var(--color-text-muted)]">{t('friend_data_local_only')}</p>
            {hasRetainedIssues && <p role="status" className="px-4 pt-3 text-sm text-[var(--color-text-muted)]">{t('friend_data_retained_notice')}</p>}
            {dataError && <div role="alert" className="m-4 rounded-lg p-3 bg-[var(--color-bg-white)] text-[var(--color-text-main)]">
                <p>{t(dataError)}</p>
                <button type="button" className="mt-2 text-[var(--color-primary)]" onClick={reload} disabled={pending}>
                    {t('friend_data_reload')}
                </button>
            </div>}

            {/* Add/Edit Form */}
            {(isAdding || editingGroup) && (
                <div aria-busy={pending} className="bg-[var(--color-bg-white)] m-4 rounded-xl shadow-lg overflow-hidden animate-scale-in">
                    <fieldset disabled={pending || friendDataReadFailed} className="p-4 border-b border-[var(--color-border)]">
                        <h3 className="font-medium text-[15px] mb-4">
                            {editingGroup ? (t('edit_group') || 'Edit Group') : (t('add_group') || 'Add Group')}
                        </h3>

                        {/* Group Name */}
                        <div className="mb-3">
                            <label htmlFor="friend-group-name" className="text-[var(--color-text-muted)] text-sm mb-1 block">
                                {t('group_name') || 'Group Name'} ({t('group_name_zh_label') || 'Chinese'})
                            </label>
                            <input
                                id="friend-group-name"
                                type="text"
                                value={newGroupName}
                                onChange={(e) => setNewGroupName(e.target.value)}
                                placeholder={t('group_name_zh_placeholder') || 'e.g. Anime'}
                                maxLength={10}
                                className="w-full px-3 py-2 rounded-lg border border-[var(--color-border)] text-[15px] outline-none focus:border-[var(--color-primary)]"
                            />
                        </div>

                        <div className="mb-3">
                            <label htmlFor="friend-group-name-en" className="text-[var(--color-text-muted)] text-sm mb-1 block">
                                {t('group_name') || 'Group Name'} (English)
                            </label>
                            <input
                                id="friend-group-name-en"
                                type="text"
                                value={newGroupNameEn}
                                onChange={(e) => setNewGroupNameEn(e.target.value)}
                                placeholder="e.g. Anime"
                                maxLength={15}
                                className="w-full px-3 py-2 rounded-lg border border-[var(--color-border)] text-[15px] outline-none focus:border-[var(--color-primary)]"
                            />
                        </div>

                        {/* Icon Selector */}
                        <div className="mb-3">
                            <label className="text-[var(--color-text-muted)] text-sm mb-2 block">
                                {t('group_icon') || 'Icon'}
                            </label>
                            <div className="flex flex-wrap gap-2">
                                {PRESET_ICONS.map((icon) => (
                                    <button
                                        key={icon}
                                        type="button" aria-pressed={newGroupIcon === icon}
                                        onClick={() => setNewGroupIcon(icon)}
                                        className={cn(
                                            "w-10 h-10 rounded-lg flex items-center justify-center text-xl transition-all",
                                            newGroupIcon === icon
                                                ? "bg-[var(--color-primary)] ring-2 ring-[var(--color-primary)]"
                                                : "bg-[var(--color-bg-app)] hover:bg-[var(--color-border)]"
                                        )}
                                    >
                                        {icon}
                                    </button>
                                ))}
                            </div>
                        </div>

                        {/* Color Selector */}
                        <div className="mb-3">
                            <label className="text-[var(--color-text-muted)] text-sm mb-2 block">
                                {t('group_color') || 'Color'}
                            </label>
                            <div className="flex flex-wrap gap-2">
                                {PRESET_COLORS.map((color) => (
                                    <button
                                        key={color}
                                        type="button" aria-label={color} aria-pressed={newGroupColor === color}
                                        onClick={() => setNewGroupColor(color)}
                                        className={cn(
                                            "w-8 h-8 rounded-full transition-all",
                                            newGroupColor === color && "ring-2 ring-offset-2 ring-[var(--color-primary)]"
                                        )}
                                        style={{ backgroundColor: color }}
                                    />
                                ))}
                            </div>
                        </div>
                    </fieldset>

                    {/* Form Actions */}
                    <div className="flex">
                        <button
                            onClick={resetForm}
                            className="flex-1 py-3 text-[var(--color-text-muted)] font-medium border-r border-[var(--color-border)]"
                        >
                            {t('cancel') || 'Cancel'}
                        </button>
                        <button
                            onClick={handleSave}
                            disabled={pending || friendDataReadFailed || !newGroupName.trim()}
                            className={cn(
                                "flex-1 py-3 font-medium",
                                !pending && newGroupName.trim()
                                    ? "text-[var(--color-primary)]"
                                    : "text-[var(--color-text-light)]"
                            )}
                        >
                            {pending ? t('friend_data_saving') : (t('save') || 'Save')}
                        </button>
                    </div>
                </div>
            )}

            {/* Groups List */}
            <div className="bg-[var(--color-bg-white)] mt-2">
                {friendDataReadFailed ? null : groups.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-16 text-[var(--color-text-muted)]">
                        <Users size={48} className="mb-4 opacity-50" />
                        <p>{unavailableGroups ? t('friend_data_no_displayable_groups') : (t('no_groups') || 'No groups yet')}</p>
                        <button
                            onClick={startAdding}
                            disabled={pending}
                            className="mt-4 px-4 py-2 bg-[var(--color-primary)] text-[var(--color-on-primary)] rounded-lg font-medium"
                        >
                            {t('add_group') || 'Add Group'}
                        </button>
                    </div>
                ) : (
                    groups.map((group) => {
                        const memberCount = getFriendsInGroup(group.id, personas).length;
                        return (
                            <div
                                key={group.id}
                                data-friend-group-id={group.id}
                                className="flex items-center px-4 py-3 border-b border-[var(--color-border-light)]"
                            >
                                {/* Icon */}
                                <div
                                    className="w-10 h-10 rounded-lg flex items-center justify-center text-xl mr-3"
                                    style={{ backgroundColor: group.color + '20' }}
                                >
                                    {group.icon}
                                </div>

                                {/* Name and Count */}
                                <div className="flex-1">
                                    <div className="font-medium text-[var(--color-text-main)]">
                                        {language === 'zh' ? group.name : group.name_en}
                                    </div>
                                    <div className="text-[var(--color-text-muted)] text-sm">
                                        {memberCount} {t('friend_count') || 'friends'}
                                    </div>
                                </div>

                                {/* Actions */}
                                <button
                                    aria-label={`${t('edit_group')}: ${language === 'zh' ? group.name : group.name_en}`}
                                    onClick={() => startEditing(group)} disabled={pending}
                                    className="p-2 text-[var(--color-text-muted)] hover:text-[var(--color-primary)]"
                                >
                                    <Edit2 size={18} />
                                </button>
                                <button
                                    aria-label={`${t('delete_group')}: ${language === 'zh' ? group.name : group.name_en}`}
                                    onClick={() => handleDeleteGroup(group.id)} disabled={pending}
                                    className="p-2 text-[var(--color-text-muted)] hover:text-red-500"
                                >
                                    <Trash2 size={18} />
                                </button>
                            </div>
                        );
                    })
                )}
            </div>

            {/* Tips */}
            <div className="p-4 text-center text-[var(--color-text-muted)] text-sm">
                {t('group_tip') || 'Tip: Assign friends to groups from their detail page'}
            </div>
        </div>
    );
}
