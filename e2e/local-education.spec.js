import {test,expect} from '@playwright/test';
import {expectLocalDataReady,MAINTENANCE_LOCK} from './helpers/local-data-readiness.js';
import {readFile} from 'node:fs/promises';
const FIXTURE='/r40-education-fixture', LEARNER='sensei_learner_profile',PORTABLE='chat-buddy:sensei-learner-profile',LEGACY='chat-buddy-sensei-progress',GRAPH='chat-buddy-custom-kg-nodes';
const learner={mastered:['math_quadratic'],in_progress:['prog_javascript'],struggled_with:['prog_react'],misconceptions:['synthetic misunderstanding'],quiz_history:[{topicId:'math_quadratic',score:8,total:10,percentage:80,timestamp:'2026-07-01T10:20:00.000Z'}],session_count:3,total_time_minutes:7,preferences:{language:'zh',historical:'retain'},unknown:19};
const legacy={topics:[{name:'Historical topic',mastery:45}],quizzes:[{topic:'Historical quiz',score:2,total:5,date:'2026-06-01'}],sessions:4,totalMessages:27,unknown:'retain'};
test.use({serviceWorkers:'block',timezoneId:'UTC'});
test.beforeEach(async({context})=>{
    await context.route('**/*',route=>/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())?route.continue():route.abort('blockedbyclient'));
    await context.route('**/r40-education-fixture',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Local education fixture</title>'}));
});
async function boot(page,values={}){
    await page.goto(FIXTURE);
    await page.evaluate(values=>{
        localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem('chat-buddy-onboarding-done','true');localStorage.setItem('unrelated-r40','retain');
        for(const [key,value] of Object.entries(values))localStorage.setItem(key,typeof value==='string'?value:JSON.stringify(value));
    },values);
}
const raw=(page,key)=>page.evaluate(k=>localStorage.getItem(k),key);
async function openPanel(page,name,{navigate=true}={}){
    if(navigate)await page.goto('/settings');
    await page.getByRole('button',{name:new RegExp('^'+name)}).click();
    const panel=page.getByRole('dialog',{name,exact:true});await expect(panel).toBeVisible();return panel;
}
async function beginConcept(panel,name,prerequisites=''){
    await panel.getByRole('button',{name:'Add Custom Concept',exact:true}).click();
    await panel.getByPlaceholder('English name',{exact:true}).fill(name);
    if(prerequisites)await panel.getByPlaceholder('Prerequisites (comma-separated IDs)',{exact:true}).fill(prerequisites);
}
const EDUCATION_LOCK='chat-buddy:local-education';
async function holdLock(page,lock){
    await page.goto(FIXTURE);
    await page.evaluate(name=>new Promise(resolve=>{void navigator.locks.request(name,()=>new Promise(release=>{window.__r40Release=release;resolve();}));}),lock);
}
async function releaseLock(page,lock){
    await page.evaluate(()=>window.__r40Release?.());
    await expect.poll(()=>page.evaluate(async name=>(await navigator.locks.query()).held.some(row=>row.name===name),lock)).toBe(false);
}
const add=panel=>panel.getByRole('button',{name:/^add$/i});
async function downloadFrom(page,button){
    const pending=page.waitForEvent('download');await button.click();const result=await pending;
    return {name:result.suggestedFilename(),content:await readFile(await result.path(),'utf8')};
}
async function importInto(page,data){
    await page.goto('/settings');await expectLocalDataReady(page);
    await page.locator('input[type=file][accept=".json"]').setInputFiles({name:'r40-education.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
    await expect(page.locator('.import-msg-success')).toBeVisible();
}

test('existing Settings graph displays the built-in bilingual concept names and real prerequisites',async({page})=>{
    await boot(page);const panel=await openPanel(page,'Knowledge Graph');
    await expect(panel.getByText('25 built-in nodes · 0 custom',{exact:true})).toBeVisible();
    await panel.getByPlaceholder('Search concepts...').fill('Quadratic Equations');
    await expect(panel.getByText('Quadratic Equations',{exact:true})).toBeVisible();
    await expect(panel.getByText('Linear Equations',{exact:true})).toBeVisible();
    await expect(panel.getByText('Completing the Square',{exact:true})).toBeVisible();
    expect(await raw(page,GRAPH)).toBeNull();
});

test('existing Learning Report reads the real learner tool ledger with stored scores, not a phantom empty report',async({page})=>{
    await boot(page,{[LEARNER]:learner});const before=await raw(page,LEARNER);
    const panel=await openPanel(page,'Learning Report');
    await expect(panel.getByText('Quadratic Equations',{exact:true}).first()).toBeVisible();
    await expect(panel.getByText('JavaScript Basics',{exact:true})).toBeVisible();
    await expect(panel.getByText('React Framework',{exact:true})).toBeVisible();
    await expect(panel.getByText('8/10',{exact:false})).toBeVisible();
    expect(await raw(page,LEARNER)).toBe(before);expect(await raw(page,LEGACY)).toBeNull();
});

test('a rejected custom graph save keeps its actual draft, not a phantom success',async({page})=>{
    await boot(page);const panel=await openPanel(page,'Knowledge Graph');
    await beginConcept(panel,'Rejected concept','math_arithmetic');
    await page.evaluate(key=>{
        const original=Storage.prototype.setItem;
        Storage.prototype.setItem=function(k,v){if(k===key){Storage.prototype.setItem=original;throw new DOMException('synthetic quota','QuotaExceededError');}return original.call(this,k,v);};
    },GRAPH);
    await add(panel).click();
    await expect(panel.getByRole('alert')).toContainText('could not');
    await expect(panel.getByPlaceholder('English name',{exact:true})).toHaveValue('Rejected concept');
    expect(await raw(page,GRAPH)).toBeNull();
    await add(panel).click();await expect(panel.getByText('Rejected concept',{exact:true})).toBeVisible();
    expect(JSON.parse(await raw(page,GRAPH))).toHaveLength(1);
});

test('browser Web archive includes the historical learner tool ledger and privacy clear owns the actual key',async({page})=>{
    await boot(page,{[LEARNER]:learner,[LEGACY]:legacy,[GRAPH]:[]});
    await page.goto('/settings');await expectLocalDataReady(page);
    const before=await raw(page,LEARNER);
    const downloaded=await downloadFrom(page,page.getByRole('button',{name:/^Export Data:/}));
    const backup=JSON.parse(downloaded.content);
    expect(backup.localStorage[PORTABLE]).toEqual(learner);
    expect(backup.localStorage[LEGACY]).toEqual(legacy);expect(backup.localStorage[GRAPH]).toEqual([]);
    expect(await raw(page,LEARNER)).toBe(before);
    expect(backup.localStorage).not.toHaveProperty('unrelated-r40');
    const dialogs=[];page.on('dialog',async d=>{dialogs.push(d.message());await d.accept();});
    const loaded=page.waitForEvent('load');
    await page.getByRole('button',{name:'Log Out',exact:true}).click();
    await loaded; // The actual successful clear explicitly reloads the whole application.
    expect(dialogs).toContain("Logged out successfully");
    expect(await raw(page,LEARNER)).toBeNull();expect(await raw(page,LEGACY)).toBeNull();expect(await raw(page,GRAPH)).toBeNull();expect(await raw(page,'unrelated-r40')).toBe('retain');
    await page.goto(FIXTURE);await page.evaluate(()=>{localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem('chat-buddy-onboarding-done','true');});
    await importInto(page,backup);const panel=await openPanel(page,'Learning Report');
    await expect(panel.getByText('Quadratic Equations',{exact:true}).first()).toBeVisible();
    await expect(panel.getByText('Historical topic',{exact:true})).toBeVisible();
    expect(await raw(page,'unrelated-r40')).toBe('retain');
});


test('actual custom concept catalog retains malformed and ambiguous legacy rows and resolves visible prerequisite names',async({page})=>{
    const good={id:'custom-good',name:'My local concept',name_zh:'本地概念',category:'custom',prerequisites:['math_arithmetic','old-missing'],difficulty:2,unknown:13};
    const damaged=[{id:'math_arithmetic',name:'Shadow built-in'},{id:'custom-dup',name:'Ambiguous left'},{id:'custom-dup',name:'Ambiguous right'},{id:'broken',name:17},null];
    const record=[good,...damaged];await boot(page,{[GRAPH]:record});const original=await raw(page,GRAPH);
    const panel=await openPanel(page,'Knowledge Graph');
    await panel.getByRole('button',{name:'Custom',exact:true}).click();
    await expect(panel.getByText('My local concept',{exact:true})).toBeVisible();
    await expect(panel.getByText('Arithmetic Basics',{exact:true})).toBeVisible();
    await expect(panel.getByText('old-missing (unresolved)',{exact:true})).toBeVisible();
    await expect(panel.getByText('Shadow built-in',{exact:true})).toHaveCount(0);
    await expect(panel.getByText('Ambiguous left',{exact:true})).toHaveCount(0);
    await expect(panel.getByRole('status')).toContainText('original data was retained');
    expect(await raw(page,GRAPH)).toBe(original);
    await beginConcept(panel,'Added genuine concept','math_arithmetic, math_arithmetic');
    await add(panel).click();await expect(panel.getByText('Added genuine concept',{exact:true})).toBeVisible();
    const added=JSON.parse(await raw(page,GRAPH));
    expect(added[0]).toMatchObject({name:'Added genuine concept',prerequisites:['math_arithmetic']});
    expect(added.slice(1)).toEqual(record);
    await panel.getByRole('button',{name:'Delete: My local concept',exact:true}).click();
    await expect(panel.getByText('My local concept',{exact:true})).toHaveCount(0);
    expect(JSON.parse(await raw(page,GRAPH))).toEqual([added[0],...damaged]);
});

test('two real tabs cannot silently overwrite a restored custom graph; the retained add draft requires an explicit retry',async({page,context})=>{
    await boot(page,{[GRAPH]:[{id:'custom-old',name:'Old concept',prerequisites:[]}]});
    const panel=await openPanel(page,'Knowledge Graph');await panel.getByRole('button',{name:'Custom',exact:true}).click();
    await beginConcept(panel,'Independent draft','math_arithmetic');
    const other=await context.newPage();
    try{
        const replacement=[{id:'custom-old',name:'Restored same-id concept',prerequisites:['math_arithmetic'],unknown:'preserve'}];
        await importInto(other,{_meta:{app:'Chat Buddy',version:2},localStorage:{[GRAPH]:replacement}});
        await expect(panel.getByText('Restored same-id concept',{exact:true})).toBeVisible();
        await add(panel).click();await expect(panel.getByRole('alert')).toContainText('changed elsewhere');
        await expect(panel.getByPlaceholder('English name',{exact:true})).toHaveValue('Independent draft');
        expect(JSON.parse(await raw(page,GRAPH))).toEqual(replacement);
        await add(panel).click();await expect(panel.getByText('Independent draft',{exact:true})).toBeVisible();
        const rows=JSON.parse(await raw(page,GRAPH));expect(rows).toHaveLength(2);expect(rows[1]).toEqual(replacement[0]);
        expect(rows[0].id).not.toBe(rows[1].id);
    }finally{await other.close();}
});

test('real maintenance refusal does not auto replay a custom graph draft and an explicit retry adds one row',async({page,context})=>{
    await boot(page);const panel=await openPanel(page,'Knowledge Graph');
    await beginConcept(panel,'Maintenance-blocked concept');
    const holder=await context.newPage();
    try{
        await holdLock(holder,MAINTENANCE_LOCK);
        await add(panel).click();await expect(panel.getByRole('alert')).toHaveText('Another local data operation is in progress. Wait for it to finish.');
        expect(await raw(page,GRAPH)).toBeNull();
        await releaseLock(holder,MAINTENANCE_LOCK);
        expect(await raw(page,GRAPH)).toBeNull();
        await add(panel).click();await expect(panel.getByText('Maintenance-blocked concept',{exact:true})).toBeVisible();
        expect(JSON.parse(await raw(page,GRAPH))).toHaveLength(1);
    }finally{await holder.evaluate(()=>window.__r40Release?.());await holder.close();}
});

test('closing an actual graph editor cancels its pending native lock command',async({page,context})=>{
    await boot(page);const panel=await openPanel(page,'Knowledge Graph');await beginConcept(panel,'Cancelled concept');
    const holder=await context.newPage();
    try{
        await holdLock(holder,EDUCATION_LOCK);await add(panel).click();
        await expect.poll(()=>page.evaluate(async name=>(await navigator.locks.query()).pending.some(row=>row.name===name),EDUCATION_LOCK)).toBe(true);
        await panel.getByRole('button',{name:'Close',exact:true}).click();await expect(panel).toHaveCount(0);
        await releaseLock(holder,EDUCATION_LOCK);
        await expect.poll(()=>page.evaluate(async name=>(await navigator.locks.query()).pending.some(row=>row.name===name),EDUCATION_LOCK)).toBe(false);
        expect(await raw(page,GRAPH)).toBeNull();
        const reopened=await openPanel(page,'Knowledge Graph',{navigate:false});await beginConcept(reopened,'Current concept');
        await add(reopened).click();await expect(reopened.getByText('Current concept',{exact:true})).toBeVisible();
        expect(JSON.parse(await raw(page,GRAPH))).toEqual([expect.objectContaining({name:'Current concept'})]);
    }finally{await holder.evaluate(()=>window.__r40Release?.());await holder.close();}
});

test('real report updates from a separate tab and downloads independent current and historical ledgers without manufacturing totals',async({page,context})=>{
    const historical={...legacy,topics:[...legacy.topics,{name:'Unknown older mastery',mastery:150}],quizzes:[...legacy.quizzes,{topic:'Invalid old quiz',score:1,total:0}]};
    await boot(page,{[LEARNER]:learner,[LEGACY]:historical});
    const original=await raw(page,LEGACY),panel=await openPanel(page,'Learning Report');
    const current=panel.getByRole('region',{name:'Tool-recorded progress'}),past=panel.getByRole('region',{name:'Historical report'});
    await expect(current.getByText('80%',{exact:true}).first()).toBeVisible();
    await expect(past.getByText('40%',{exact:true}).first()).toBeVisible();
    await expect(past.getByText('Unknown older mastery',{exact:true})).toBeVisible();
    await expect(past.getByText('Invalid old quiz',{exact:true})).toHaveCount(0);
    await expect(panel.getByRole('status')).toContainText('Original data was retained');
    const other=await context.newPage();
    try{
        await other.goto(FIXTURE);
        const replacement={...learner,mastered:['prog_basics'],in_progress:[],struggled_with:[],quiz_history:[]};
        await other.evaluate(({key,value})=>localStorage.setItem(key,JSON.stringify(value)),{key:LEARNER,value:replacement});
        await expect(current.getByText('Programming Basics',{exact:true})).toBeVisible();
        await expect(current.getByText('Quadratic Equations',{exact:true})).toHaveCount(0);
        const downloaded=await downloadFrom(page,panel.getByRole('button',{name:'Export',exact:true}));
        expect(downloaded.name).toMatch(/^sensei-report-.*\.txt$/);
        expect(downloaded.content).toContain('Tool-recorded progress');expect(downloaded.content).toContain('Historical report');
        expect(downloaded.content).toContain('Programming Basics (Mastered)');expect(downloaded.content).toContain('Historical quiz: 2/5');
        expect(downloaded.content).not.toContain('Invalid old quiz');expect(downloaded.content).not.toContain('Quadratic Equations');
        expect(await raw(page,LEGACY)).toBe(original);
        expect(JSON.parse(await raw(page,LEARNER))).toEqual(replacement);
    }finally{await other.close();}
});

test('an actual Sensei chat uses its existing local progress tool and reports a refused save without a model request or fictitious score',async({page,context})=>{
    await boot(page);
    await page.evaluate(()=>{
        localStorage.setItem('chat-buddy:api-config',JSON.stringify({baseUrl:location.origin+'/r40-no-provider/v1',model:'synthetic-r40',maxRetries:0}));
        sessionStorage.setItem('chat-buddy:session-api-key','synthetic-r40-loopback-only');
    });
    let providerRequests=0;
    await context.route('**/r40-no-provider/**',route=>{providerRequests++;return route.abort('blockedbyclient');});
    await page.goto('/agents/agent-sensei');await expect(page.getByRole('heading',{name:'Sensei',exact:true})).toBeVisible();
    await page.getByRole('button',{name:'New Topic',exact:true}).click();
    const composer=page.getByRole('textbox',{name:'Type a message...'});
    await composer.fill('Track progress: I have not mastered JavaScript Basics');await composer.press('Enter');
    await expect(page.getByRole('status',{name:/Progress: Completed/})).toBeVisible();
    await expect(page.getByText(/Recorded difficulty with/).last()).toBeVisible();
    const first=JSON.parse(await raw(page,LEARNER));
    expect(first.struggled_with).toEqual(['prog_javascript']);expect(first.mastered).toEqual([]);
    await composer.fill('Quiz me on JavaScript Basics');await composer.press('Enter');
    await expect(page.getByRole('status',{name:/Quiz: Completed/})).toBeVisible();
    await expect(page.getByText(/no score has been recorded/).last()).toBeVisible();
    const afterQuiz=JSON.parse(await raw(page,LEARNER));expect(afterQuiz.in_progress).toEqual(['prog_javascript']);
    expect(afterQuiz.quiz_history).toEqual([]);expect(afterQuiz.session_count).toBe(0);
    await page.evaluate(key=>{
        const original=Storage.prototype.setItem;
        Storage.prototype.setItem=function(k,v){if(k===key){Storage.prototype.setItem=original;throw new DOMException('synthetic quota','QuotaExceededError');}return original.call(this,k,v);};
    },LEARNER);
    await composer.fill('Track progress: I mastered Quadratic Equations');await composer.press('Enter');
    await expect(page.getByRole('alert',{name:/Progress: Failed/})).toBeVisible();
    await expect(page.getByText(/Local learning progress could not be saved/).last()).toBeVisible();
    expect(JSON.parse(await raw(page,LEARNER))).toEqual(afterQuiz);expect(providerRequests).toBe(0);
    const report=await openPanel(page,'Learning Report');
    await expect(report.getByText('JavaScript Basics',{exact:true})).toBeVisible();
    await expect(report.getByText('In progress · Difficulty recorded',{exact:true})).toBeVisible();
    await expect(report.getByText('Quadratic Equations',{exact:true})).toHaveCount(0);
});
