import React, {createContext,useContext,useCallback,useMemo} from 'react';
import {INITIAL_PERSONAS} from '../../../data/personas';
import {useLanguage} from '../../../context/LanguageContext';
import {callMomentsAI,getTimeContext,getRandomLocation,evaluateInterestMatch} from '../services/momentsService';
import {buildCommentSuggestions,buildFallbackMomentComment,buildFallbackMomentPost,buildLocalMomentFeedback,buildMomentWritingAssistPrompt,createLocalWritingAssist,parseMomentAssistResponse} from '../services/momentsContentService';
import {HEART_REACTION} from '../services/momentsCloudService';
import {buildLocalMomentPost,buildMomentComment,buildRepostStateUpdate,buildStoryEventSuffix,incrementShareInPostList,resolveLocalizedPersonaName} from '../services/momentsPostBuilder';
import {announceCommentCreated,announceMomentCreated,changed,currentTarget,draftGuard,failure,mutateMoments,publiclyVisible,readMomentsSnapshot,replacePost,sameDraft,success,targetGuard,unchanged} from '../services/localMomentsStore';

const MomentsActionContext=createContext();
// eslint-disable-next-line react-refresh/only-export-components
export const useMomentsActions=()=>{
    const context=useContext(MomentsActionContext);
    if(!context)throw new Error('useMomentsActions must be used within a MomentsProvider');
    return context;
};
const personaFor=id=>INITIAL_PERSONAS.find(value=>value.id===id);
const getName=(id,lang)=>resolveLocalizedPersonaName(INITIAL_PERSONAS,id,lang);
const uniqueIds=(record,post)=>!record.posts.some(p=>p?.id===post.id);
const byId=(post,commentId)=>post.comments?.find(c=>c.id===commentId);
const validReply=(post,reply)=>!reply||byId(post,reply.commentId)?.authorId===reply.authorId;
const validCounter=post=>Number.isSafeInteger((post.shareCount??0)+1);
const usableTimestamp=value=>Number.isFinite(value)&&value>=0;
function personaPost(aiId,language,suffix=''){
    const persona=personaFor(aiId);if(!persona)return null;
    const location=getRandomLocation(aiId,language);
    const content=buildFallbackMomentPost({persona,language,timeContext:getTimeContext(),location});
    return buildLocalMomentPost(content+suffix,[],null,aiId,{location,language},language);
}
function append(record,post){
    return {...record,posts:[post,...record.posts]};
}
function withPersonaPosts(record,posts,now){
    const last=record.lastAIPostTime;
    if(last!=null&&(typeof last!=='object'||Array.isArray(last)))return null;
    return {...record,posts:[...posts,...record.posts],lastAIPostTime:{...last,...Object.fromEntries(posts.map(p=>[p.authorId,now]))}};
}
export const MomentsActionProvider=({children,localSnapshot,setImageApiKey,cloudMode=false,cloudSession,cloudGeneration})=>{
    const {language,resolvedAiLanguage}=useLanguage();
    const preferredLanguage=resolvedAiLanguage||language||'zh';
    const submit=useCallback((fn,signal,opened=localSnapshot)=>mutateMoments(opened,fn,signal),[localSnapshot]);
    function operate(postId,apply,guard,signal){
        const expected=guard===undefined?targetGuard(localSnapshot,postId):guard;
        const opened=guard!==undefined?readMomentsSnapshot():localSnapshot;
        return submit(snapshot=>{
            const post=currentTarget(snapshot,expected);
            if(!post||post.id!==postId)return unchanged(snapshot.record,failure());
            return apply(snapshot,post);
        },signal,opened);
    }
    const createPost=async(content,images=[],video=null,authorId='user-me',options={})=>{
        const {openedDraft,signal,...postOptions}=options;
        if(authorId!=='user-me'&&!personaFor(authorId))return failure();
        const post=buildLocalMomentPost(content,images,video,authorId,postOptions,preferredLanguage);
        if(!post.content&&!post.images.length&&!post.video)return failure('local_moments_empty');
        const result=await submit(snapshot=>{
            const {record}=snapshot;
            if(!uniqueIds(record,post)||openedDraft!==undefined&&!sameDraft(snapshot,openedDraft))return unchanged(record,failure());
            const next={...append(record,post),...(openedDraft!==undefined?{draft:null}:{})};
            return changed(next,success({id:post.id,guard:targetGuard({...snapshot,record:next},post.id),draftGuard:draftGuard({...snapshot,record:next})}));
        },signal,openedDraft!==undefined?readMomentsSnapshot():localSnapshot);
        if(result.success&&authorId==='user-me'&&publiclyVisible(post))announceMomentCreated(result.guard);
        return result;
    };
    const deletePost=(postId,guard,signal)=>operate(postId,({record},post)=>
        post.authorId!=='user-me'?unchanged(record,failure()):changed({...record,posts:record.posts.filter(p=>p!==post)}),guard,signal);
    const toggleLike=(postId,userId='user-me',guard,signal)=>operate(postId,({record},post)=>{
        const likes=post.likes??[];
        if(userId!=='user-me'&&!publiclyVisible(post))return unchanged(record,failure());
        const next=userId==='user-me'&&likes.includes(userId)?likes.filter(id=>id!==userId):likes.includes(userId)?likes:[...likes,userId];
        return next===likes?unchanged(record,success()):changed(replacePost(record,post,{...post,likes:next}));
    },guard,signal);
    const addReaction=(postId,emoji,userId='user-me',guard,signal)=>operate(postId,({record},post)=>{
        if(!['😂','❤️','👍','🔥','😮','😢'].includes(emoji)||(userId!=='user-me'&&!publiclyVisible(post)))return unchanged(record,failure());
        const reactions=post.reactions??{},users=reactions[emoji]??[];
        return users.includes(userId)?unchanged(record,success()):changed(replacePost(record,post,{...post,reactions:{...reactions,[emoji]:[...users,userId]}}));
    },guard,signal);
    const addComment=async(postId,content,authorId='user-me',replyTo=null,guard,signal)=>{
        const result=await operate(postId,(snapshot,post)=>{
        const {record}=snapshot;
        if(!validReply(post,replyTo)||(authorId!=='user-me'&&!publiclyVisible(post)))return unchanged(record,failure());
        const comment=buildMomentComment(content,authorId,replyTo,preferredLanguage);
        if(!comment.content||byId(post,comment.id))return unchanged(record,failure('local_moments_empty'));
        const next=replacePost(record,post,{...post,comments:[...(post.comments??[]),comment]});
        return changed(next,success({comment,guard:targetGuard({...snapshot,record:next},postId),replyActor:authorId==='user-me'&&publiclyVisible(post)&&personaFor(post.authorId)?post.authorId:null}));
        },guard,signal);
        if(result.success&&result.replyActor)announceCommentCreated(result);
        return result;
    };
    const deleteComment=(postId,commentId,guard,signal)=>operate(postId,({record},post)=>{
        if(byId(post,commentId)?.authorId!=='user-me')return unchanged(record,failure());
        return changed(replacePost(record,post,{...post,comments:post.comments.filter(c=>c.id!==commentId)}));
    },guard,signal);
    const incrementShare=(postId,meta={},guard,signal)=>operate(postId,({record},post)=>{
        if(!publiclyVisible(post)||!validCounter(post))return unchanged(record,failure());
        return changed(replacePost(record,post,incrementShareInPostList([post],postId,meta)[0]));
    },guard,signal);
    const repostPost=async(postId,note='',authorId='user-me',guard,signal)=>{
        const result=await operate(postId,(snapshot,post)=>{
        const {record}=snapshot;
        // None of the local visibility labels grants permission to widen a
        // restricted post into a public repost. Keep the source unchanged.
        if(!publiclyVisible(post)||!validCounter(post))return unchanged(record,failure());
        const outcome=buildRepostStateUpdate({posts:[post],postId,note,authorId,preferredLanguage,getLocalizedName:getName});
        if(!outcome.posts||!uniqueIds(record,outcome.posts[0]))return unchanged(record,failure());
        const next=append(replacePost(record,post,outcome.posts[1]),outcome.posts[0]);
        return changed(next,success({id:outcome.repostId,guard:targetGuard({...snapshot,record:next},outcome.repostId)}));
        },guard,signal);
        if(result.success&&authorId==='user-me')announceMomentCreated(result.guard);
        return result;
    };
    const shareToChat=(postId,chatId,appendChat,guard,signal)=>operate(postId,({record},post)=>{
        if(!publiclyVisible(post)||!validCounter(post))return unchanged(record,failure());
        const next=replacePost(record,post,incrementShareInPostList([post],postId,{target:'chat',targetId:chatId})[0]);
        let receipt;
        try{receipt=appendChat(post);}catch{/* unknown append outcome */}
        if(receipt!=='queued')return unchanged(record,failure(receipt==='busy'?'local_moments_chat_busy':'local_moments_chat_unknown'));
        return changed(next,success({queued:true}));
    },guard,signal);
    const setImageApiConfig=async(apiKey,apiUrl)=>{
        const result=await submit(({record})=>changed({...record,imageApiUrl:apiUrl}));
        if(result.success)setImageApiKey(typeof apiKey==='string'?apiKey:'');return result;
    };
    const saveDraft=(draft,guard=draftGuard(localSnapshot),signal)=>submit(snapshot=>{
        if(!sameDraft(snapshot,guard))return unchanged(snapshot.record,failure());
        const next={...snapshot.record,draft};
        const receipt=draftGuard({...snapshot,record:next});
        if(!receipt)return unchanged(snapshot.record,failure('local_moments_unavailable'));
        return receipt.token===guard.token?unchanged(snapshot.record,success({guard:receipt})):changed(next,success({guard:receipt}));
    },signal,readMomentsSnapshot());
    const clearDraft=(guard,signal)=>saveDraft(null,guard,signal);
    const generateWritingAssist=async({content='',location=''}={})=>{
        const fallback=createLocalWritingAssist({content,language:preferredLanguage,location});
        if(!content.trim())return fallback;
        const response=await callMomentsAI([{role:'system',content:buildMomentWritingAssistPrompt(preferredLanguage)},
            {role:'user',content:`Draft:\n${content}\n\nLocation: ${location||'N/A'}`}],260);
        return parseMomentAssistResponse(response,preferredLanguage,fallback);
    };
    const generateAIFeedback=(postId,aiId,guard,signal)=>operate(postId,({record},post)=>{
        if(!publiclyVisible(post)||post.aiFeedback)return unchanged(record,failure());
        const persona=personaFor(aiId)||INITIAL_PERSONAS.find(p=>evaluateInterestMatch(post.content,p.interests))||INITIAL_PERSONAS[0];
        const lang=post.language||preferredLanguage;
        const aiFeedback={...buildLocalMomentFeedback(post,lang),authorId:persona.id,authorName:getName(persona.id,lang),generatedAt:new Date().toISOString()};
        return changed(replacePost(record,post,{...post,aiFeedback}));
    },guard,signal);
    const generateAIComment=(postId,aiId,replyTo=null,guard,signal)=>operate(postId,({record},post)=>{
        const persona=personaFor(aiId);
        if(!persona||!publiclyVisible(post)||!validReply(post,replyTo))return unchanged(record,failure());
        if(replyTo?.sourceComment&&JSON.stringify(byId(post,replyTo.commentId))!==JSON.stringify(replyTo.sourceComment))return unchanged(record,failure());
        if((post.comments??[]).some(c=>c.authorId===aiId&&(c.replyTo?.commentId??null)===(replyTo?.commentId??null)))return unchanged(record,success());
        const lang=post.language||preferredLanguage;
        const reply=replyTo?byId(post,replyTo.commentId):null;
        const content=buildFallbackMomentComment({persona,language:lang,postAuthorName:getName(post.authorId,lang),postContent:post.content,replyToComment:reply});
        const replyData=replyTo?{commentId:replyTo.commentId,authorId:replyTo.authorId,authorName:replyTo.authorName}:null;
        const comment=buildMomentComment(content,aiId,replyData,lang);
        if(!comment.content||byId(post,comment.id))return unchanged(record,failure());
        return changed(replacePost(record,post,{...post,comments:[...(post.comments??[]),comment]}));
    },guard,signal);
    // Scheduling is local/template-only. State and the cooldown/day receipt
    // share one mutation; legacy archives need no new persistent fields.
    const seedLocalFeed=(ids,expected,signal)=>submit(snapshot=>{
        if(snapshot.epoch!==expected||snapshot.raw!==null)return unchanged(snapshot.record,failure());
        const now=Date.now(),next=withPersonaPosts(snapshot.record,ids.map(id=>personaPost(id,preferredLanguage)).filter(Boolean),now);
        return next?changed(next):unchanged(snapshot.record,failure());
    },signal,readMomentsSnapshot());
    const generateDynamicAIPost=(aiId,{minInterval=30*60*1000,expected=localSnapshot?.epoch,signal}={})=>submit(snapshot=>{
        const {record}=snapshot,now=Date.now(),last=record.lastAIPostTime?.[aiId]??0;
        if(snapshot.raw===null||snapshot.epoch!==expected||!usableTimestamp(last)||now-last<minInterval)return unchanged(record,failure());
        const post=personaPost(aiId,preferredLanguage);
        if(!post||!uniqueIds(record,post))return unchanged(record,failure());
        const next=withPersonaPosts(record,[post],now);return next?changed(next):unchanged(record,failure());
    },signal,readMomentsSnapshot());
    const generateStoryPosts=(candidates,today,expected,signal)=>submit(snapshot=>{
        const {record}=snapshot,now=Date.now();
        if(snapshot.raw===null||snapshot.epoch!==expected||new Date(now).toDateString()!==today||record.lastStoryEventDate===today)return unchanged(record,failure());
        if(record.lastStoryEventDate!=null&&typeof record.lastStoryEventDate!=='string')return unchanged(record,failure());
        const day=new Date(now);day.setHours(0,0,0,0);
        const seen=new Set(record.posts.filter(p=>p&&new Date(p.createdAt)>=day).map(p=>p.authorId));
        const posts=[];
        for(const candidate of candidates){
            if(seen.has(candidate.id))continue;
            const post=personaPost(candidate.id,preferredLanguage,' '+buildStoryEventSuffix(candidate.type,candidate.name,preferredLanguage));
            if(post){seen.add(candidate.id);posts.push(post);}
        }
        const next=withPersonaPosts(record,posts,now);return next?changed({...next,lastStoryEventDate:today}):unchanged(record,failure());
    },signal,readMomentsSnapshot());
    const local={createPost,deletePost,toggleLike,addReaction,addComment,deleteComment,incrementShare,repostPost,shareToChat,setImageApiConfig,saveDraft,clearDraft,
        generateWritingAssist,generateAIFeedback,seedLocalFeed,generateDynamicAIPost,generateAIComment,generateStoryPosts,buildCommentSuggestions};
    // Hosted actions never fall through to the legacy feed, even when the
    // caller is a template persona or an unsupported local-only control.
    const hosted = useMemo(() => {
        if (!cloudMode) return null;
        const unsupported = () => cloudSession.unsupported(cloudGeneration, 'This action is not available for cloud moments');
        return {
        createPost: (content, images = [], video = null, authorId = 'user-me', options = {}) =>
            cloudSession.createPost(cloudGeneration, content, images, video, authorId, { ...options, language: options.language || preferredLanguage }),
        deletePost: postId => cloudSession.remove(cloudGeneration, postId),
        toggleLike: (postId, userId = 'user-me') => cloudSession.reaction(cloudGeneration, postId, HEART_REACTION, userId),
        addReaction: (postId, emoji, userId = 'user-me') => cloudSession.reaction(cloudGeneration, postId, emoji, userId),
        addComment: (postId, content, authorId = 'user-me', replyTo = null) =>
            cloudSession.comment(cloudGeneration, postId, content, authorId, replyTo, preferredLanguage),
        deleteComment: unsupported, incrementShare: unsupported, repostPost: unsupported, setImageApiConfig: unsupported,
        saveDraft: draft => cloudSession.saveDraft(cloudGeneration, draft),
        clearDraft: () => cloudSession.clearDraft(cloudGeneration),
        generateWritingAssist: async ({ content = '', location = '' } = {}) => createLocalWritingAssist({ content, language: preferredLanguage, location }),
        generateAIFeedback: async () => null, generateDynamicAIPost: async () => false,
        generateAIComment: async () => null, generateStoryPost: async () => false, buildCommentSuggestions,
        };
    }, [cloudMode, cloudSession, cloudGeneration, preferredLanguage]);

    return (
        <MomentsActionContext.Provider value={cloudMode ? hosted : local}>
            {children}
        </MomentsActionContext.Provider>
    );
};
