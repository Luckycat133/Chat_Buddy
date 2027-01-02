import React,{createContext,useContext,useCallback,useEffect,useLayoutEffect,useRef,useMemo,useState} from 'react';
import { ACHIEVEMENTS,GIFTS,DAILY_TASKS,dateKey,validPoints,readIntimacy,readAchievements,readDailyTasks,validGifts,validAchievements,checkInStatus,giftAvailable } from '../core/social/SocialLedger.js';
import { SOCIAL_EVENT,SOCIAL_CHANNEL,readSocialSnapshot,sameSocialSnapshot,receiveSocialChange,receiveSocialStorage,transactSocial } from '../services/storage/socialAuthority.js';
const SocialContext=createContext();
// eslint-disable-next-line react-refresh/only-export-components
export const useSocial=()=>{const context=useContext(SocialContext);if(!context)throw new Error('useSocial must be used within a SocialProvider');return context;};
const currentDay=()=>dateKey(new Date());
const empty={};
export const SocialProvider=({children})=>{
    const [snapshot,setSnapshot]=useState(readSocialSnapshot);
    const [today,setToday]=useState(currentDay);
    const latest=useRef(snapshot),active=useRef(false),controllers=useRef(new Set());
    const refresh=useCallback(()=>{
        const state=readSocialSnapshot();latest.current=state;
        setSnapshot(previous=>sameSocialSnapshot(previous,state)?previous:state);setToday(currentDay());return state;
    },[]);
    useLayoutEffect(()=>{
        active.current=true;const pending=controllers.current;
        return()=>{active.current=false;for(const controller of pending)controller.abort();pending.clear();};
    },[]);
    useEffect(()=>{
        const changed=event=>{if(receiveSocialStorage(event))refresh();};
        const visible=()=>{if(!document.hidden)refresh();};
        let timer;
        const schedule=()=>{clearTimeout(timer);const now=new Date(),next=new Date(now);next.setUTCHours(24,0,0,0);timer=setTimeout(()=>{refresh();schedule();},Math.max(1,next.getTime()-now.getTime()+5));};
        const focus=()=>{refresh();schedule();};
        globalThis.addEventListener(SOCIAL_EVENT,refresh);globalThis.addEventListener('storage',changed);globalThis.addEventListener('focus',focus);document.addEventListener('visibilitychange',visible);
        let channel;
        try{if(typeof BroadcastChannel==='function'){channel=new BroadcastChannel(SOCIAL_CHANNEL);channel.onmessage=event=>{if(receiveSocialChange(event.data))refresh();};}}catch{/* storage/focus remain available */}
        schedule();
        return()=>{clearTimeout(timer);globalThis.removeEventListener(SOCIAL_EVENT,refresh);globalThis.removeEventListener('storage',changed);globalThis.removeEventListener('focus',focus);document.removeEventListener('visibilitychange',visible);channel?.close();};
    },[refresh]);
    const submit=useCallback(async(action,{signal,opened}={})=>{
        if(!active.current||signal?.aborted)return {ok:false,reason:'social_cancelled'};
        const controller=new AbortController(),abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
        controllers.current.add(controller);
        try{return await transactSocial(opened??latest.current,action,new Date(),controller.signal);}
        finally{signal?.removeEventListener('abort',abort);controllers.current.delete(controller);}
    },[]);
    const socialData=snapshot.record??empty;
    const points=validPoints(socialData.points)?socialData.points:null;
    const streakDays=validPoints(socialData.streakDays)?socialData.streakDays:null;
    const getCheckInStatus=useCallback((day=today)=>sameSocialSnapshot(snapshot,readSocialSnapshot())?checkInStatus(snapshot.record,day):'unavailable',[snapshot,today]);
    const checkIn=useCallback(async options=>{
        const commit=await submit({kind:'checkin'},options);
        if(commit.ok)return commit.result;
        return {success:false,reason:commit.reason==='save_failed'?'checkin_save_failed':commit.reason==='local_data_busy'?'social_data_busy':'checkin_unavailable'};
    },[submit]);
    const sendGift=useCallback(async(recipientId,giftId,options)=>{
        const commit=await submit({kind:'gift',recipientId,giftId},options);
        if(commit.ok)return commit.result;
        return {success:false,reason:commit.reason==='save_failed'?'gift_save_failed':commit.reason==='local_data_busy'?'social_data_busy':'gift_storage_unavailable'};
    },[submit]);
    const bool=useCallback(async(action,options)=>{const committed=await submit(action,options);return committed.ok&&committed.result.success;},[submit]);
    const addPoints=useCallback((amount,options)=>bool({kind:'points',amount},options),[bool]);
    const addIntimacy=useCallback((personaId,amount=1,options)=>bool({kind:'intimacy',personaId,amount},options),[bool]);
    const addChatIntimacy=useCallback(personaId=>bool({kind:'chatIntimacy',personaId},undefined),[bool]);
    const updateTaskProgress=useCallback((id,amount=1,options)=>bool({kind:'task',id,amount},options),[bool]);
    const awardGame=useCallback((amount,complete=true,options)=>bool({kind:'game',amount,complete},options),[bool]);
    const unlockAchievement=useCallback(async(id,personaId=null)=>{const commit=await submit({kind:'achievement',id,personaId});return commit.ok&&commit.result.success&&commit.result.achievement;},[submit]);
    const getIntimacy=useCallback(id=>readIntimacy(socialData,id),[socialData]);
    const getIntimacyLevel=useCallback(personaId=>{
        const intimacy=getIntimacy(personaId);
        if(intimacy>=80)return {level:5,name:'挚友',name_en:'Soulmate',color:'#FFD700'};
        if(intimacy>=60)return {level:4,name:'密友',name_en:'Close Friend',color:'#FF69B4'};
        if(intimacy>=40)return {level:3,name:'好友',name_en:'Good Friend',color:'#4ECDC4'};
        if(intimacy>=20)return {level:2,name:'朋友',name_en:'Friend',color:'#87CEEB'};
        return {level:1,name:'相识',name_en:'Acquaintance',color:'#C0C0C0'};
    },[getIntimacy]);
    const getAchievements=useCallback(()=>readAchievements(socialData),[socialData]);
    const hasAchievement=useCallback(id=>validAchievements(socialData.achievements)&&socialData.achievements.some(row=>row.id===id),[socialData]);
    const hasCheckedInToday=useCallback(()=>getCheckInStatus()==='complete',[getCheckInStatus]);
    const getGiftHistory=useCallback((recipientId=null)=>validGifts(socialData.gifts)?(recipientId?socialData.gifts.filter(row=>row.recipientId===recipientId):socialData.gifts):[],[socialData]);
    const getDailyTasks=useCallback(()=>readDailyTasks(snapshot.record,today),[snapshot,today]);
    const getDailyTaskProgress=useCallback(()=>{const tasks=getDailyTasks();if(tasks.some(task=>task.unavailable))return {completed:null,total:tasks.length,totalPoints:null,unavailable:true};const completed=tasks.filter(task=>task.completed);return {completed:completed.length,total:tasks.length,totalPoints:completed.reduce((sum,task)=>sum+task.points,0)};},[getDailyTasks]);
    const canGift=useCallback(id=>sameSocialSnapshot(snapshot,readSocialSnapshot())&&giftAvailable(snapshot.record,today,id),[snapshot,today]);
    const retrySocialDataRead=useCallback(()=>refresh(),[refresh]);
    const value=useMemo(()=>({socialData,socialSnapshot:snapshot,today,points,streakDays,checkIn,getCheckInStatus,hasCheckedInToday,sendGift,canGift,getGiftHistory,gifts:GIFTS,addPoints,addIntimacy,getIntimacy,getIntimacyLevel,addChatIntimacy,achievements:ACHIEVEMENTS,getAchievements,unlockAchievement,hasAchievement,dailyTaskDefs:DAILY_TASKS,getDailyTasks,updateTaskProgress,getDailyTaskProgress,awardGame,retrySocialDataRead}),[socialData,snapshot,today,points,streakDays,checkIn,getCheckInStatus,hasCheckedInToday,sendGift,canGift,getGiftHistory,addPoints,addIntimacy,getIntimacy,getIntimacyLevel,addChatIntimacy,getAchievements,unlockAchievement,hasAchievement,getDailyTasks,updateTaskProgress,getDailyTaskProgress,awardGame,retrySocialDataRead]);
    return <SocialContext.Provider value={value}>{children}</SocialContext.Provider>;
};
