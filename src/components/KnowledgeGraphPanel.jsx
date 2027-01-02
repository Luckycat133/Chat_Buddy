/**
 * T15: KnowledgeGraphPanel
 * View the knowledge graph and add custom concept nodes for Sensei.
 */
import React, { useState, useMemo, useRef, useLayoutEffect } from 'react';
import { X, Network, Plus, Trash2, Search } from 'lucide-react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useLanguage } from '../context/LanguageContext';
import { builtinConcepts,projectCustomGraph,conceptName,searchConcepts,mutateCustomGraph } from '../data/customKnowledgeGraph.js';
import { CUSTOM_GRAPH_KEY } from '../services/storage/educationAuthority.js';
import { useEducationSnapshot } from '../hooks/useEducationSnapshot.js';
import { cn } from '../utils/cn';

const CATEGORY_COLORS = {
    math: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300',
    programming: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300',
    science: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300',
    language: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300',
    work: 'bg-pink-100 text-pink-700 dark:bg-pink-900/30 dark:text-pink-300',
    custom: 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300',
};

function NodeCard({ node, language, t, concepts, onDelete, busy }) {
    const prereqs = node.prerequisites;
    const title = conceptName(node,language);
    const colorCls = Object.hasOwn(CATEGORY_COLORS,node.category) ? CATEGORY_COLORS[node.category] : CATEGORY_COLORS.custom;

    return (
        <div className="flex items-start gap-3 p-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-bg-white)]">
            <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-sm text-[var(--color-text-main)]">
                        {title}
                    </span>
                    <span className={cn('text-[10px] px-1.5 py-0.5 rounded font-semibold', colorCls)}>
                        {node.category}
                    </span>
                    {node.difficulty && (
                        <span className="text-[10px] text-[var(--color-text-muted)]">
                            {'⭐'.repeat(node.difficulty)}
                        </span>
                    )}
                </div>
                <p className="text-[10px] text-[var(--color-text-muted)] break-all">{node.id}</p>
                {(node.description || node.description_zh) && (
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5 line-clamp-2">
                        {language === 'zh' ? (node.description_zh || node.description) : (node.description || node.description_zh)}
                    </p>
                )}
                {prereqs.length > 0 && (
                    <div className="flex items-center gap-1 mt-1 flex-wrap">
                        <span className="text-[10px] text-[var(--color-text-muted)]">{t('kg_requires')}</span>
                        {prereqs.map(p => (
                            <span key={p} className="text-[10px] px-1 py-0.5 rounded bg-[var(--color-bg-hover)] text-[var(--color-text-muted)]">
                                {conceptName(concepts.get(p),language)||p}{!concepts.has(p)?' ('+t('kg_unresolved')+')':''}
                            </span>
                        ))}
                    </div>
                )}
            </div>
            {node.isCustom && (
                <button
                    type="button" disabled={busy} aria-label={t('delete')+': '+title}
                    onClick={() => onDelete(node.id)}
                    className="p-1.5 text-[var(--color-text-muted)] hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-[var(--radius-sm)] transition-colors shrink-0"
                >
                    <Trash2 size={13} />
                </button>
            )}
        </div>
    );
}

export default function KnowledgeGraphPanel({ onClose }) {
    const { t, language } = useLanguage();
    const trapRef = useFocusTrap(true, onClose);
    const {snapshot,refresh}=useEducationSnapshot();
    const graph=useMemo(()=>projectCustomGraph(snapshot.raw[CUSTOM_GRAPH_KEY]),[snapshot]);
    const [search,setSearch]=useState('');
    const [showAddForm,setShowAddForm]=useState(false);
    const emptyDraft=()=>({name:'',name_zh:'',description:'',prerequisites:''});
    const [newNode,setNewNode]=useState(emptyDraft);
    const [activeTab,setActiveTab]=useState('all');
    const [pending,setPending]=useState(false);
    const [error,setError]=useState(null);
    const operation=useRef(null),formOpened=useRef(null);

    useLayoutEffect(()=>()=>{operation.current?.abort();operation.current=null;},[]);
    const allNodes=useMemo(()=>[...builtinConcepts,...graph.nodes],[graph]);
    const concepts=useMemo(()=>new Map(allNodes.map(node=>[node.id,node])),[allNodes]);
    const filtered=useMemo(()=>searchConcepts(allNodes,search,activeTab==='custom'),[allNodes,search,activeTab]);
    const busy=pending||!graph.writable;

    const update=async(command,opened,onSuccess)=>{
        if(operation.current||!graph.writable)return;
        const controller=new AbortController();operation.current=controller;
        const active=()=>operation.current===controller;
        setPending(true);setError(null);
        try{
            await mutateCustomGraph(opened,command,{signal:controller.signal});
            if(active()){refresh();onSuccess?.();}
        }catch(cause){
            if(active()){
                const next=refresh();
                if(command.kind==='add')formOpened.current=next;
                const reason=cause?.message;
                setError(reason==='local_data_busy'?'local_data_busy':
                    reason==='education_conflict'?'kg_conflict':
                    reason==='education_invalid_topic'?'kg_name_required':
                    reason==='education_read_failed'?'kg_read_failed':'kg_save_failed');
            }
        }finally{
            if(active()){operation.current=null;setPending(false);}
        }
    };
    const openForm=()=>{
        formOpened.current=snapshot;
        setError(null);setShowAddForm(true);
    };
    const cancelForm=()=>{
        operation.current?.abort();operation.current=null;
        formOpened.current=null;setPending(false);setError(null);
        setNewNode(emptyDraft());setShowAddForm(false);
    };
    const handleAddNode=()=>{
        if(!newNode.name.trim()){setError('kg_name_required');return;}
        return update({kind:'add',draft:newNode},formOpened.current,()=>{
            formOpened.current=null;setNewNode(emptyDraft());setShowAddForm(false);
        });
    };
    const handleDeleteCustom=nodeId=>update({kind:'delete',id:nodeId},snapshot);

    return (
        <div className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center p-4">
            <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
            <div ref={trapRef} role="dialog" aria-modal="true" aria-label={t('kg_title')} className="relative w-full max-w-lg glass-crystal rounded-[var(--radius-2xl)] shadow-floating flex flex-col max-h-[85vh] overflow-hidden animate-scale-spring">
                {/* Header */}
                <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-[var(--color-border)]">
                    <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-[var(--radius-lg)] bg-gradient-to-br from-violet-400 to-purple-500 flex items-center justify-center">
                            <Network size={18} className="text-white" />
                        </div>
                        <div>
                            <h2 className="font-display font-bold text-[var(--color-text-main)]">{t('kg_title')}</h2>
                            <p className="text-xs text-[var(--color-text-muted)]">
                                {builtinConcepts.length} {t('kg_builtin')} · {graph.nodes.length} {t('kg_custom')}
                            </p>
                        </div>
                    </div>
                    <button type="button" aria-label={t('close')} onClick={onClose} className="p-2 rounded-full hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] transition-colors">
                        <X size={18} />
                    </button>
                </div>

                {/* Search + Tabs */}
                <div className="px-5 pt-3 pb-2 space-y-2 border-b border-[var(--color-border)]">
                    <div className="relative">
                        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]" />
                        <input
                            type="text"
                            value={search}
                            onChange={e => setSearch(e.target.value)}
                            placeholder={t('kg_search_placeholder')}
                            className="w-full input-modern pl-8 text-sm py-2"
                        />
                    </div>
                    <div className="flex gap-1">
                        {[['all', t('kg_all')], ['custom', t('kg_custom_only')]].map(([tab, label]) => (
                            <button
                                key={tab}
                                onClick={() => setActiveTab(tab)}
                                className={cn(
                                    'px-3 py-1 rounded-full text-xs font-semibold transition-colors',
                                    activeTab === tab
                                        ? 'bg-[var(--color-primary)] text-[var(--color-on-primary)]'
                                        : 'text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)]'
                                )}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                </div>

                {/* This catalog does not expand the model-facing graph. */}
                <p className="px-5 pt-2 text-xs text-[var(--color-text-muted)]">{t('kg_local_only')}</p>
                {graph.warning && <div className="px-5 pt-2 text-xs text-[var(--color-text-muted)]" role="status">
                    {t(graph.writable?'kg_retained_warning':'kg_read_failed')}
                    {!graph.writable && <button className="ml-2 underline" type="button" onClick={refresh}>{t('kg_retry_read')}</button>}
                </div>}
                {/* Node List */}
                <div className="flex-1 overflow-y-auto custom-scrollbar px-5 py-3 space-y-2">
                    {filtered.map(node => (
                        <NodeCard
                            key={node.id}
                            node={node}
                            language={language}
                            t={t}
                            concepts={concepts}
                            onDelete={handleDeleteCustom}
                            busy={busy}
                        />
                    ))}
                    {filtered.length === 0 && (
                        <div className="text-center py-8 text-sm text-[var(--color-text-muted)]">
                            {t('kg_no_results')}
                        </div>
                    )}
                </div>

                {error && <p role="alert" className="px-5 py-2 text-xs text-[var(--color-danger)]">{t(error)}</p>}
                {/* Add Custom Node Form */}
                {showAddForm && (
                    <div className="px-5 pb-3 pt-3 border-t border-[var(--color-border)] space-y-2.5 bg-[var(--color-bg-hover)]">
                        <p className="text-xs font-semibold text-[var(--color-text-main)]">{t('kg_add_node')}</p>
                        <div className="grid grid-cols-2 gap-2">
                            <input type="text" placeholder={t('kg_name_en')} value={newNode.name} disabled={pending} onChange={e => setNewNode(p => ({ ...p, name: e.target.value }))} className="input-modern text-xs py-2" />
                            <input type="text" placeholder={t('kg_name_zh')} value={newNode.name_zh} disabled={pending} onChange={e => setNewNode(p => ({ ...p, name_zh: e.target.value }))} className="input-modern text-xs py-2" />
                        </div>
                        <input type="text" placeholder={t('kg_description')} value={newNode.description} disabled={pending} onChange={e => setNewNode(p => ({ ...p, description: e.target.value }))} className="w-full input-modern text-xs py-2" />
                        <input type="text" placeholder={t('kg_prerequisites_hint')} value={newNode.prerequisites} disabled={pending} onChange={e => setNewNode(p => ({ ...p, prerequisites: e.target.value }))} className="w-full input-modern text-xs py-2" />
                        <div className="flex gap-2">
                            <button type="button" onClick={handleAddNode} disabled={busy} className="flex-1 py-2 rounded-[var(--radius-lg)] bg-[var(--color-primary)] text-[var(--color-on-primary)] text-xs font-semibold hover:opacity-90">{t('kg_add_submit')}</button>
                            <button type="button" onClick={cancelForm} className="px-4 py-2 rounded-[var(--radius-lg)] text-xs text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)]">{t('cancel')}</button>
                        </div>
                    </div>
                )}

                {/* Footer */}
                {!showAddForm && (
                    <div className="px-5 pt-3 pb-5 border-t border-[var(--color-border)]">
                        <button
                            onClick={openForm} disabled={busy}
                            className="w-full flex items-center justify-center gap-2 py-2.5 rounded-[var(--radius-xl)] bg-gradient-to-r from-violet-500 to-purple-600 text-white font-semibold text-sm hover:opacity-90 active:scale-[0.98] transition-all"
                        >
                            <Plus size={15} />
                            {t('kg_add_concept')}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
