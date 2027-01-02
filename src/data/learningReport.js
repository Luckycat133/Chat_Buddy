import {KNOWLEDGE_NODES} from './knowledgeGraph.js';
import {projectLearnerProfile} from './learnerProfile.js';
import {LEGACY_REPORT_KEY,parseEducationRaw,plain,text,own} from '../services/storage/educationAuthority.js';

export const averageQuizScore = quizzes => quizzes.length
    ? Math.round(quizzes.reduce((sum,row)=>sum+row.percentage,0)/quizzes.length) : null;

export function learningTopicName(id,language){
    const topic=Object.hasOwn(KNOWLEDGE_NODES,id)?KNOWLEDGE_NODES[id]:null;
    return topic?(language==='zh'?topic.title:topic.title_en||topic.title):id;
}
const validCount=value=>Number.isSafeInteger(value)&&value>=0;
const validScore=(score,total)=>Number.isFinite(score)&&Number.isFinite(total)&&score>=0&&total>0&&score<=total;
const dateLabel=value=>text(value)?value:'—';

function projectHistoricalReport(raw){
    const record=parseEducationRaw(raw,{},plain);
    if(!record)return {topics:[],quizzes:[],sessions:0,totalMessages:0,warning:true,available:false};
    let warning=false;
    const list=key=>{
        const value=own(record,key);
        if(value===undefined)return [];
        if(!Array.isArray(value)){warning=true;return [];}
        return value;
    };
    const number=key=>{
        const value=own(record,key);
        if(value===undefined)return 0;
        if(validCount(value))return value;
        warning=true;return 0;
    };
    const topics=[],quizzes=[];
    for(const row of list('topics')){
        if(!plain(row)||!text(row.name)){warning=true;continue;}
        const mastery=row.mastery;
        if(mastery!==undefined&&(!Number.isFinite(mastery)||mastery<0||mastery>100)){warning=true;topics.push({name:row.name,mastery:null});}
        else topics.push({name:row.name,mastery:mastery??0});
    }
    for(const row of list('quizzes')){
        if(!plain(row)||!text(row.topic)||!validScore(row.score,row.total)){warning=true;continue;}
        quizzes.push({name:row.topic,score:row.score,total:row.total,date:dateLabel(row.date),percentage:Math.round(row.score/row.total*100)});
    }
    const sessions=number('sessions'),totalMessages=number('totalMessages');
    return {topics,quizzes,sessions,totalMessages,warning,available:true};
}

/** There are two legitimately different historical shapes. Never infer
 * mastery percentages, time, or session counts from a chat, nor combine the
 * two ledgers into fabricated totals. Preserve each source separately. */
export function projectLearningReport(snapshot,language){
    const learner=projectLearnerProfile(snapshot.learnerRaw),profile=learner.profile;
    const currentTopics=new Map();
    for(const [field,status] of [['mastered','learning_mastered'],['in_progress','learning_in_progress'],['struggled_with','learning_struggling']]){
        for(const id of profile[field]){
            const topic=currentTopics.get(id)||{id,name:learningTopicName(id,language),statuses:[]};
            topic.statuses.push(status);currentTopics.set(id,topic);
        }
    }
    const current={
        key:'learning_current_records',topics:[...currentTopics.values()],
        quizzes:profile.quiz_history.map(row=>({name:learningTopicName(row.topicId,language),score:row.score,total:row.total,
            percentage:row.percentage,date:dateLabel(row.timestamp)})),
        sessions:profile.session_count,warning:learner.warning,
    };
    const historical={key:'learning_historical_records',...projectHistoricalReport(snapshot.raw[LEGACY_REPORT_KEY])};
    const sections=[current,historical].filter(section=>section.topics.length||section.quizzes.length||section.sessions||section.totalMessages);
    return {sections,warning:learner.warning||historical.warning};
}

export function formatLearningReport(report,t,now=new Date()){
    const lines=[t('learning_export_title'),now.toLocaleDateString(),''];
    if(report.warning)lines.push(t('learning_retained_warning'),'');
    for(const section of report.sections){
        lines.push(t(section.key),t('learning_export_sessions')+': '+section.sessions);
        if(section.totalMessages!==undefined)lines.push(t('learning_export_messages')+': '+section.totalMessages);
        const average=averageQuizScore(section.quizzes);
        lines.push(t('learning_avg_score')+': '+(average===null?'—':average+'%'),
            t('learning_export_topics_count')+': '+section.topics.length,'',t('learning_export_topics_studied'));
        for(const topic of section.topics){
            const detail=topic.statuses?topic.statuses.map(status=>t(status)).join(', '):t('learning_export_mastery')+': '+(topic.mastery===null?'—':topic.mastery+'%');
            lines.push('  • '+topic.name+' ('+detail+')');
        }
        lines.push('',t('learning_export_quiz_records'));
        for(const quiz of section.quizzes)lines.push('  • '+quiz.name+': '+quiz.score+'/'+quiz.total+' ('+quiz.date+')');
        lines.push('');
    }
    return lines.join('\n');
}
