import React, { useEffect,useRef,useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, ChevronRight, Megaphone, BarChart3, Download, X, Check, Search } from 'lucide-react';
import { useChat } from './context/ChatContext';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useLanguage } from '../../context/LanguageContext';
import { cn } from '../../utils/cn';
import GroupAnnouncement from './components/GroupAnnouncement';
import GroupPoll from './components/GroupPoll';
import {canManageLocalGroup,localFieldValue,projectLocalPermissions} from '../../core/chat/LocalGroupCommands';
import {localGroupError} from './services/localGroupErrors';

export default function GroupDetails(){
    const {id}=useParams();
    const {chats,chatsHydrated=true,localChatGeneration=0}=useChat();
    const {t}=useLanguage();
    const chat=chats.find(row=>row.id===id);
    if(!chatsHydrated)return <div className="flex items-center justify-center h-full bg-[var(--color-bg-app)] text-[var(--color-text-muted)]">{t('loading')}</div>;
    if(!chat)return <div className="flex items-center justify-center h-full bg-[var(--color-bg-app)] text-[var(--color-text-muted)]">{t('chat_not_found')}</div>;
    return <GroupDetailsSession key={JSON.stringify([id,localChatGeneration])} id={id} chat={chat}/>;
}
function GroupDetailsSession({id,chat}){
    const navigate=useNavigate();
    const {personas,captureLocalChatReceipt,applyLocalChatCommand,localChatActionsAvailable=true,localChatPersistenceStatus}=useChat();
    const {t,language}=useLanguage();
    const [nameDraft,setNameDraft]=useState(null),[error,setError]=useState(null);
    const [pending,setPending]=useState(false),busyRef=useRef(false),owner=useRef(null);
    useEffect(()=>{const controller=new AbortController();owner.current=controller;return ()=>controller.abort();},[]);
    const permissions=projectLocalPermissions(chat),isAdmin=canManageLocalGroup(chat);
    const [showAnnouncement,setShowAnnouncement]=useState(null);
    const [showPoll,setShowPoll]=useState(null);
    const [showAddMember,setShowAddMember]=useState(null);
    const locked=pending||!localChatActionsAvailable||!applyLocalChatCommand;
    const archiveStale=!localChatActionsAvailable&&!['unsaved','unavailable'].includes(localChatPersistenceStatus);
    const receipt=()=>captureLocalChatReceipt?.(id,chat)??null;
    const run=async(command,opened)=>{
        if(busyRef.current)return {success:false,error:'local_data_busy'};
        if(!opened||!applyLocalChatCommand||!localChatActionsAvailable)return {success:false,error:'chat_details_unavailable'};
        const signal=owner.current?.signal;
        if(!signal||signal.aborted)return {success:false,error:'chat_details_cancelled'};
        busyRef.current=true;setPending(true);
        try{return await applyLocalChatCommand(opened,command,signal);}
        catch{return {success:false,error:'chat_details_unconfirmed',uncertain:true};}
        finally{busyRef.current=false;if(!signal.aborted)setPending(false);}
    };
    const report=async(command,opened=receipt())=>{
        setError(null);const result=await run(command,opened);
        if(!owner.current?.signal.aborted&&!result?.success)setError(localGroupError(result?.error,language));
        return result;
    };
    const openModal=set=>{
        const opened=receipt();
        if(!opened){setError(localGroupError('chat_details_unavailable',language));return;}
        setError(null);set(opened);
    };
    const editName=value=>{const opened=receipt();setNameDraft(prev=>prev?{...prev,value}:{value,expected:chat.name,receipt:opened});};
    const handleSaveName=async()=>{
        if(!nameDraft||busyRef.current)return;
        if(nameDraft.value===nameDraft.expected){setNameDraft(null);return;}
        const result=await report({kind:'rename',value:nameDraft.value,expected:nameDraft.expected},nameDraft.receipt);
        if(result?.success&&!owner.current?.signal.aborted)setNameDraft(null);
    };
    const togglePermission=(key,value)=>report({kind:'permission',key,value,expected:localFieldValue(chat,'permission',key)});
    const toggleFlag=(key,value)=>report({kind:'flag',key,value,expected:chat[key]});
    const handleDeleteChat=async()=>{
        const opened=receipt();
        if(opened&&window.confirm(t('confirm_delete'))){
            const result=await report({kind:'delete'},opened);
            if(result?.success&&!owner.current?.signal.aborted)navigate('/');
        }
    };
    const handleClearChat=async()=>{
        const opened=receipt();
        if(opened&&window.confirm(t('confirm_clear_history'))){
            const result=await report({kind:'clear'},opened);
            if(result?.success&&!owner.current?.signal.aborted){
                setNameDraft(null);setShowAnnouncement(null);setShowPoll(null);setShowAddMember(null);
                alert(t('chat_history_cleared'));
            }
        }
    };
    const handleSaveAnnouncement=(announcement,expected)=>run({kind:'announcement',content:announcement.content,expected,prefix:t('announcement_prefix')},showAnnouncement);
    const handleDeleteAnnouncement=expected=>run({kind:'announcement',content:null,expected},showAnnouncement);

    const handleExportChat = () => {
        if (!chat.messages.length) {
            alert(t('no_messages_export') || 'No messages to export');
            return;
        }

        let content = `${chat.name} - Chat History\nExported: ${new Date().toLocaleString()}\n\n`;

        chat.messages.forEach(msg => {
            const sender = msg.senderId === 'user-me' ? t('me') : personas.find(p => p.id === msg.senderId)?.name || 'Unknown';
            const time = new Date(msg.timestamp).toLocaleString();
            content += `[${time}] ${sender}: ${msg.content}\n`;
        });

        const blob = new Blob([content], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${chat.name}_original_export.txt`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    };

    const handleCreatePoll=poll=>run({kind:'poll',poll},showPoll);
    const handleAddMembers=ids=>run({kind:'members',ids,language},showAddMember);
    const handleNickname=async(pid,pName)=>{
        const opened=receipt();
        if(!opened){setError(localGroupError('chat_details_unavailable',language));return;}
        const expected=localFieldValue(chat,'nickname',pid);
        const name=window.prompt(t('set_group_nickname'),typeof expected==='string'&&expected?expected:pName);
        if(name!==null)await report({kind:'nickname',personaId:pid,value:name,expected},opened);
    };

    const isDirectChat = chat.participants.length === 2;
    const aiParticipants = chat.participants.filter(pid => pid !== 'user-me');

    return (
        <div className="flex-1 h-full bg-[var(--color-bg-app)] overflow-y-auto pb-16 md:pb-0">
            {/* Header */}
            <div className="bg-[var(--color-bg-app)] px-3 py-2.5 flex items-center gap-3 border-b border-[var(--color-border)]">
                <button onClick={() => navigate(-1)} className="text-[var(--color-text-main)]">
                    <ArrowLeft size={22} />
                </button>
                <h1 className="text-[17px] font-medium text-[var(--color-text-main)]">{t('chat_info_title')}</h1>
            </div>

            {(archiveStale||error)&&<p role="alert" className="px-4 py-3 text-sm text-red-500">
                {error||localGroupError('chat_details_unavailable',language)}
                {archiveStale&&<button type="button" onClick={()=>window.location.reload()} className="ml-2 underline">{language==='zh'?'刷新页面':'Reload this page'}</button>}
            </p>}
            {/* Members Grid */}
            <div className="bg-[var(--color-bg-white)] p-4 mb-2">
                <div className="flex flex-wrap gap-4">
                    {aiParticipants.map(pid => {
                        const persona = personas.find(p => p.id === pid);
                        if (!persona) return null;
                        const pName = language === 'zh' ? (persona.name_zh || persona.name) : persona.name;
                        return (
                            <button key={pid} type="button" disabled={locked} className="flex flex-col items-center w-14 cursor-pointer" onClick={()=>void handleNickname(pid,pName)}>
                                <div className="w-12 h-12 rounded-[4px] overflow-hidden bg-[#E0E0E0] mb-1 relative">
                                    <img src={persona.avatar} alt={pName} className="w-full h-full object-cover" />
                                </div>
                                <span className="text-[12px] text-[var(--color-text-main)] text-center truncate w-full">
                                    {typeof chat.nicknames?.[pid]==='string'&&chat.nicknames[pid]?chat.nicknames[pid]:pName}
                                </span>
                            </button>
                        );
                    })}
                    {!isDirectChat&&isAdmin && (
                        <div className="flex flex-col items-center w-14">
                            <button type="button" aria-label={t('add_member_title')}
                                className="w-12 h-12 rounded-[4px] border-2 border-dashed border-[#C7C7CC] flex items-center justify-center mb-1 cursor-pointer hover:border-[var(--color-primary)] hover:text-[var(--color-primary)] transition-colors"
                                disabled={locked}
                                onClick={()=>openModal(setShowAddMember)}
                            >
                                <span aria-hidden="true" className="text-[24px] text-[#C7C7CC]">+</span>
                            </button>
                        </div>
                    )}
                </div>
            </div>

            {/* Group Name */}
            <div className="bg-[var(--color-bg-white)] mb-2">
                <div className="flex items-center px-4 py-3 border-b border-[var(--color-border-light)]">
                    <span className="text-[16px] text-[var(--color-text-main)] mr-4">
                        {isDirectChat
                            ? (t('chat_name_label') || (language === 'zh' ? '聊天名称' : 'Chat Name'))
                            : t('group_name_label')}
                    </span>
                    <input
                        type="text"
                        aria-label={isDirectChat?t('chat_name_label'):t('group_name_label')}
                        disabled={locked}
                        value={nameDraft?.value??chat.name}
                        onChange={e=>editName(e.target.value)}
                        onBlur={event=>{if(!event.relatedTarget?.closest('[data-name-command]'))void handleSaveName();}}
                        className="flex-1 text-right text-[16px] text-[var(--color-text-muted)] focus:outline-none"
                    />
                    <ChevronRight size={20} className="text-[#C7C7CC] ml-1" />
                </div>
                {nameDraft&&<div className="flex justify-end gap-3 px-4 pb-2">
                    <button data-name-command type="button" disabled={locked} onClick={()=>void handleSaveName()} className="min-h-11 text-sm text-[var(--color-primary)]">{t('save')}</button>
                    <button data-name-command type="button" disabled={pending} onClick={()=>{setNameDraft(null);setError(null);}} className="min-h-11 text-sm">{t('cancel')}</button>
                </div>}
            </div>

            {/* Group Features */}
            {!isDirectChat && (
                <div className="bg-[var(--color-bg-white)] mb-2">
                    <button type="button"
                        className="w-full text-left flex items-center px-4 py-3 border-b border-[var(--color-border-light)] cursor-pointer active:bg-[var(--color-bg-hover)]"
                        disabled={locked}
                        onClick={()=>openModal(setShowAnnouncement)}
                    >
                        <Megaphone size={20} className="text-[var(--color-primary)] mr-3" />
                        <span className="flex-1 text-[16px] text-[var(--color-text-main)]">
                            {t('group_announcement')}
                        </span>
                        {chat.announcement && (
                            <span className="text-xs text-[var(--color-text-muted)] mr-2 truncate max-w-[100px]">
                                {typeof chat.announcement.content==='string'?chat.announcement.content:''}
                            </span>
                        )}
                        <ChevronRight size={20} className="text-[#C7C7CC]" />
                    </button>
                    <button type="button"
                        className="w-full text-left flex items-center px-4 py-3 border-b border-[var(--color-border-light)] cursor-pointer active:bg-[var(--color-bg-hover)]"
                        disabled={locked}
                        onClick={()=>openModal(setShowPoll)}
                    >
                        <BarChart3 size={20} className="text-[var(--color-primary)] mr-3" />
                        <span className="flex-1 text-[16px] text-[var(--color-text-main)]">
                            {t('group_poll')}
                        </span>
                        <ChevronRight size={20} className="text-[#C7C7CC]" />
                    </button>
                </div>
            )}

            {/* Export */}
            <div className="bg-[var(--color-bg-white)] mb-2">
                <div
                    className="flex items-center px-4 py-3 border-b border-[var(--color-border-light)] cursor-pointer active:bg-[var(--color-bg-hover)]"
                    onClick={handleExportChat}
                >
                    <Download size={20} className="text-[var(--color-text-main)] mr-3" />
                    <span className="flex-1 text-[16px] text-[var(--color-text-main)]">
                        {t('export_chat_history')}
                    </span>
                    <ChevronRight size={20} className="text-[#C7C7CC]" />
                </div>
            </div>

            {/* AI Permissions */}
            <div className="bg-[var(--color-bg-white)] mb-2">
                <ToggleItem
                    label={t('allow_reactions')}
                    checked={permissions.allowReactions}
                    disabled={locked}
                    onChange={v=>togglePermission('allowReactions',v)}
                />
                <ToggleItem
                    label={t('allow_images')}
                    checked={permissions.allowImages}
                    disabled={locked}
                    onChange={v=>togglePermission('allowImages',v)}
                />
            </div>

            {/* Group Admin Settings */}
            <div className="bg-[var(--color-bg-white)] mb-2">
                <ToggleItem
                    label={t('mute_notifications')}
                    checked={chat.isMuted===true}
                    disabled={locked}
                    onChange={v=>toggleFlag('isMuted',v)}
                />
                {!isDirectChat && (
                    <ToggleItem
                        label={t('admin_only_chat')}
                        checked={chat.adminOnly===true}
                        disabled={locked||!isAdmin}
                        onChange={v=>toggleFlag('adminOnly',v)}
                    />
                )}
            </div>

            {/* Danger Zone */}
            <div className="bg-[var(--color-bg-white)] mb-6">
                <button
                    disabled={locked} onClick={()=>void handleClearChat()}
                    className="w-full px-4 py-3 text-center text-[var(--color-text-main)] text-[16px] border-b border-[var(--color-border-light)]"
                >
                    {t('clear_chat_history')}
                </button>
                <button
                    disabled={locked}
                    onClick={()=>void handleDeleteChat()}
                    className="w-full px-4 py-3 text-center text-[#FA5151] text-[16px]"
                >
                    {t('delete_chat')}
                </button>
            </div>

            {/* Modals */}
            {
                !isDirectChat && showAnnouncement && (
                    <GroupAnnouncement
                        announcement={chat.announcement}
                        isAdmin={isAdmin}
                        onClose={() => setShowAnnouncement(null)}
                        onSave={handleSaveAnnouncement}
                        onDelete={handleDeleteAnnouncement}
                    />
                )
            }

            {
                !isDirectChat && showPoll && (
                    <GroupPoll
                        chatId={id}
                        onClose={() => setShowPoll(null)}
                        onCreatePoll={handleCreatePoll}
                    />
                )
            }

            {/* Add Member Modal */}
            {!isDirectChat && showAddMember && (
                <AddMemberModal
                    currentParticipants={chat.participants || []}
                    allPersonas={personas}
                    onClose={() => setShowAddMember(null)}
                    onAddMembers={handleAddMembers}
                />
            )}
        </div >
    );
}

// AddMemberModal Component
function AddMemberModal({ currentParticipants, allPersonas, onClose, onAddMembers }) {
    const { t, language } = useLanguage();
    const active=useRef(false),busy=useRef(false);
    const [pending,setPending]=useState(false),[error,setError]=useState(null),[unconfirmed,setUnconfirmed]=useState(false);
    useEffect(()=>{active.current=true;return ()=>{active.current=false;};},[]);
    const close=()=>{if(!busy.current)onClose();};
    const trapRef=useFocusTrap(true,close);
    const [selectedIds, setSelectedIds] = useState([]);
    const [searchTerm, setSearchTerm] = useState('');

    // Filter out already participating AIs
    const availablePersonas = allPersonas.filter(p =>
        p.id.startsWith('ai-') && !currentParticipants.includes(p.id)
    );

    const filteredPersonas = availablePersonas.filter(p => {
        const name = language === 'zh' ? (p.name_zh || p.name) : p.name;
        return name.toLowerCase().includes(searchTerm.toLowerCase());
    });

    const toggleSelection = (id) => {
        setSelectedIds(prev =>
            prev.includes(id)
                ? prev.filter(x => x !== id)
                : [...prev, id]
        );
    };

    const handleAdd=async()=>{
        if(!selectedIds.length||busy.current||unconfirmed)return;
        busy.current=true;setPending(true);setError(null);
        try{
            const result=await onAddMembers(selectedIds);
            if(!active.current)return;
            if(result?.success)onClose();
            else{setUnconfirmed(Boolean(result?.uncertain));setError(localGroupError(result?.error,language));}
        }catch{if(active.current){setUnconfirmed(true);setError(localGroupError('chat_details_unconfirmed',language));}}
        finally{busy.current=false;if(active.current)setPending(false);}
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={close}>
            <div
                ref={trapRef} role="dialog" aria-modal="true" aria-label={t('add_member_title')}
                className="bg-[var(--color-bg-white)] rounded-xl w-full max-w-md max-h-[80vh] flex flex-col overflow-hidden animate-scale-in"
                onClick={e => e.stopPropagation()}
            >
                {/* Header */}
                <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                    <button type="button" aria-label={t('close')} onClick={close} className="text-[var(--color-text-muted)]">
                        <X size={24} />
                    </button>
                    <h3 className="font-medium text-[17px]">{t('add_member_title')}</h3>
                    <button
                        onClick={handleAdd}
                        disabled={selectedIds.length===0||pending||unconfirmed}
                        className={cn(
                            "px-4 py-1.5 rounded-full text-sm font-medium transition-all",
                            selectedIds.length > 0
                                ? "bg-[var(--color-primary)] text-[var(--color-on-primary)]"
                                : "bg-gray-200 text-gray-400"
                        )}
                    >
                        {t('add_member_btn')}{selectedIds.length > 0 && ` (${selectedIds.length})`}
                    </button>
                </div>

                {error&&<p role="alert" className="px-4 py-2 text-sm text-red-500">{error}</p>}
                {/* Search */}
                <div className="p-3 bg-[var(--color-bg-app)]">
                    <div className="relative">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]" size={16} />
                        <input
                            type="text"
                            placeholder={t('search')}
                            disabled={pending}
                        value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            className="w-full bg-[var(--color-bg-white)] border-none rounded-lg py-2 pl-10 pr-3 text-sm placeholder:text-[var(--color-text-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]/30"
                        />
                    </div>
                </div>

                {/* Persona List */}
                <div className="flex-1 overflow-y-auto">
                    {filteredPersonas.length === 0 ? (
                        <div className="p-8 text-center text-[var(--color-text-muted)]">
                            {availablePersonas.length === 0 ? t('no_available_members') : t('no_friends_found')}
                        </div>
                    ) : (
                        filteredPersonas.map((persona) => {
                            const isSelected = selectedIds.includes(persona.id);
                            const pName = language === 'zh' ? (persona.name_zh || persona.name) : persona.name;

                            return (
                                <button
                                    key={persona.id} type="button" disabled={pending} aria-pressed={isSelected}
                                    onClick={()=>{if(!busy.current)toggleSelection(persona.id);}}
                                    className="w-full text-left flex items-center px-4 py-3 border-b border-[var(--color-border-light)] active:bg-[var(--color-bg-hover)] cursor-pointer"
                                >
                                    {/* Checkbox */}
                                    <div className={cn(
                                        "w-5 h-5 rounded-full border-2 mr-3 flex items-center justify-center flex-shrink-0",
                                        isSelected
                                            ? "bg-[var(--color-primary)] border-[var(--color-primary)]"
                                            : "border-[var(--color-border)]"
                                    )}>
                                        {isSelected && <Check size={12} className="text-white" strokeWidth={3} />}
                                    </div>

                                    {/* Avatar */}
                                    <div className="w-10 h-10 rounded-[4px] overflow-hidden flex-shrink-0 bg-[#E0E0E0] mr-3">
                                        <img src={persona.avatar} alt={pName} className="w-full h-full object-cover" />
                                    </div>

                                    {/* Name & Personality */}
                                    <div className="flex-1 min-w-0">
                                        <span className="text-[16px] text-[var(--color-text-main)] block">{pName}</span>
                                        <span className="text-[12px] text-[var(--color-text-muted)] truncate block">
                                            {persona.personality}
                                        </span>
                                    </div>
                                </button>
                            );
                        })
                    )}
                </div>
            </div>
        </div>
    );
}

function ToggleItem({ label, checked, onChange,disabled=false }) {
    return (
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border-light)]">
            <span className="text-[16px] text-[var(--color-text-main)]">{label}</span>
            <button
                type="button" role="switch" aria-label={label} aria-checked={Boolean(checked)} disabled={disabled}
                onClick={() => onChange(!checked)}
                className={cn(
                    "w-12 h-7 rounded-full transition-colors relative",
                    checked ? "bg-[var(--color-primary)]" : "bg-[#E5E5EA]"
                )}
            >
                <div
                    className={cn(
                        "absolute top-0.5 w-6 h-6 rounded-full bg-white shadow transition-transform",
                        checked ? "translate-x-5" : "translate-x-0.5"
                    )}
                />
            </button>
        </div>
    );
}
