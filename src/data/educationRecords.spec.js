import {beforeEach,describe,expect,it,vi} from 'vitest';
import {getLearnerProfile,markAsMastered,markAsInProgress,recordQuizAttempt,getLearningSummary,recordStruggle} from './learnerProfile';
import {getPrerequisites,findTopicByKeyword,checkMissingPrerequisites} from './knowledgeGraph';
import {trackProgressTool,checkPrerequisitesTool,generateQuizTool} from '../features/chat/services/tools/educationTools';
import {planExplicitTool,buildNativeToolsForAI} from '../core/chat/AIToolIntent';
import {withLocalBackupOperation} from '../config/localBackupStore';

const LEARNER='sensei_learner_profile';
const persona = {toolsEnabled:true,tools:[{name:'track_progress'}]};
const stored=()=>JSON.parse(localStorage.getItem(LEARNER));
beforeEach(()=>localStorage.clear());

describe('the actual education tool / learner ledger',()=>{
    it('does not leak default mutable arrays from an absent profile to another read',()=>{
        const absent=getLearnerProfile();
        absent.mastered.push('not recorded');
        try { expect(getLearnerProfile().mastered).toEqual([]); } finally { absent.mastered.pop(); }
    });
    it('marks high-scoring quiz and the same recorded attempt in a single durable receipt',async()=>{
        localStorage.setItem(LEARNER,JSON.stringify({mastered:[],in_progress:['math_quadratic'],struggled_with:['math_quadratic'],quiz_history:[]}));
        const result=await recordQuizAttempt('math_quadratic',8,10);
        expect(result.mastered).toContain('math_quadratic');
        expect(stored().mastered).toEqual(['math_quadratic']);
        expect(stored().in_progress).toEqual([]);expect(stored().struggled_with).toEqual([]);
        expect(stored().quiz_history).toHaveLength(1);
        expect(stored().quiz_history[0]).toMatchObject({topicId:'math_quadratic',score:8,total:10,percentage:80});
        expect(getLearningSummary().averageScore).toBe(80);
    });
    it('does not write invalid quiz scores or an impossible denominator',async()=>{
        const before=JSON.stringify({mastered:['x'],quiz_history:[],unknown:17});
        localStorage.setItem(LEARNER,before);
        await expect(Promise.resolve().then(()=>recordQuizAttempt('x',1,0))).rejects.toThrow();
        expect(localStorage.getItem(LEARNER)).toBe(before);
    });
    it('does not claim progress was recorded if native persistence refuses',async()=>{
        const before=JSON.stringify({mastered:[],unknown:{retain:true}});
        localStorage.setItem(LEARNER,before);
        const spy=vi.spyOn(localStorage,'setItem').mockImplementation((k)=>{if(k===LEARNER)throw new DOMException('synthetic quota','QuotaExceededError');});
        try{
            const result=await trackProgressTool('math_quadratic','mastered');
            expect(result).not.toContain('[Progress Tracked]');
            expect(localStorage.getItem(LEARNER)).toBe(before);
        }finally{spy.mockRestore();}
    });
    it('does not fabricate or overwrite a malformed learner record',async()=>{
        localStorage.setItem(LEARNER,'{partial');
        const output=await trackProgressTool('JavaScript','mastered');
        expect(output).not.toContain('[Progress Tracked]');
        expect(localStorage.getItem(LEARNER)).toBe('{partial');
    });
    it('does not mutate an old learner ledger while maintenance owns browser data',async()=>{
        const before=JSON.stringify({mastered:[],unknown:7});
        localStorage.setItem(LEARNER,before);
        const outcome=await withLocalBackupOperation(()=>trackProgressTool('JavaScript','mastered'));
        expect(outcome).not.toContain('[Progress Tracked]');
        expect(localStorage.getItem(LEARNER)).toBe(before);
    });
    it('native operation cancellation while waiting never becomes a delayed successful record',async()=>{
        const controller=new AbortController();controller.abort();
        const before=JSON.stringify({mastered:[],unknown:9});localStorage.setItem(LEARNER,before);
        await expect(Promise.resolve().then(()=>markAsMastered('math_quadratic',{signal:controller.signal}))).rejects.toThrow();
        expect(localStorage.getItem(LEARNER)).toBe(before);
    });
    it('retains independent history and unknown preferences across concurrent legitimate local updates',async()=>{
        localStorage.setItem(LEARNER,JSON.stringify({mastered:['math_arithmetic'],preferences:{pace:'slow',historical:'keep'},unknown:11}));
        await Promise.all([markAsInProgress('math_linear_equation'),recordStruggle('prog_react','state'),recordQuizAttempt('math_quadratic',9,10)]);
        const value=stored();
        expect(value.mastered).toEqual(['math_arithmetic','math_quadratic']);
        expect(value.in_progress).toEqual(['math_linear_equation']);
        expect(value.struggled_with).toEqual(['prog_react']);
        expect(value.misconceptions).toEqual(['state']);
        expect(value.quiz_history).toHaveLength(1);
        expect(value.preferences).toMatchObject({pace:'slow',historical:'keep'});
        expect(value.unknown).toBe(11);
    });
    it('prerequisites are unique, with exactly the requested number of edge hops',()=>{
        expect(getPrerequisites('math_quadratic',0)).toEqual([]);
        expect(getPrerequisites('math_quadratic',1)).toEqual(['math_linear_equation','math_completing_square']);
        expect(new Set(getPrerequisites('math_quadratic',3))).toEqual(new Set(['math_linear_equation','math_completing_square','math_algebra_basics','math_arithmetic']));
        expect(getPrerequisites('math_quadratic',3)).toHaveLength(4);
        expect(checkMissingPrerequisites('math_quadratic',['math_arithmetic','math_algebra_basics'])).toEqual(['math_linear_equation','math_completing_square']);
    });
    it('resolves the exact registered ID or title and unique topic in ordinary user phrasing',()=>{
        expect(findTopicByKeyword('  math_quadratic ')?.id).toBe('math_quadratic');
        expect(findTopicByKeyword('Quiz me on JavaScript Basics')?.id).toBe('prog_javascript');
        expect(findTopicByKeyword('先修知识：二次方程')?.id).toBe('math_quadratic');
        expect(findTopicByKeyword('')?.id).toBeUndefined();
        expect(findTopicByKeyword('变量')?.id).toBeUndefined(); // shared keyword, not guessed identity
    });
    it('negated mastery intent does not record that the topic is mastered',()=>{
        expect(planExplicitTool(persona,'二次方程还没掌握').args.status).toBe('struggling');
        expect(planExplicitTool(persona,'Track progress: I have not mastered quadratic equations').args.status).toBe('struggling');
        expect(planExplicitTool(persona,'二次方程掌握了').args.status).toBe('mastered');
    });
    it('uses the same known ID for the actual quiz, progress, and prerequisite tool receipts',async()=>{
        expect(await generateQuizTool('Quiz me on JavaScript Basics')).toContain('[Quiz: JavaScript 基础]');
        expect(stored().in_progress).toContain('prog_javascript');
        expect(await trackProgressTool('JavaScript Basics','mastered')).toContain('MASTERED');
        expect(stored().mastered).toContain('prog_javascript');
        expect(stored().in_progress).not.toContain('prog_javascript');
        expect(await checkPrerequisitesTool('Prerequisite for JavaScript Basics')).toContain('编程基础');
    });
});

it('uses all reachable unique prerequisites for a mastery check, while explicit depth remains exact',()=>{
    const all=checkMissingPrerequisites('math_integrals',[]);
    expect(all).toContain('math_arithmetic');expect(all).toContain('math_algebra_basics');
    expect(new Set(all).size).toBe(all.length);
    expect(getPrerequisites('math_integrals',1)).toEqual(['math_derivatives']);
    expect(findTopicByKeyword('JavaScript and Python')).toBeUndefined();
    expect(findTopicByKeyword('Prerequisite for Japanese')).toBeUndefined();
});
it('does not imply that a quiz overwrote a previously mastered topic or that a score was recorded on quiz generation',async()=>{
    localStorage.setItem(LEARNER,JSON.stringify({mastered:['prog_javascript'],quiz_history:[],unknown:'retain'}));
    const before=localStorage.getItem(LEARNER);
    expect(await trackProgressTool('JavaScript Basics','in_progress')).toContain('already MASTERED');
    expect(await generateQuizTool('JavaScript Basics')).toContain('no score has been recorded');
    expect(localStorage.getItem(LEARNER)).toBe(before);
});
it('an older imported portable alias is readable before any write, then the actual historical key is patched without altering the fallback bytes',async()=>{
    const alias='chat-buddy:sensei-learner-profile',value={mastered:['prog_basics'],quiz_history:[],total_time_minutes:7.5,unknown:12},raw=JSON.stringify(value,null,2);
    localStorage.setItem(alias,raw);
    expect(getLearnerProfile().mastered).toEqual(['prog_basics']);expect(localStorage.getItem(LEARNER)).toBeNull();
    await markAsInProgress('prog_javascript');
    expect(stored()).toMatchObject({mastered:['prog_basics'],in_progress:['prog_javascript'],total_time_minutes:7.5,unknown:12});
    expect(localStorage.getItem(alias)).toBe(raw);
});
it('malformed real learner rows cannot fall through to a different imported profile or fabricate a prerequisite result',async()=>{
    localStorage.setItem(LEARNER,'{"mastered":null}');
    localStorage.setItem('chat-buddy:sensei-learner-profile',JSON.stringify({mastered:['prog_basics']}));
    expect(await checkPrerequisitesTool('JavaScript')).toContain('Prerequisites Not Checked');
    expect(await trackProgressTool('JavaScript','mastered')).toContain('Progress Not Saved');
    expect(localStorage.getItem(LEARNER)).toBe('{"mastered":null}');
});
it('custom local catalog text does not extend the model-facing built-in graph or enter another topic query',async()=>{
    localStorage.setItem('chat-buddy-custom-kg-nodes',JSON.stringify([{id:'custom-private',name:'Private synthetic concept',prerequisites:['math_arithmetic']}]));
    expect(findTopicByKeyword('Private synthetic concept')).toBeUndefined();
    expect(await checkPrerequisitesTool('Private synthetic concept')).toContain('not found');
});

it('explicitly reported difficulty withdraws only that active mastery claim without falsifying an unrelated prior score',async()=>{
    const quiz={topicId:'prog_javascript',score:9,total:10,percentage:90,timestamp:'2026-01-02T00:00:00Z'};
    localStorage.setItem(LEARNER,JSON.stringify({mastered:['prog_javascript','math_arithmetic'],quiz_history:[quiz],unknown:9}));
    expect(await trackProgressTool('JavaScript Basics','struggling')).toContain('Recorded difficulty');
    expect(stored().mastered).toEqual(['math_arithmetic']);
    expect(stored().struggled_with).toEqual(['prog_javascript']);
    expect(stored().quiz_history).toEqual([quiz]);
    expect(stored().unknown).toBe(9);
});

it('a question about mastery or reading progress is not an instruction to mutate the local learner ledger',()=>{
    for(const inquiry of ['学习进度：我是否掌握了二次方程？','Track progress: Have I mastered JavaScript Basics?','查看学习进度']){
        expect(planExplicitTool(persona,inquiry)).toBeNull();
        expect(buildNativeToolsForAI(persona,inquiry)).toBeNull();
    }
    expect(planExplicitTool(persona,'Can you track progress for JavaScript Basics?')?.args.status).toBe('in_progress');
});
