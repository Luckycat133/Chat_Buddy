import {test,expect} from '@playwright/test';
import {expectLocalDataReady,MAINTENANCE_LOCK} from './helpers/local-data-readiness.js';
const FIXTURE='/r38-group-fixture',KEY='chat-buddy-chats',date='2026-07-01T12:00:00.000Z';
const message=(id,content,over={})=>({id,senderId:'user-me',content,timestamp:date,status:'sent',readBy:[],...over});
const group=(id='r38-a',name='Alpha group',over={})=>({id,name,participants:['user-me','ai-1','ai-2'],admins:['user-me'],messages:[],polls:[],
    permissions:{allowReactions:true,allowImages:false,retained:{keep:7}},createdAt:date,updatedAt:date,...over});
const groups=()=>[group(),group('r38-b','Beta group',{permissions:{allowReactions:false,allowImages:true,retained:{other:9}}}),
    group('r38-direct','Direct',{participants:['user-me','ai-1'],messages:[message('old-direct','Retained direct message',{senderId:'ai-1'})]})];
const poll=(id='r38-poll',over={})=>({id,chatId:'r38-a',question:'A retained question',options:[{id:'a',text:'Alpha vote',votes:[]},{id:'b',text:'Beta vote',votes:[]}],
    isMultiChoice:false,isAnonymous:false,expiresAt:null,createdAt:date,...over});
test.use({serviceWorkers:'block',timezoneId:'UTC'});
test.beforeEach(async({context})=>{
    await context.route('**/*',route=>/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())?route.continue():route.abort('blockedbyclient'));
    await context.route('**/r38-group-fixture',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Group fixture</title>'}));
});
async function boot(page,rows=groups()){
    await page.goto(FIXTURE);
    await page.evaluate(({rows,key})=>{
        localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem('chat-buddy-onboarding-done','true');
        const now=new Date().toISOString();const seeded=rows.map(chat=>chat.id==='r38-direct'?{...chat,updatedAt:now,messages:chat.messages.map(m=>({...m,timestamp:now}))}:chat);
        localStorage.setItem(key,JSON.stringify(seeded));localStorage.setItem('unrelated-group-fixture','keep');
    },{rows,key:KEY});
}
async function ready(page){
    await expect.poll(async()=>page.evaluate(async name=>{
        const count=async()=>{const s=await navigator.locks.query();return s.held.concat(s.pending).filter(l=>l.name===name).length;};
        const first=await count();if(first)return first;await new Promise(resolve=>setTimeout(resolve,0));return count();
    },MAINTENANCE_LOCK)).toBe(0);
}
const saved=page=>page.evaluate(async key=>{
    const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('chat-buddy-main',1);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
    try{return await new Promise((resolve,reject)=>{const tx=db.transaction('kv','readonly'),r=tx.objectStore('kv').get(key);r.onsuccess=()=>resolve(r.result?.value??[]);r.onerror=()=>reject(r.error);});}finally{db.close();}
},KEY);
const read=async(page,id='r38-a')=>(await saved(page)).find(c=>c.id===id);
const nameInput=page=>page.getByRole('textbox',{name:'Group Name',exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const localPoll=page=>dialog(page,'Create Poll');
async function details(page,id='r38-a',name='Alpha group'){await page.goto('/chat/'+id+'/details');await expect(nameInput(page)).toHaveValue(name);await ready(page);}
async function openPoll(page){await page.getByRole('button',{name:'Group Poll',exact:true}).click();await expect(localPoll(page)).toBeVisible();}
async function fillPoll(page,question='New native ballot',a='First choice',b='Second choice'){
    const panel=localPoll(page);await panel.getByPlaceholder('Enter your question...').fill(question);await panel.getByPlaceholder('Option 1',{exact:true}).fill(a);await panel.getByPlaceholder('Option 2',{exact:true}).fill(b);
}
const create=page=>localPoll(page).getByRole('button',{name:'Create',exact:true});
async function spa(page,path){await page.evaluate(path=>{window.history.pushState({},'',path);window.dispatchEvent(new PopStateEvent('popstate',{state:window.history.state}));},path);}
async function hold(page){
    await page.goto(FIXTURE);await page.evaluate(name=>new Promise(resolve=>{void navigator.locks.request(name,()=>new Promise(release=>{window.__releaseGroup=release;resolve();}));}),MAINTENANCE_LOCK);
}
const release=page=>page.evaluate(()=>window.__releaseGroup?.());

test('actual hydration and reused group route preserve each name and independent legacy preference field',async({page})=>{
    await boot(page);await details(page);await expect(page.getByRole('switch',{name:'Allow AI Reactions'})).toHaveAttribute('aria-checked','true');
    await spa(page,'/chat/r38-b/details');await expect(nameInput(page)).toHaveValue('Beta group');await expect(page.getByRole('switch',{name:'Allow AI Reactions'})).toHaveAttribute('aria-checked','false');
    await nameInput(page).fill('Beta renamed');await nameInput(page).blur();await expect.poll(async()=>((await read(page,'r38-b')).name)).toBe('Beta renamed');
    const images=page.getByRole('switch',{name:'Allow AI to Send Images'});await images.click();await expect(images).toHaveAttribute('aria-checked','false');
    const reactions=page.getByRole('switch',{name:'Allow AI Reactions'});await reactions.click();await expect(reactions).toHaveAttribute('aria-checked','true');
    await expect.poll(async()=>((await read(page,'r38-b')).permissions)).toEqual({allowReactions:true,allowImages:false,retained:{other:9}});
    expect((await read(page)).name).toBe('Alpha group');expect((await read(page)).permissions).toEqual(groups()[0].permissions);
    await page.reload();await expect(nameInput(page)).toHaveValue('Beta renamed');
});

test('real group poll maintenance refusal leaves no metadata or marker; one deliberate retry commits the pair',async({page,context})=>{
    await boot(page);await details(page);await openPoll(page);await fillPoll(page,'Native atomic ballot','Same',' Same ');
    await expect(create(page)).toBeDisabled();await localPoll(page).getByPlaceholder('Option 2',{exact:true}).fill('Other');
    const holder=await context.newPage();
    try{
        await hold(holder);const before=await read(page);
        await create(page).click();await expect(localPoll(page).getByRole('alert')).toContainText('Another local data operation');
        await expect(localPoll(page).getByPlaceholder('Enter your question...')).toHaveValue('Native atomic ballot');expect(await read(page)).toEqual(before);
        await release(holder);await ready(page);await create(page).click();await expect(localPoll(page)).toHaveCount(0);
        await expect.poll(async()=>((await read(page)).polls.length)).toBe(1);
        const row=await read(page),p=row.polls[0];expect(p).toMatchObject({chatId:'r38-a',question:'Native atomic ballot',options:[{text:'Same',votes:[]},{text:'Other',votes:[]}]});
        expect(row.messages.filter(m=>m.content===`[POLL:${p.id}]`&&m.senderId==='user-me')).toHaveLength(1);
        await page.reload();await expect(nameInput(page)).toHaveValue('Alpha group');expect((await read(page)).polls).toHaveLength(1);
    }finally{await release(holder);await holder.close();}
});

test('actual direct composer poll uses the same pair and single-choice card switches directly',async({page})=>{
    await boot(page);await page.goto('/chat/r38-direct');
    const composer=page.locator('form').filter({has:page.getByRole('textbox',{name:'Type a message...'})});await expect(composer).toBeVisible();await ready(page);
    const more=composer.getByRole('button',{name:'more',exact:true});
    async function openComposerPoll(){
        await more.click();await page.getByRole('button',{name:'Poll',exact:true}).click();await expect(localPoll(page)).toBeVisible();
        await expect(page.locator('.plus-menu')).toHaveCount(0);
    }
    // The editor must retire the floating composer menu so it cannot cover
    // the resulting ballot. Cancelling restores the still-mounted opener.
    await openComposerPoll();await page.keyboard.press('Escape');await expect(localPoll(page)).toHaveCount(0);await expect(more).toBeFocused();
    await openComposerPoll();
    await fillPoll(page,'Direct native ballot','Direct A','Direct B');await create(page).click();await expect(localPoll(page)).toHaveCount(0);
    await expect.poll(async()=>((await read(page,'r38-direct')).polls.length)).toBe(1);
    const row=await read(page,'r38-direct'),p=row.polls[0];expect(p.chatId).toBe('r38-direct');expect(row.messages.filter(m=>m.content===`[POLL:${p.id}]`)).toHaveLength(1);
    const a=page.getByRole('button',{name:/Direct A/}),b=page.getByRole('button',{name:/Direct B/});await expect(a).toBeVisible();
    await a.click();await expect(a).toHaveAttribute('aria-pressed','true');await expect(b).toBeEnabled();await b.click();
    await expect(b).toHaveAttribute('aria-pressed','true');await expect(a).toHaveAttribute('aria-pressed','false');
    await expect.poll(async()=>((await read(page,'r38-direct')).polls[0].options.map(o=>o.votes))).toEqual([[],['user-me']]);
});

test('actual announcement and new member each append one marker with the same current group snapshot',async({page})=>{
    await boot(page);await details(page);
    await page.getByRole('button',{name:'Group Announcement',exact:true}).click();const announcement=dialog(page,'Group Announcement');
    await announcement.getByPlaceholder('Enter announcement...').fill('Confirmed announcement');await announcement.getByRole('button',{name:'Publish',exact:true}).click();
    await expect(announcement.getByText('Confirmed announcement',{exact:true})).toBeVisible();
    await expect.poll(async()=>((await read(page)).announcement?.content)).toBe('Confirmed announcement');
    expect((await read(page)).messages.filter(m=>m.senderId==='user-me'&&m.content.includes('Confirmed announcement'))).toHaveLength(1);
    await announcement.getByRole('button',{name:'Close',exact:true}).click();
    await page.getByRole('button',{name:'Add Members',exact:true}).click();const members=dialog(page,'Add Members');
    const bella=members.getByRole('button',{name:/Bella/});await expect(bella).toBeVisible();await bella.focus();await page.keyboard.press('Space');await expect(bella).toHaveAttribute('aria-pressed','true');
    await members.getByRole('button',{name:'Add (1)',exact:true}).click();await expect(members).toHaveCount(0);
    await expect.poll(async()=>((await read(page)).participants)).toEqual(['user-me','ai-1','ai-2','ai-3']);
    expect((await read(page)).messages.filter(m=>m.senderId==='user-me'&&m.content==='[System] Bella joined the group')).toHaveLength(1);
    await page.getByRole('button',{name:'Add Members',exact:true}).click();await expect(members.getByRole('button',{name:/Bella/})).toHaveCount(0);
});

test('real ballot expiration withdraws controls at its exact deadline and multi-choice retains independent selections',async({page})=>{
    const clock=new Date('2026-07-01T12:00:00Z'),deadline=clock.getTime()+120000;
    await page.clock.install({time:clock});
    const p=poll('r38-multi',{isMultiChoice:true,expiresAt:new Date(deadline).toISOString()});
    await boot(page,[group('r38-a','Alpha group',{polls:[p],messages:[message('poll-msg','[POLL:r38-multi]')]})]);
    await page.goto('/chat/r38-a');const a=page.getByRole('button',{name:/Alpha vote/}),b=page.getByRole('button',{name:/Beta vote/});await expect(a).toBeVisible();await ready(page);
    await a.click();await expect(a).toHaveAttribute('aria-pressed','true');await b.click();await expect(b).toHaveAttribute('aria-pressed','true');
    await expect.poll(async()=>((await read(page)).polls[0].options.map(o=>o.votes))).toEqual([['user-me'],['user-me']]);
    await a.click();await expect(a).toHaveAttribute('aria-pressed','false');
    await expect.poll(async()=>((await read(page)).polls[0].options.map(o=>o.votes))).toEqual([[],['user-me']]);
    await page.clock.fastForward(Math.max(1,deadline-await page.evaluate(()=>Date.now())));await expect(a).toBeDisabled();await expect(b).toBeDisabled();await expect(page.getByText('Ended',{exact:true})).toBeVisible();
    expect((await read(page)).polls[0].options.map(o=>o.votes)).toEqual([[],['user-me']]);
});

test('ambiguous or malformed retained poll rows are read-only and preserve exact stored history',async({page})=>{
    const duplicate=poll('r38-duplicate'),bad=poll('r38-malformed',{expiresAt:'invalid',question:'Invalid retained ballot'});
    const rows=[duplicate,{...duplicate,question:'Replacement'},bad];
    await boot(page,[group('r38-a','Alpha group',{polls:rows,messages:[message('d','[POLL:r38-duplicate]'),message('m','[POLL:r38-malformed]')]})]);
    await page.goto('/chat/r38-a');await expect(page.getByText('[Poll not found]',{exact:true})).toHaveCount(2);
    await expect(page.getByRole('button',{name:/Alpha vote|Beta vote/})).toHaveCount(0);expect((await read(page)).polls).toEqual(rows);
});

test('observed version-two archive replacement fences an open local announcement without rewriting restored chat bytes',async({page,context})=>{
    const initial=groups();initial[0].announcement={content:'Original note',updatedBy:'user-me',updatedAt:date};
    await boot(page,initial);await details(page);const other=await context.newPage();
    try{
        await other.goto('/settings');await expectLocalDataReady(other);await page.reload();await expect(nameInput(page)).toHaveValue('Alpha group');await ready(page);
        await page.getByRole('button',{name:/Group Announcement/}).click();const sheet=dialog(page,'Group Announcement');
        await sheet.getByRole('button',{name:'Edit',exact:true}).click();await sheet.getByPlaceholder('Enter announcement...').fill('Old unsaved editor');
        const replacement=[group('r38-a','Restored group',{announcement:{content:'Restored authoritative note',updatedBy:'user-me',updatedAt:date},permissions:{allowImages:true,retained:{keep:88}}})];
        const backup={_meta:{app:'Chat Buddy',version:2},localStorage:{[KEY]:replacement},indexedDB:{'chat-buddy-main':{kv:[{key:KEY,value:replacement,updatedAt:Date.now()}]}}};
        await other.locator('input[type=file][accept=".json"]').setInputFiles({name:'r38-chat-restore.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(backup))});
        await expect(other.locator('.import-msg-success')).toBeVisible();
        // The modal owns accessibility focus; the background banner may be inert
        // until the editor is closed. Its text must already reflect invalidation.
        await expect(page.getByText('Reload this page',{exact:true})).toBeVisible();
        await sheet.getByRole('button',{name:'Publish',exact:true}).click();await expect(sheet.getByRole('alert')).toContainText('conversation changed');
        await expect(sheet.getByPlaceholder('Enter announcement...')).toHaveValue('Old unsaved editor');
        expect(await saved(page)).toEqual(replacement);
        expect(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),KEY)).toEqual(replacement);
        await sheet.getByRole('button',{name:'Close',exact:true}).click();await page.getByRole('button',{name:'Reload this page',exact:true}).click();
        await expect(nameInput(page)).toHaveValue('Restored group');
    }finally{await other.close();}
});
