import {useEffect,useLayoutEffect,useRef} from 'react';
import {INITIAL_PERSONAS} from '../../../data/personas';
import {evaluateInterestMatch,getTodayEvents} from '../services/momentsService';
import {COMMENT_CREATED,FEED_OPENED,MOMENT_CREATED,currentTarget,publiclyVisible,readMomentsSnapshot,targetGuard} from '../services/localMomentsStore';

const shuffled=()=>[...INITIAL_PERSONAS].sort(()=>Math.random()-0.5);
function shouldLike(post,persona){
    return post.authorId==='user-me'?Math.random()>0.3:evaluateInterestMatch(post.content,persona.interests)?Math.random()>0.2:Math.random()>0.6;
}
const emojis=['😂','❤️','👍','🔥','😮','😢'];
/** One local simulation session per document/observed archive generation.
 * A committed post/comment is the only event that may initiate its delayed
 * engagement. Reading, importing, reopening and rerendering are not creates. */
export function useLocalMomentsRuntime(actions,generation){
    const latest=useRef(actions);
    useLayoutEffect(()=>{latest.current=actions;},[actions]);
    useEffect(()=>{
        const controller=new AbortController(),signal=controller.signal,timers=new Set();
        const later=(fn,ms)=>{
            if(signal.aborted)return;
            const handle=setTimeout(()=>{timers.delete(handle);if(!signal.aborted)void fn();},ms);
            timers.add(handle);
        };
        const source=guard=>{
            const snapshot=readMomentsSnapshot();
            const post=currentTarget(snapshot,guard);
            return !signal.aborted&&snapshot.epoch===generation&&publiclyVisible(post)?post:null;
        };
        const created=event=>{
            const guard=event.detail;
            if(!source(guard))return;
            later(()=>{
                const post=source(guard);if(!post)return;
                const interactors=shuffled().slice(0,3+Math.floor(Math.random()*4));
                interactors.forEach((persona,i)=>{
                    later(async()=>{
                        const current=source(guard);if(!current)return;
                        if(shouldLike(current,persona))await latest.current.toggleLike(guard.id,persona.id,guard,signal);
                        if(Math.random()>0.7)await latest.current.addReaction(guard.id,emojis[Math.floor(Math.random()*emojis.length)],persona.id,guard,signal);
                        if(Math.random()>0.6)await latest.current.generateAIComment(guard.id,persona.id,null,guard,signal);
                    },(i+1)*(4000+Math.random()*4000));
                });
                if(interactors[0])later(()=>latest.current.generateAIFeedback(guard.id,interactors[0].id,guard,signal),4000+Math.random()*3000);
            },4000+Math.random()*5000);
        };
        const commented=event=>{
            const receipt=event.detail,guard=receipt?.guard,comment=receipt?.comment;
            if(!comment||!source(guard))return;
            later(()=>{
                if(!source(guard))return;
                return latest.current.generateAIComment(guard.id,receipt.replyActor,{commentId:comment.id,authorId:comment.authorId,authorName:'',sourceComment:comment},guard,signal);
            },1000+Math.random()*1500);
        };
        const periodicPosts=async()=>{
            if(document.hidden||signal.aborted)return;
            const snapshot=readMomentsSnapshot();
            if(!snapshot.record||snapshot.raw===null||snapshot.epoch!==generation)return;
            const now=Date.now();
            for(const persona of INITIAL_PERSONAS){
                const interval=30*60*1000+Math.random()*90*60*1000;
                if(now-(snapshot.view.lastAIPostTime[persona.id]||0)>interval&&Math.random()>0.85){
                    await latest.current.generateDynamicAIPost(persona.id,{minInterval:interval,expected:generation,signal});break;
                }
            }
        };
        const mutual=async()=>{
            if(document.hidden||signal.aborted)return;
            const snapshot=readMomentsSnapshot();
            if(snapshot.epoch!==generation)return;
            const recent=snapshot.view.posts.filter(p=>p.authorId.startsWith('ai-')&&publiclyVisible(p)).slice(0,10);
            if(!recent.length||Math.random()<=0.7)return;
            const post=recent[Math.floor(Math.random()*recent.length)];
            const others=INITIAL_PERSONAS.filter(p=>p.id!==post.authorId);
            const persona=others[Math.floor(Math.random()*others.length)],guard=targetGuard(snapshot,post.id);
            if(!persona||!guard||post.likes.includes(persona.id)||post.comments.some(c=>c.authorId===persona.id))return;
            if(Math.random()>0.4)await latest.current.toggleLike(post.id,persona.id,guard,signal);
            if(Math.random()>0.6)await latest.current.generateAIComment(post.id,persona.id,null,guard,signal);
        };
        const stories=()=>{
            if(document.hidden||signal.aborted)return;
            const snapshot=readMomentsSnapshot(),today=new Date().toDateString();
            if(!snapshot.record||snapshot.raw===null||snapshot.epoch!==generation||snapshot.record.lastStoryEventDate===today)return;
            const {birthdays,holiday}=getTodayEvents();
            if(!birthdays.length&&!holiday)return;
            const candidates=[...birthdays.map(id=>({id,type:'birthday'})),...(holiday?shuffled().slice(0,2).map(p=>({id:p.id,type:'holiday',name:holiday.nameEn})):[])];
            return latest.current.generateStoryPosts(candidates,today,generation,signal);
        };
        const open=async()=>{
            const snapshot=readMomentsSnapshot();
            if(signal.aborted||snapshot.epoch!==generation)return;
            // Generic initial samples are created only on opening a genuinely
            // new local feed, not by starting Settings or restoring history.
            if(snapshot.raw===null&&generation===0)await latest.current.seedLocalFeed(shuffled().slice(0,4).map(p=>p.id),generation,signal);
            await stories();
        };
        globalThis.addEventListener(MOMENT_CREATED,created);
        globalThis.addEventListener(COMMENT_CREATED,commented);
        globalThis.addEventListener(FEED_OPENED,open);
        const postTimer=setInterval(()=>{void periodicPosts();void stories();},10*60*1000);
        const mutualTimer=setInterval(()=>{void mutual();},15*60*1000);
        return ()=>{
            controller.abort();
            timers.forEach(clearTimeout);timers.clear();
            clearInterval(postTimer);clearInterval(mutualTimer);
            globalThis.removeEventListener(MOMENT_CREATED,created);
            globalThis.removeEventListener(COMMENT_CREATED,commented);
            globalThis.removeEventListener(FEED_OPENED,open);
        };
    },[generation]);
}
