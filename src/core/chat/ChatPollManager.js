/** Local poll records retain their historical shape. Projection, command
 * admission and prompt/history lookup share unique identity and expiry rules. */
export const POLL_NOT_FOUND='Poll not found';
export const POLL_UNAVAILABLE='Poll unavailable';
export const POLL_EXPIRED='Poll has expired';
const isId=value=>typeof value==='string'&&value.length>0;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const validVotes=value=>value==null||Array.isArray(value)&&value.every(isId);

export function findUniquePoll(polls,id){
    if(!Array.isArray(polls)||!isId(id))return null;
    const rows=polls.filter(row=>row?.id===id);
    return rows.length===1&&plain(rows[0])?rows[0]:null;
}
export function pollDeadline(poll){
    if(poll?.expiresAt==null||poll.expiresAt==='')return null;
    if(typeof poll.expiresAt!=='string')return NaN;
    return Date.parse(poll.expiresAt);
}
export function validLocalPoll(poll,chatId){
    if(!plain(poll)||!isId(poll.id)||!Array.isArray(poll.options)||!poll.options.length||
        (poll.chatId!=null&&(!isId(poll.chatId)||chatId!=null&&poll.chatId!==chatId)))return false;
    if(poll.question!=null&&typeof poll.question!=='string')return false;
    if(poll.isMultiChoice!=null&&typeof poll.isMultiChoice!=='boolean'||poll.isAnonymous!=null&&typeof poll.isAnonymous!=='boolean')return false;
    if(Number.isNaN(pollDeadline(poll)))return false;
    return poll.options.every(opt=>plain(opt)&&isId(opt.id)&&typeof opt.text==='string'&&validVotes(opt.votes))&&
        new Set(poll.options.map(opt=>opt.id)).size===poll.options.length;
}
export function resolveLocalPoll(polls,id,chatId){
    const poll=findUniquePoll(polls,id);
    return validLocalPoll(poll,chatId)?poll:null;
}
export function pollDefinition(poll){
    if(!validLocalPoll(poll))return null;
    return JSON.stringify([poll.id,poll.chatId??null,poll.question??null,Boolean(poll.isMultiChoice),Boolean(poll.isAnonymous),
        poll.expiresAt??null,poll.createdAt??null,poll.options.map(opt=>[opt.id,opt.text])]);
}
export function projectPollPrompt(polls,id,chatId,now=Date.now()){
    const poll=findUniquePoll(polls,id);
    if(!poll||poll.chatId!=null&&chatId!=null&&poll.chatId!==chatId||
        typeof poll.question!=='string'||!Array.isArray(poll.options)||!poll.options.length||
        !poll.options.every(option=>plain(option)&&typeof option.text==='string'))return null;
    const deadline=pollDeadline(poll);
    const status=!validLocalPoll(poll,chatId)?'Poll unavailable for voting.':deadline!==null&&deadline<=now?'Poll ended.':'Please vote.';
    return `[System: Poll created: "${poll.question}". Options: ${poll.options.map((o,i)=>`${i+1}. ${o.text}`).join(', ')}. ${status}]`;
}
export function validPollDraft(question,options,expiresIn){
    const text=typeof question==='string'?question.trim():'';
    const choices=Array.isArray(options)&&options.every(x=>typeof x==='string')?options.map(x=>x.trim()).filter(Boolean):[];
    // Blank or zero retains the existing no-expiration option; positive
    // timers are whole hours bounded by the existing UI's 7-day maximum.
    const hours=expiresIn===''||expiresIn==null?0:Number(expiresIn);
    if(!text||text.length>100||choices.length<2||choices.length>10||choices.some(x=>x.length>50)||new Set(choices).size!==choices.length||
        !Number.isInteger(hours)||hours<0||hours>168)return null;
    return {question:text,choices,hours};
}
export function buildLocalPoll({id,chatId,question,options,isMultiChoice,isAnonymous,expiresIn},now=Date.now()){
    const draft=validPollDraft(question,options,expiresIn);
    if(!draft||!isId(id)||!isId(chatId)||typeof isMultiChoice!=='boolean'||typeof isAnonymous!=='boolean')return null;
    return {id,question:draft.question,options:draft.choices.map((text,i)=>({id:`opt-${i}`,text,votes:[]})),
        isMultiChoice,isAnonymous,expiresAt:draft.hours?new Date(now+draft.hours*3600000).toISOString():null,createdAt:new Date(now).toISOString(),chatId};
}
export function validateNewPoll(poll,chatId,now=Date.now()){
    if(!validLocalPoll(poll,chatId)||!/^[A-Za-z0-9_-]{1,128}$/.test(poll.id)||poll.chatId!==chatId||typeof poll.isMultiChoice!=='boolean'||typeof poll.isAnonymous!=='boolean'||
        !isId(poll.question)||poll.question!==poll.question.trim()||!poll.options.every(o=>o.text===o.text.trim()&&Array.isArray(o.votes)&&!o.votes.length)||
        !validPollDraft(poll.question,poll.options.map(o=>o.text),'')||poll.options.some(o=>!o.text))return false;
    const created=typeof poll.createdAt==='string'?Date.parse(poll.createdAt):NaN,deadline=pollDeadline(poll);
    return Number.isFinite(created)&&(deadline===null||deadline>now&&deadline>created&&deadline-created<=168*3600000);
}
export function votePoll(chat,pollId,optionId,action='switch',userId='user-me',expectedDefinition){
    const failed=error=>({success:false,error,chat});
    const poll=findUniquePoll(chat?.polls,pollId);
    if(!poll)return failed(Array.isArray(chat?.polls)&&chat.polls.some(p=>p?.id===pollId)?POLL_UNAVAILABLE:POLL_NOT_FOUND);
    const deadline=pollDeadline(poll);
    if(deadline!==null&&deadline<=Date.now())return failed(POLL_EXPIRED);
    if(!validLocalPoll(poll,chat.id)||!['add','remove','switch'].includes(action)||!isId(userId)||
        (Array.isArray(chat.participants)&&!chat.participants.includes(userId))||
        (expectedDefinition!==undefined&&(!expectedDefinition||expectedDefinition!==pollDefinition(poll))))return failed(POLL_UNAVAILABLE);
    const selected=poll.options.find(opt=>opt.id===optionId);
    if(!selected)return failed(POLL_UNAVAILABLE);
    const selectedVotes=selected.votes??[],has=selectedVotes.includes(userId);
    const include=action==='add'||action==='switch'&&!has;
    let changed=false;
    const options=poll.options.map(opt=>{
        const votes=opt.votes??[],target=opt===selected;
        let next=votes;
        if(target){
            if(include&&!votes.includes(userId))next=[...votes,userId];
            else if(!include&&votes.includes(userId))next=votes.filter(v=>v!==userId);
        }else if(!poll.isMultiChoice&&action!=='remove'&&votes.includes(userId))next=votes.filter(v=>v!==userId);
        if(next===votes)return opt;
        changed=true;return {...opt,votes:next};
    });
    if(!changed)return {success:true,chat};
    return {success:true,chat:{...chat,polls:chat.polls.map(row=>row===poll?{...poll,options}:row)}};
}

export function buildToolInputSummary(toolName, args) {
  const labels = {
    run_code: args?.language ? `Running ${args.language} code…` : 'Executing code…',
    search_docs: `Searching docs: "${args?.query || ''}"`,
    analyze_code: 'Analyzing code…',
    web_search: `Searching: "${args?.query || ''}"`,
    sonar_search: `Web search: "${args?.query || ''}"`,
    deep_research: `Deep research: "${args?.query || ''}"`,
    fact_check: `Fact-checking: "${args?.claim || ''}"`,
    cite_sources: 'Generating citations…',
    immersive_translate: `Translating to ${args?.targetLang || 'target language'}…`,
    detect_content_domain: 'Detecting content domain…',
    execute_math: `Computing: ${args?.expression || ''}`,
    check_prerequisites: `Checking prerequisites for "${args?.topic || ''}"`,
    generate_quiz: `Generating quiz on "${args?.topic || ''}"`,
    track_progress: `Tracking: ${args?.topic || ''} (${args?.status || ''})`,
    generate_image: `Generating image: "${args?.prompt || ''}"`,
    color_palette: `Building ${args?.mood || 'custom'} palette`,
    delegate_task: `Delegating to ${args?.agentId || 'agent'}…`,
    MEMORY_REQUEST: `Memory request → ${args?.target || ''}: "${args?.topic || ''}"`,
  };
  const summary = labels[toolName] || `Running tool: ${toolName}…`;
  return summary.length > 140 ? `${summary.slice(0, 137)}…` : summary;
}
