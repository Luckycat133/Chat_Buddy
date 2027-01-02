import {KNOWLEDGE_NODES,getPrerequisites} from './knowledgeGraph.js';
import {
    CUSTOM_GRAPH_KEY,parseEducationRaw,plain,text,educationError,withEducationMutation,commitEducationRaw,
} from '../services/storage/educationAuthority.js';

export const builtinConcepts=Object.values(KNOWLEDGE_NODES).map(node=>({
    ...node,name:node.title_en||node.title,name_zh:node.title,description_zh:node.description,
    // The curriculum's existing descriptions are Chinese; don't invent
    // translations or claim an English description that isn't supplied.
    isCustom:false,prerequisites:getPrerequisites(node.id,1),
}));
const builtinIds=new Set(builtinConcepts.map(node=>node.id));
const validName=row=>text(row?.name)||text(row?.name_zh);
const readable=row=>plain(row)&&text(row.id)&&validName(row)&&!builtinIds.has(row.id);

export function projectCustomGraph(raw){
    const record=parseEducationRaw(raw,[],Array.isArray);
    if(!record)return {record:null,nodes:[],warning:true,writable:false};
    const counts=new Map();
    for(const row of record)if(plain(row)&&text(row.id))counts.set(row.id,(counts.get(row.id)||0)+1);
    let warning=false;
    const nodes=[];
    for(const row of record){
        if(!readable(row)||counts.get(row.id)!==1){warning=true;continue;}
        const prerequisites=Array.isArray(row.prerequisites)?[...new Set(row.prerequisites.filter(text))]:[];
        if((row.prerequisites!==undefined&&!Array.isArray(row.prerequisites))||
            (Array.isArray(row.prerequisites)&&row.prerequisites.some(value=>!text(value))))warning=true;
        if(row.difficulty!==undefined&&(!Number.isInteger(row.difficulty)||row.difficulty<1||row.difficulty>5))warning=true;
        nodes.push({
            id:row.id,name:text(row.name)?row.name:row.name_zh,name_zh:text(row.name_zh)?row.name_zh:row.name,
            category:text(row.category)?row.category:'custom',description:text(row.description)?row.description:'',
            description_zh:text(row.description_zh)?row.description_zh:'',
            difficulty:Number.isInteger(row.difficulty)&&row.difficulty>=1&&row.difficulty<=5?row.difficulty:null,
            prerequisites,isCustom:true,
        });
    }
    return {record,nodes,warning,writable:true};
}

export const conceptName=(node,language)=>language==='zh'?(node?.name_zh||node?.name):(node?.name||node?.name_zh);
export function searchConcepts(nodes,query,customOnly=false){
    const q=query.trim().toLowerCase();
    return nodes.filter(node=>(!customOnly||node.isCustom)&&(!q||
        [node.id,node.name,node.name_zh,node.category].some(value=>typeof value==='string'&&value.toLowerCase().includes(q))));
}

function newCustomId(occupied){
    for(let attempt=0;attempt<10;attempt++){
        const id='custom-'+(globalThis.crypto?.randomUUID?.()??(Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)));
        if(!occupied.has(id))return id;
    }
    throw educationError('education_conflict');
}

/** Only the Settings concept catalog owns these user-authored presentation
 * rows. They remain local; no custom text or edges are added to Sensei's
 * model-facing built-in graph queries. */
export function mutateCustomGraph(opened,command,options){
    return withEducationMutation(current=>{
        if(opened?.epoch!==current.epoch||opened.raw[CUSTOM_GRAPH_KEY]!==current.raw[CUSTOM_GRAPH_KEY]) {
            throw educationError('education_conflict');
        }
        const view=projectCustomGraph(current.raw[CUSTOM_GRAPH_KEY]);
        if(!view.writable)throw educationError('education_read_failed');
        let next;
        if(command.kind==='add'){
            const draft=command.draft;
            if(!text(draft?.name))throw educationError('education_invalid_topic');
            const occupied=new Set([...builtinIds,...view.record.filter(row=>plain(row)&&text(row.id)).map(row=>row.id)]);
            const node={
                id:newCustomId(occupied),name:draft.name.trim(),name_zh:draft.name_zh?.trim()||draft.name.trim(),
                category:'custom',description:draft.description?.trim()||'',
                prerequisites:[...new Set((draft.prerequisites||'').split(',').map(value=>value.trim()).filter(Boolean))],
                isCustom:true,
            };
            next=[node,...view.record];
        }else if(command.kind==='delete'){
            if(!view.nodes.some(node=>node.id===command.id))throw educationError('education_conflict');
            // Only an unambiguous visible original row may be removed.
            next=view.record.filter(row=>row?.id!==command.id);
        }else throw educationError('education_invalid_record');
        commitEducationRaw(CUSTOM_GRAPH_KEY,current.raw[CUSTOM_GRAPH_KEY],JSON.stringify(next));
    },options);
}
