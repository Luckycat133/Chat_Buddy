/** The current Sensei tool ledger and older report-only history are separate
 * read projections of browser-local data, not inferred conversation metrics. */
import React, {useMemo,useRef,useState,useLayoutEffect} from 'react';
import {X,GraduationCap,Download,TrendingUp,CheckCircle} from 'lucide-react';
import {useFocusTrap} from '../hooks/useFocusTrap';
import {useLanguage} from '../context/LanguageContext';
import {useEducationSnapshot} from '../hooks/useEducationSnapshot.js';
import {projectLearningReport,averageQuizScore,formatLearningReport} from '../data/learningReport.js';
import {readEducationSnapshot} from '../services/storage/educationAuthority.js';
import {withLocalDataMutation} from '../config/localBackupStore.js';
import {cn} from '../utils/cn';

function ProgressBar({value}){
    if(value===null)return null;
    return <div className="h-1.5 rounded-full bg-[var(--color-bg-hover)] overflow-hidden">
        <div className="h-full rounded-full transition-all duration-500" style={{width:value+'%',background:'var(--color-primary)'}} />
    </div>;
}
function StatCard({icon,label,value,color}){
    return <div className="flex items-center gap-3 p-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-bg-white)]">
        <div className={cn('w-8 h-8 rounded-[var(--radius-md)] flex items-center justify-center',color)}>{icon}</div>
        <div><p className="text-[10px] text-[var(--color-text-muted)]">{label}</p>
            <p className="text-lg font-display font-bold text-[var(--color-text-main)]">{value}</p></div>
    </div>;
}
function ReportSection({section,t}){
    const average=averageQuizScore(section.quizzes);
    return <section aria-label={t(section.key)} className="space-y-3">
        <h3 className="font-semibold text-sm text-[var(--color-text-main)]">{t(section.key)}</h3>
        <div className="grid grid-cols-2 gap-2">
            <StatCard icon={<TrendingUp size={16} className="text-white"/>} label={t('learning_sessions')} value={section.sessions}
                color="bg-gradient-to-br from-blue-400 to-indigo-500"/>
            <StatCard icon={<CheckCircle size={16} className="text-white"/>} label={t('learning_avg_score')} value={average===null?'—':average+'%'}
                color="bg-gradient-to-br from-emerald-400 to-teal-500"/>
        </div>
        {section.totalMessages!==undefined&&<p className="text-xs text-[var(--color-text-muted)]">{t('learning_export_messages')}: {section.totalMessages}</p>}
        {!!section.topics.length&&<div>
            <p className="text-xs font-semibold text-[var(--color-text-main)] mb-2">{t('learning_topics')} ({section.topics.length})</p>
            <div className="space-y-2.5">
                {section.topics.map((topic,index)=><div key={topic.id??index} className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-[var(--color-text-secondary)] break-all">{topic.name}</span>
                        <span className="text-[10px] text-[var(--color-text-muted)] text-right">
                            {topic.statuses?topic.statuses.map(status=>t(status)).join(' · '):topic.mastery===null?'—':topic.mastery+'%'}
                        </span>
                    </div>
                    {topic.statuses===undefined&&<ProgressBar value={topic.mastery}/>}
                </div>)}
            </div>
        </div>}
        {!!section.quizzes.length&&<div>
            <p className="text-xs font-semibold text-[var(--color-text-main)] mb-2">{t('learning_quizzes')} ({section.quizzes.length})</p>
            <div className="space-y-2">
                {section.quizzes.map((quiz,index)=><div key={index} className="flex items-center gap-3 p-2.5 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-bg-white)]">
                    <div className={cn('w-7 h-7 rounded-full flex items-center justify-center shrink-0 text-[10px] font-bold text-white',
                        quiz.percentage>=70?'bg-emerald-500':'bg-amber-500')}>{quiz.percentage}%</div>
                    <div className="flex-1 min-w-0">
                        <p className="text-xs font-semibold text-[var(--color-text-main)] truncate">{quiz.name}</p>
                        <p className="text-[10px] text-[var(--color-text-muted)]">{quiz.score}/{quiz.total} · {quiz.date}</p>
                    </div>
                </div>)}
            </div>
        </div>}
    </section>;
}

export default function LearningReportPanel({onClose}){
    const {t,language}=useLanguage();
    const trapRef=useFocusTrap(true,onClose);
    const {snapshot,refresh}=useEducationSnapshot();
    const report=useMemo(()=>projectLearningReport(snapshot,language),[snapshot,language]);
    const [pending,setPending]=useState(false),[error,setError]=useState(null);
    const exportOwner=useRef(null);
    useLayoutEffect(()=>()=>{exportOwner.current=null;},[]);
    const download=async()=>{
        if(exportOwner.current)return;
        const owner={};exportOwner.current=owner;setPending(true);setError(null);
        const active=()=>exportOwner.current===owner;
        try{
            const captured=await withLocalDataMutation(()=>projectLearningReport(readEducationSnapshot(),language));
            if(!active())return;
            if(!captured.sections.length)throw new Error('learning_export_failed');
            const now=new Date();
            const blob=new Blob([formatLearningReport(captured,t,now)],{type:'text/plain;charset=utf-8'});
            const url=URL.createObjectURL(blob);
            try{
                const link=document.createElement('a');
                link.href=url;link.download='sensei-report-'+now.toISOString().split('T')[0]+'.txt';
                link.click();
            }finally{URL.revokeObjectURL(url);}
        }catch(cause){
            if(active())setError(cause?.message==='local_data_busy'?'local_data_busy':'learning_export_failed');
        }finally{
            if(active()){exportOwner.current=null;setPending(false);refresh();}
        }
    };
    return <div className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center p-4">
        <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose}/>
        <div ref={trapRef} role="dialog" aria-modal="true" aria-label={t('learning_report_title')} className="relative w-full max-w-md glass-crystal rounded-[var(--radius-2xl)] shadow-floating flex flex-col max-h-[85vh] overflow-hidden animate-scale-spring">
            <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-[var(--color-border)]">
                <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-[var(--radius-lg)] bg-gradient-to-br from-amber-400 to-orange-500 flex items-center justify-center">
                        <GraduationCap size={18} className="text-white"/>
                    </div>
                    <div>
                        <h2 className="font-display font-bold text-[var(--color-text-main)]">{t('learning_report_title')}</h2>
                        <p className="text-xs text-[var(--color-text-muted)]">{t('learning_report_desc')}</p>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    {!!report.sections.length&&<button type="button" aria-label={t('export')} title={t('export')} onClick={download} disabled={pending}
                        className="p-2 rounded-full hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] transition-colors"><Download size={16}/></button>}
                    <button type="button" aria-label={t('close')} onClick={onClose} className="p-2 rounded-full hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] transition-colors"><X size={18}/></button>
                </div>
            </div>
            <div className="flex-1 overflow-y-auto custom-scrollbar px-5 py-4 space-y-4">
                <p className="text-xs text-[var(--color-text-muted)]">{t('learning_local_only')}</p>
                {report.warning&&<div role="status" className="text-xs text-[var(--color-text-muted)]">
                    {t('learning_retained_warning')} <button type="button" className="underline" onClick={refresh}>{t('learning_retry_read')}</button>
                </div>}
                {!report.sections.length&&!report.warning&&<div className="text-center py-12">
                    <GraduationCap size={48} className="mx-auto text-[var(--color-text-muted)] opacity-30 mb-3"/>
                    <p className="text-sm text-[var(--color-text-muted)]">{t('learning_no_data')}</p>
                    <p className="text-xs text-[var(--color-text-muted)] mt-1">{t('learning_no_data_hint')}</p>
                </div>}
                {report.sections.map(section=><ReportSection key={section.key} section={section} t={t}/>)}
                {error&&<p role="alert" className="text-xs text-[var(--color-danger)]">{t(error)}</p>}
            </div>
        </div>
    </div>;
}
