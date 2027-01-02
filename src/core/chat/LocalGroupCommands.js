import {findUniquePoll,pollDefinition,validateNewPoll} from './ChatPollManager';

const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const own=(record,key)=>plain(record)&&Object.hasOwn(record,key)?record[key]:undefined;
const same=(a,b)=>JSON.stringify(a??null)===JSON.stringify(b??null);
export const GROUP_DEFAULT_PERMISSIONS=Object.freeze({allowReactions:true,allowImages:false});
export const localGroupFailure=(error='chat_details_conflict')=>({success:false,error});
const reject=(chat,error)=>({chat,result:localGroupFailure(error)});
const accepted=(chat,extra={})=>({chat,result:{success:true,...extra}});
const patch=(chat,updates,extra={})=>({chat:{...chat,...updates},result:{success:true,...extra}});

export function canManageLocalGroup(chat,userId='user-me'){
    if(!chat?.participants?.includes(userId)||chat.participants.length<=2)return false;
    // New local groups explicitly retain the owner. An older local archive
    // without an admins field keeps its original local-owner behavior.
    return chat.admins==null||Array.isArray(chat.admins)&&chat.admins.includes(userId);
}
export function projectLocalPermissions(chat){
    const raw=chat?.permissions;
    return Object.fromEntries(Object.entries(GROUP_DEFAULT_PERMISSIONS).map(([key,value])=>[key,typeof own(raw,key)==='boolean'?raw[key]:value]));
}
export function localFieldValue(chat,kind,key){
    if(kind==='permission')return own(chat.permissions,key);
    if(kind==='nickname')return own(chat.nicknames,key);
    return chat[kind];
}

/** Pure local metadata command. Merge only an admitted field on the latest
 * in-memory conversation. Existing unknown fields and legacy history are
 * never rewritten just to create a new view. Optional activity markers are
 * returned alongside the next record for one ordinary append transaction. */
export function prepareLocalGroupCommand(chat,command,{personas=[],userId='user-me',now=Date.now()}={}){
    if(!chat||!Array.isArray(chat.participants)||!chat.participants.includes(userId))return reject(chat,'chat_details_unavailable');
    switch(command.kind){
        case 'rename':{
            const name=typeof command.value==='string'?command.value.trim():'';
            if(!name)return reject(chat,'chat_details_invalid');
            if(chat.name!==command.expected)return reject(chat);
            return name===chat.name?accepted(chat):patch(chat,{name});
        }
        case 'permission':{
            if(!Object.hasOwn(GROUP_DEFAULT_PERMISSIONS,command.key)||typeof command.value!=='boolean')return reject(chat,'chat_details_invalid');
            const old=chat.permissions;
            if(old!=null&&!plain(old))return reject(chat,'chat_details_unavailable');
            if(!same(own(old,command.key),command.expected))return reject(chat);
            if(projectLocalPermissions(chat)[command.key]===command.value)return accepted(chat);
            return patch(chat,{permissions:{...(old??GROUP_DEFAULT_PERMISSIONS),[command.key]:command.value}});
        }
        case 'nickname':{
            const id=command.personaId;
            if(id===userId||!chat.participants.includes(id)||!personas.some(p=>p.id===id)||typeof command.value!=='string')return reject(chat,'chat_details_invalid');
            const old=chat.nicknames;
            if(old!=null&&!plain(old))return reject(chat,'chat_details_unavailable');
            if(!same(own(old,id),command.expected))return reject(chat);
            if(own(old,id)===command.value)return accepted(chat);
            return patch(chat,{nicknames:{...old,[id]:command.value}});
        }
        case 'flag':{
            if(!['isMuted','adminOnly'].includes(command.key)||typeof command.value!=='boolean')return reject(chat,'chat_details_invalid');
            if(command.key==='adminOnly'&&!canManageLocalGroup(chat,userId))return reject(chat,'chat_details_unavailable');
            if(!same(chat[command.key],command.expected))return reject(chat);
            if(Boolean(chat[command.key])===command.value)return accepted(chat);
            return patch(chat,{[command.key]:command.value});
        }
        case 'announcement':{
            if(!canManageLocalGroup(chat,userId))return reject(chat,'chat_details_unavailable');
            if(!same(chat.announcement,command.expected))return reject(chat);
            if(command.content===null)return chat.announcement==null?accepted(chat):patch(chat,{announcement:null});
            const content=typeof command.content==='string'?command.content.trim():'';
            if(!content||content.length>500)return reject(chat,'chat_details_invalid');
            if(chat.announcement?.content===content)return accepted(chat);
            if(typeof command.prefix!=='string'||!command.prefix.trim())return reject(chat,'chat_details_invalid');
            const announcement={...chat.announcement,content,updatedAt:new Date(now).toISOString(),updatedBy:userId};
            return {chat:{...chat,announcement},marker:command.prefix+' '+content,result:{success:true,announcement}};
        }
        case 'members':{
            if(!canManageLocalGroup(chat,userId))return reject(chat,'chat_details_unavailable');
            const ids=Array.isArray(command.ids)?[...new Set(command.ids)]:[];
            if(!ids.length||ids.some(id=>typeof id!=='string'||!id.startsWith('ai-')||!personas.some(p=>p.id===id)))return reject(chat,'chat_details_invalid');
            const added=ids.filter(id=>!chat.participants.includes(id));
            if(!added.length)return accepted(chat,{added:[]});
            const names=added.map(id=>{
                const p=personas.find(persona=>persona.id===id);return command.language==='zh'?(p.name_zh||p.name):p.name;
            });
            if(names.some(name=>typeof name!=='string'||!name.trim()))return reject(chat,'chat_details_invalid');
            // Keep the existing local conversation's join marker, and only
            // name the members actually admitted by this transition.
            return {chat:{...chat,participants:[...chat.participants,...added]},marker:`[System] ${names.join(', ')} joined the group`,audienceChanged:true,result:{success:true,added}};
        }
        case 'poll':{
            const poll=command.poll;
            if(!validateNewPoll(poll,chat.id,now)||!Array.isArray(chat.polls))return reject(chat,'chat_details_invalid');
            const marker=`[POLL:${poll.id}]`;
            const existing=chat.polls.filter(row=>row?.id===poll.id);
            const markers=chat.messages.filter(row=>row.content===marker);
            if(existing.length||markers.length){
                const old=findUniquePoll(chat.polls,poll.id);
                if(old&&pollDefinition(old)===pollDefinition(poll)&&markers.length===1&&markers[0].senderId===userId)return accepted(chat,{pollId:poll.id,messageId:markers[0].id});
                return reject(chat);
            }
            return {chat:{...chat,polls:[poll,...chat.polls]},marker,result:{success:true,pollId:poll.id}};
        }
        default:return reject(chat,'chat_details_invalid');
    }
}
