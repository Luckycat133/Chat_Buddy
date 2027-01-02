import { getCheckInStatus } from '../../utils/checkInStatus.js';

// Default social data
export const DEFAULT_SOCIAL_DATA = {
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
export const DAILY_TASKS = [
    CHECK_IN_TASK,
    { id: 'task_messages', icon: '💬', points: 20, target: 5, unit: 'messages' },
    { id: 'task_game', icon: '🎮', points: 30, target: 1, unit: 'game' },
    { id: 'task_sticker', icon: '😄', points: 15, target: 1, unit: 'sticker' },
    GIFT_TASK,
    { id: 'task_chat3', icon: '👥', points: 50, target: 3, unit: 'characters' },
];

// Achievement definitions
export const ACHIEVEMENTS = [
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
export const GIFTS = [
    { id: 'flower', name: '鲜花', name_en: 'Flower', emoji: '🌹', intimacyBoost: 5, cost: 10 },
    { id: 'cake', name: '蛋糕', name_en: 'Cake', emoji: '🎂', intimacyBoost: 10, cost: 20 },
    { id: 'heart', name: '爱心', name_en: 'Heart', emoji: '❤️', intimacyBoost: 15, cost: 30 },
    { id: 'star', name: '星星', name_en: 'Star', emoji: '⭐', intimacyBoost: 20, cost: 50 },
    { id: 'diamond', name: '钻石', name_en: 'Diamond', emoji: '💎', intimacyBoost: 50, cost: 100 },
    { id: 'crown', name: '皇冠', name_en: 'Crown', emoji: '👑', intimacyBoost: 100, cost: 200 },
];

export const dateKey=now=>now.toISOString().slice(0,10);
export function isDateKey(value) {
    if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
    const date=new Date(value+'T00:00:00.000Z');return Number.isFinite(date.getTime())&&dateKey(date)===value;
}
export const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
export const validPoints=value=>Number.isSafeInteger(value)&&value>=0;
const amountOk=value=>Number.isSafeInteger(value)&&value>=0;
const idOk=value=>typeof value==='string'&&value.length>0;
const own=(object,key)=>plain(object)&&Object.hasOwn(object,key)?object[key]:undefined;
const fail=(data,reason='social_storage_unavailable')=>({data,result:{success:false,reason}});
const success=(data,extra={})=>({data,result:{success:true,...extra}});
const validScore=value=>Number.isSafeInteger(value)&&value>=0&&value<=100;
export const validAchievements=rows=>Array.isArray(rows)&&rows.every(row=>plain(row)&&idOk(row.id)&&
    (row.unlockedAt===undefined||row.unlockedAt===null||typeof row.unlockedAt==='string'));
export const validGifts=rows=>Array.isArray(rows)&&rows.every(row=>plain(row)&&idOk(row.id)&&idOk(row.recipientId)&&typeof row.sentAt==='string'&&Number.isFinite(Date.parse(row.sentAt)));

// Preserve older incomplete check-in history and unknown data, not invented
// rewards. Dates are UTC day keys; early-bird keeps the old local-hour rule.
export function tasksFor(tasks,today) {
    const fresh={date:today,completed:[],progress:{}};
    if(tasks==null)return fresh;
    if(!plain(tasks)||typeof tasks.date!=='string'||(tasks.date!==''&&(!isDateKey(tasks.date)||tasks.date>today)))return null;
    if(tasks.date!==today)return fresh;
    if(!Array.isArray(tasks.completed)||!tasks.completed.every(idOk)||!plain(tasks.progress))return null;
    for(const task of DAILY_TASKS){
        const value=own(tasks.progress,task.id);
        if(value!==undefined&&(!amountOk(value)||value>task.target||(value===task.target&&!tasks.completed.includes(task.id))))return null;
    }
    return tasks;
}
function taskStateFor(data,today){
    if(!plain(data))return null;
    // An older complete ledger may predate daily tasks. A fragment missing
    // its other historical ledgers is not evidence that tasks are new.
    if(data.dailyTasks==null&&!(validAchievements(data.achievements)&&validGifts(data.gifts)&&Array.isArray(data.checkIns)&&plain(data.intimacy)))return null;
    return tasksFor(data.dailyTasks,today);
}
export function checkInStatus(record,today) {
    if(!record||!validPoints(record.points)||!validAchievements(record.achievements))return 'unavailable';
    const status=getCheckInStatus(record,today);
    // A historical confirmed check-in stays viewable even when another task
    // record is inconsistent; this does not grant authority for a new write.
    return status==='pending'&&!taskStateFor(record,today)?'unavailable':status;
}
export function giftAvailable(data,today,recipientId=null) {
    return !!data&&validPoints(data.points)&&validGifts(data.gifts)&&validAchievements(data.achievements)&&plain(data.intimacy)&&!!taskStateFor(data,today)&&
        (recipientId===null||idOk(recipientId)&&(own(data.intimacy,recipientId)===undefined||validScore(own(data.intimacy,recipientId))));
}
function addBalance(data,amount) {
    if(!validPoints(data.points)||!amountOk(amount)||!Number.isSafeInteger(data.points+amount))throw new Error('social_storage_unavailable');
    return amount?{...data,points:data.points+amount}:data;
}
function withTask(data,task,increment,today) {
    const dt=taskStateFor(data,today);
    if(!dt||!amountOk(increment)||!validPoints(data.points))throw new Error('social_storage_unavailable');
    if(!increment||dt.completed.includes(task.id))return data;
    const progress=Math.min((own(dt.progress,task.id)??0)+Math.min(increment,task.target),task.target);
    const completed=progress>=task.target;
    const next={...data,dailyTasks:{...dt,progress:{...dt.progress,[task.id]:progress},completed:completed?[...dt.completed,task.id]:dt.completed}};
    return completed?addBalance(next,task.points):next;
}
function withIntimacy(data,personaId,amount) {
    const previous=own(data.intimacy,personaId);
    if(!idOk(personaId)||!plain(data.intimacy)||!amountOk(amount)||(previous!==undefined&&!validScore(previous)))throw new Error('social_storage_unavailable');
    const next=Math.min(100,(previous??0)+Math.min(amount,100));
    if(previous===next||!amount)return data;
    return {...data,intimacy:{...data.intimacy,[personaId]:next}};
}
function withAchievement(data,achievement,personaId,unlockedAt) {
    if(!validAchievements(data.achievements)||!validPoints(data.points))throw new Error('social_storage_unavailable');
    if(data.achievements.some(row=>row.id===achievement.id))return data;
    return addBalance({...data,achievements:[...data.achievements,{id:achievement.id,personaId,unlockedAt}]},achievement.points);
}
const award=(data,id,personaId,at)=>withAchievement(data,ACHIEVEMENTS.find(a=>a.id===id),personaId,at);

/** Pure update from a validated current record, one action / one receipt.
 * No action repairs or rewrites retained incompatible fields. */
export function applySocialAction(data,action,now) {
    if(!plain(data))return fail(data);
    const today=dateKey(now),at=now.toISOString();
    try{
        switch(action.kind){
        case 'checkin': {
            const status=checkInStatus(data,today);
            if(status!=='pending')return fail(data,status==='complete'?'already_checked_in':'checkin_unavailable');
            const yesterday=new Date(now);yesterday.setUTCDate(yesterday.getUTCDate()-1);
            const streak=data.lastCheckIn===dateKey(yesterday)?data.streakDays+1:1;
            if(!Number.isSafeInteger(streak))return fail(data,'checkin_unavailable');
            const points=10+Math.min(streak*2,20);
            let next=addBalance({...data,checkIns:[...data.checkIns,{date:today,points}],lastCheckIn:today,streakDays:streak},points);
            if(streak>=7)next=award(next,'streak_7',null,at);
            if(streak>=30)next=award(next,'streak_30',null,at);
            if(now.getHours()<6)next=award(next,'early_bird',null,at);
            return success(withTask(next,CHECK_IN_TASK,1,today),{points,streak});
        }
        case 'gift': {
            const gift=GIFTS.find(row=>row.id===action.giftId);
            if(!gift)return fail(data,'invalid_gift');
            if(!giftAvailable(data,today,action.recipientId)||!idOk(action.recipientId))return fail(data,'gift_storage_unavailable');
            if(data.points<gift.cost)return fail(data,'insufficient_points');
            const row={id:gift.id,recipientId:action.recipientId,sentAt:at};
            let next=withIntimacy({...data,points:data.points-gift.cost,gifts:[...data.gifts,row]},action.recipientId,gift.intimacyBoost);
            if(next.gifts.length>=10)next=award(next,'gift_giver',null,at);
            next=withTask(next,GIFT_TASK,1,today);
            return success(next,{gift,newIntimacy:next.intimacy[action.recipientId],giftIndex:next.gifts.length-1,row});
        }
        case 'points':return success(addBalance(data,action.amount));
        case 'intimacy':return success(withIntimacy(data,action.personaId,action.amount));
        case 'achievement': {
            const achievement=ACHIEVEMENTS.find(row=>row.id===action.id);
            if(!achievement||!(action.personaId===null||idOk(action.personaId)))return fail(data);
            const next=withAchievement(data,achievement,action.personaId,at);
            return success(next,{achievement:next===data?false:achievement});
        }
        case 'task': {
            const task=DAILY_TASKS.find(row=>row.id===action.id);
            // These rewards must be backed by an actual check-in/gift receipt.
            if(!task||task===CHECK_IN_TASK||task===GIFT_TASK)return fail(data);
            return success(withTask(data,task,action.amount,today));
        }
        case 'game': {
            const next=addBalance(data,action.amount);
            return success(action.complete?withTask(next,DAILY_TASKS.find(row=>row.id==='task_game'),1,today):next,{points:action.amount});
        }
        default:return fail(data);
        }
    }catch{return fail(data,action.kind==='checkin'?'checkin_unavailable':action.kind==='gift'?'gift_storage_unavailable':'social_storage_unavailable');}
}

export function readIntimacy(data,id){const value=own(data?.intimacy,id);return validScore(value)?value:0;}
export function readAchievements(data){
    if(!validAchievements(data?.achievements))return [];
    return ACHIEVEMENTS.map(def=>{const row=data.achievements.find(value=>value.id===def.id);return {...def,unlocked:!!row,unlockedAt:row?.unlockedAt};});
}
export function readDailyTasks(data,today){
    const tasks=taskStateFor(data,today);
    return DAILY_TASKS.map(task=>tasks?{...task,progress:tasks.completed.includes(task.id)?task.target:own(tasks.progress,task.id)??0,completed:tasks.completed.includes(task.id),claimed:tasks.completed.includes(task.id)}:
        {...task,progress:0,completed:false,claimed:false,unavailable:true});
}
