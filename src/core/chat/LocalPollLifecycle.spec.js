import {describe,expect,it,vi} from 'vitest';
import {votePoll,buildLocalPoll,projectPollPrompt} from './ChatPollManager';
const poll=(over={})=>({id:'poll-a',question:'Synthetic choice',options:[{id:'a',text:'A',votes:['user-me']},{id:'b',text:'B',votes:[]}],isMultiChoice:false,...over});
const chat=(p=poll())=>({id:'chat-a',participants:['user-me','ai-1'],polls:[p]});
describe('existing local vote authority',()=>{
 it('refuses an unknown option without clearing the previous single vote',()=>{
    const current=chat(),before=JSON.stringify(current);const result=votePoll(current,'poll-a','missing','switch');
    expect(result.success).toBe(false);expect(result.chat).toBe(current);expect(JSON.stringify(current)).toBe(before);
 });
 it('an add intent cannot create two votes on a single-choice ballot',()=>{
    const current=chat(),result=votePoll(current,'poll-a','b','add');
    expect(result.success).toBe(true);expect(result.chat.polls[0].options.map(o=>o.votes)).toEqual([[],['user-me']]);
 });
 it('rejects a non-action rather than silently interpreting it as a switch',()=>{
    const current=chat(),result=votePoll(current,'poll-a','b','typo');expect(result.success).toBe(false);expect(result.chat).toBe(current);
 });
 it('a malformed expiry is retained but cannot grant an unbounded vote window',()=>{
    const current=chat(poll({expiresAt:'not a timestamp'})),result=votePoll(current,'poll-a','b','switch');expect(result.success).toBe(false);expect(result.chat).toBe(current);
 });
 it('ambiguous duplicate poll identities never select an arbitrary ballot',()=>{
    const current={...chat(),polls:[poll(),poll({question:'Replacement'})]},result=votePoll(current,'poll-a','b','switch');expect(result.success).toBe(false);expect(result.chat).toBe(current);
 });
 it('ambiguous option identities never apply a vote to multiple retained choices',()=>{
    const current=chat(poll({options:[{id:'a',text:'one',votes:[]},{id:'a',text:'other',votes:[]}]}));const result=votePoll(current,'poll-a','a','switch');expect(result.success).toBe(false);expect(result.chat).toBe(current);
 });
 it('a legacy poll explicitly belonging to another conversation is not mutated here',()=>{
    const current=chat(poll({chatId:'other-chat'})),result=votePoll(current,'poll-a','b','switch');expect(result.success).toBe(false);expect(result.chat).toBe(current);
 });
 it('an existing malformed vote list is not converted to a writable ballot by exception or silent repair',()=>{
    const current=chat(poll({options:[{id:'a',text:'A',votes:5},{id:'b',text:'B',votes:[]}]}));let result;
    expect(()=>{result=votePoll(current,'poll-a','b','switch');}).not.toThrow();
    expect(result.success).toBe(false);expect(result.chat).toBe(current);
 });
 it('an exact expiry boundary is closed; legitimate older no-expiry records continue switching',()=>{
    vi.useFakeTimers();try{
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        const closed=chat(poll({expiresAt:new Date().toISOString()}));expect(votePoll(closed,'poll-a','b','switch')).toMatchObject({success:false,error:'Poll has expired'});
        const open=chat(poll());expect(votePoll(open,'poll-a','b','switch').chat.polls[0].options.map(o=>o.votes)).toEqual([[],['user-me']]);
    }finally{vi.useRealTimers();}
 });
 it('expiry validation, legacy read-only poll text and cross-conversation projection share the same definition',()=>{
    const now=Date.parse('2026-01-01T00:00:00Z');
    const draft={id:'new',chatId:'chat-a',question:'Question',options:['A','B'],isMultiChoice:false,isAnonymous:true,expiresIn:'0'};
    expect(buildLocalPoll(draft,now)).toMatchObject({expiresAt:null});
    expect(buildLocalPoll({...draft,expiresIn:'1.5'},now)).toBeNull();
    expect(buildLocalPoll({...draft,options:['A',' A ']},now)).toBeNull();
    expect(projectPollPrompt([poll({chatId:'other'})],'poll-a','chat-a',now)).toBeNull();
    expect(projectPollPrompt([poll(),poll()],'poll-a','chat-a',now)).toBeNull();
    expect(projectPollPrompt([poll({expiresAt:new Date(now).toISOString()})],'poll-a','chat-a',now)).toContain('Poll ended.');
    const old={id:'old',question:'Historical',options:[{text:'A'}]};
    expect(projectPollPrompt([old],'old','chat-a',now)).toContain('Poll unavailable for voting.');
    expect(projectPollPrompt([old],'old','chat-a',now)).toContain('Historical');
 });
});
