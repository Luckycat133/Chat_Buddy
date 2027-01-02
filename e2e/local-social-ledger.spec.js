import { test,expect } from '@playwright/test';
import { expectLocalDataReady,MAINTENANCE_LOCK } from './helpers/local-data-readiness.js';
const key='chat-buddy-social';const socialLock='chat-buddy:local-social';
const today=new Date().toISOString().slice(0,10);const previous=new Date(Date.parse(today+'T00:00:00Z')-86400000).toISOString().slice(0,10);
const seed=(extra={})=>({points:80,streakDays:6,lastCheckIn:previous,checkIns:[{date:previous,points:22}],achievements:[],gifts:[],intimacy:{'ai-1':17},dailyTasks:{date:today,completed:[],progress:{task_messages:3}},forwardCompatible:{retain:['原样',42]},...extra});
const checkin=page=>page.getByRole('dialog',{name:'Daily Check-in',exact:true});
const card=page=>page.locator('button').filter({has:page.getByRole('heading',{name:'Daily Check-in',exact:true})});
const current=page=>page.evaluate(k=>JSON.parse(localStorage.getItem(k)),key);
const raw=page=>page.evaluate(k=>localStorage.getItem(k),key);
const fixture='/r36-ledger-fixture';
test.use({serviceWorkers:'block',timezoneId:'Asia/Shanghai'});
test.beforeEach(async({context})=>{
    await context.route('**/*',route=>/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())?route.continue():route.abort('blockedbyclient'));
    await context.route('**/r36-ledger-fixture',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Local ledger fixture</title>'}));
});
async function boot(page,row=seed()){
    await page.goto(fixture);
    await page.evaluate(({row,key})=>{
        localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem('chat-buddy-onboarding-done','true');
        localStorage.setItem('chat-buddy-dashboard-widgets',JSON.stringify(['checkin','stats','achievements']));
        if(row===null)localStorage.removeItem(key);else localStorage.setItem(key,typeof row==='string'?row:JSON.stringify(row));
        const timestamp=new Date().toISOString();localStorage.setItem('chat-buddy-chats',JSON.stringify([{id:'r36-ledger-chat',name:'Synthetic ledger conversation',participants:['user-me','ai-1'],messages:[],createdAt:timestamp,updatedAt:timestamp}]));
        localStorage.setItem('unrelated-ledger-fixture','retained');
    },{row,key});
}
async function ready(page){
    await expect.poll(()=>page.evaluate(async name=>{
        const count=async()=>{const state=await navigator.locks.query();return [...state.held,...state.pending].filter(lock=>lock.name===name).length;};
        const first=await count();if(first)return first;await new Promise(resolve=>setTimeout(resolve,0));return count();
    },MAINTENANCE_LOCK)).toBe(0);
}
async function openCheck(page){await page.goto('/dashboard');await expect(card(page)).toBeVisible();await ready(page);await card(page).click();await expect(checkin(page)).toBeVisible();}
async function hold(page,name){
    await page.goto(fixture);
    await page.evaluate(name=>{window.__ledgerHeld=false;const gate=new Promise(resolve=>window.__releaseLedger=resolve);void navigator.locks.request(name,()=>{window.__ledgerHeld=true;return gate;});},name);
    await expect.poll(()=>page.evaluate(()=>window.__ledgerHeld)).toBe(true);
}
const release=page=>page.evaluate(()=>window.__releaseLedger?.());
const pending=(page,name)=>page.evaluate(async name=>(await navigator.locks.query()).pending.filter(lock=>lock.name===name).length,name);

test('two real tabs queue same-day check-in under the native social lock and credit one original receipt',async({page,context})=>{
    await boot(page);const other=await context.newPage(),holder=await context.newPage();
    try{
        await openCheck(page);await openCheck(other);await hold(holder,socialLock);const old=await raw(page);
        await Promise.all([checkin(page).getByRole('button',{name:'Check in now',exact:true}).click(),checkin(other).getByRole('button',{name:'Check in now',exact:true}).click()]);
        await expect.poll(()=>pending(holder,socialLock)).toBe(2);expect(await raw(page)).toBe(old);
        await release(holder);
        for(const tab of [page,other]){await expect(checkin(tab).getByRole('button',{name:'Already checked in',exact:true})).toBeDisabled();await expect(checkin(tab).getByText('204',{exact:true})).toBeVisible();}
        const saved=await current(page);expect(saved.points).toBe(204);expect(saved.streakDays).toBe(7);expect(saved.lastCheckIn).toBe(today);
        expect(saved.checkIns.filter(row=>row.date===today)).toEqual([{date:today,points:24}]);expect(saved.achievements.map(row=>row.id)).toEqual(['streak_7']);
        expect(saved.dailyTasks).toEqual({date:today,completed:['task_checkin'],progress:{task_messages:3,task_checkin:1}});expect(saved.forwardCompatible).toEqual(seed().forwardCompatible);
        expect(await current(other)).toEqual(saved);
    }finally{await release(holder);await holder.close();await other.close();}
});

test('a real maintenance lease refuses a check-in without a queued write; one deliberate retry succeeds',async({page,context})=>{
    await boot(page);await openCheck(page);const holder=await context.newPage();
    try{
        await hold(holder,MAINTENANCE_LOCK);const before=await raw(page);await checkin(page).getByRole('button',{name:'Check in now',exact:true}).click();
        await expect(checkin(page).getByRole('alert')).toContainText('Local data maintenance is in progress');expect(await raw(page)).toBe(before);expect(await pending(holder,socialLock)).toBe(0);
        await release(holder);await expect.poll(()=>holder.evaluate(async name=>(await navigator.locks.query()).held.filter(lock=>lock.name===name).length,MAINTENANCE_LOCK)).toBe(0);
        await checkin(page).getByRole('button',{name:'Check in now',exact:true}).click();await expect(checkin(page).getByRole('button',{name:'Already checked in',exact:true})).toBeDisabled();expect((await current(page)).points).toBe(204);
    }finally{await release(holder);await holder.close();}
});

test('actual Web v1 restore and privacy clear refresh an already-mounted cross-tab social ledger without recreating deleted bytes',async({page,context})=>{
    await boot(page);await openCheck(page);const other=await context.newPage();
    try{
        await other.goto('/settings');await expectLocalDataReady(other);
        const replacement=seed({points:333,streakDays:2,lastCheckIn:today,checkIns:[{date:previous,points:12},{date:today,points:14}],dailyTasks:{date:today,completed:['task_checkin'],progress:{task_checkin:1}},archiveHint:{keep:7}});
        await other.locator('input[type=file][accept=".json"]').setInputFiles({name:'r36-social-v1.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({_meta:{app:'Chat Buddy',version:1},[key]:replacement}))});
        await expect(other.locator('.import-msg-success')).toBeVisible();await expect(checkin(page).getByText('333',{exact:true})).toBeVisible();await expect(checkin(page).getByRole('button',{name:'Already checked in',exact:true})).toBeDisabled();expect(await current(page)).toEqual(replacement);
        await expectLocalDataReady(other);const dialogs=[];other.on('dialog',async dialog=>{dialogs.push(dialog.message());await dialog.accept();});const loaded=other.waitForEvent('load');
        await other.getByRole('button',{name:'Log Out',exact:true}).click();await expect.poll(()=>dialogs).toContain('Logged out successfully');await loaded;
        await expect(checkin(page).getByRole('button',{name:'Check in now',exact:true})).toBeEnabled();await expect(checkin(page).getByText('0',{exact:true}).first()).toBeVisible();expect(await raw(page)).toBeNull();expect(await page.evaluate(()=>localStorage.getItem('unrelated-ledger-fixture'))).toBe('retained');
    }finally{await other.close();}
});

test('incomplete legacy social data is not rewritten or treated as an available reward ledger',async({page})=>{
    const old='{"points":31,"retained":{"unknown":"keep"}}';await boot(page,old);await page.goto('/dashboard');await expect(card(page)).toBeDisabled();await expect(card(page)).toContainText('Check-in unavailable');
    await page.goto('/settings');await page.getByRole('button',{name:/^Daily Tasks/}).click();const panel=page.getByRole('dialog',{name:'Daily Tasks',exact:true});await expect(panel.getByRole('alert')).toContainText('Local social data is unavailable');await expect(panel).toBeVisible();await page.keyboard.press('Escape');expect(await raw(page)).toBe(old);
});

test('real browser UTC rollover retains confirmed calendar days even when local UTC+8 date is already tomorrow',async({page})=>{
    const oldDay='2026-12-20',nextDay='2026-12-21';await page.clock.install({time:new Date('2026-12-20T23:55:00Z')});
    await boot(page,seed({points:80,streakDays:1,lastCheckIn:oldDay,checkIns:[{date:oldDay,points:12}],dailyTasks:{date:oldDay,completed:['task_checkin'],progress:{task_checkin:1}}}));
    await page.goto('/dashboard');await expect(card(page)).toBeVisible();await card(page).click();const panel=checkin(page);await expect(panel.getByRole('button',{name:'Already checked in',exact:true})).toBeDisabled();
    await expect(panel.locator(`[data-checkin-day="${oldDay}"]`)).toContainText('✓');await expect(panel.locator(`[data-checkin-day="${nextDay}"]`)).not.toContainText('✓');await expect(panel).toContainText('UTC');
    await page.clock.fastForward(6*60*1000);await expect(panel.getByRole('button',{name:'Check in now',exact:true})).toBeEnabled();await panel.getByRole('button',{name:'Check in now',exact:true}).click();await expect(panel.getByRole('button',{name:'Already checked in',exact:true})).toBeDisabled();
    const saved=await current(page);expect(saved.lastCheckIn).toBe(nextDay);expect(saved.points).toBe(94);expect(saved.streakDays).toBe(2);expect(saved.checkIns).toEqual([{date:oldDay,points:12},{date:nextDay,points:14}]);await expect(panel.locator(`[data-checkin-day="${nextDay}"]`)).toContainText('✓');
});

test('two native gift confirmations cannot spend the same remaining points',async({page,context})=>{
    await boot(page,seed({points:10,dailyTasks:{date:today,completed:['task_gift'],progress:{task_gift:1}}}));const other=await context.newPage(),holder=await context.newPage();
    const openGift=async tab=>{await tab.goto('/chat/r36-ledger-chat');const composer=tab.locator('form').filter({has:tab.getByRole('textbox',{name:'Type a message...'})});await composer.getByRole('button',{name:'more',exact:true}).click();await tab.getByRole('button',{name:'Gift',exact:true}).click();const panel=tab.getByRole('dialog');await expect(panel).toBeVisible();await panel.getByRole('button',{name:/Flower/}).click();return panel.getByRole('button',{name:'Send 🌹 (10 pts)',exact:true});};
    try{
        const one=await openGift(page),two=await openGift(other);await hold(holder,socialLock);const before=await raw(page);await Promise.all([one.click(),two.click()]);await expect.poll(()=>pending(holder,socialLock)).toBe(2);expect(await raw(page)).toBe(before);
        await release(holder);await expect.poll(async()=>((await current(page)).gifts.length)).toBe(1);await expect.poll(async()=>await page.getByText(/Not enough points|Insufficient points/i).count()+await other.getByText(/Not enough points|Insufficient points/i).count()).toBe(1);
        const saved=await current(page);expect(saved.points).toBe(0);expect(saved.gifts).toHaveLength(1);expect(saved.gifts[0]).toMatchObject({id:'flower',recipientId:'ai-1'});expect(saved.dailyTasks.completed).toContain('task_gift');
    }finally{await release(holder);await holder.close();await other.close();}
});


test('native Storage quota refusal leaves exact check-in bytes and awards only one explicit retry',async({page})=>{
    await boot(page);await openCheck(page);const old=await raw(page);
    await page.evaluate(key=>{const method=Storage.prototype.setItem;window.__restoreSocialSet=()=>{Storage.prototype.setItem=method;};Storage.prototype.setItem=function(name,value){if(name===key)throw new DOMException('Synthetic origin quota refusal','QuotaExceededError');return method.call(this,name,value);};},key);
    try{
        await checkin(page).getByRole('button',{name:'Check in now',exact:true}).click();await expect(checkin(page).getByRole('alert')).toContainText('Could not save your check-in');expect(await raw(page)).toBe(old);await expect(checkin(page).getByRole('button',{name:'Check in now',exact:true})).toBeEnabled();
    }finally{await page.evaluate(()=>window.__restoreSocialSet());}
    await checkin(page).getByRole('button',{name:'Check in now',exact:true}).click();await expect(checkin(page).getByRole('button',{name:'Already checked in',exact:true})).toBeDisabled();expect((await current(page)).points).toBe(204);
});

test('actual local quiz quota refusal cannot partially claim task points; a new finished game writes its combined receipt once',async({page})=>{
    await boot(page);await page.goto('/chat/r36-ledger-chat');
    const composer=page.locator('form').filter({has:page.getByRole('textbox',{name:'Type a message...'})});await composer.getByRole('button',{name:'more',exact:true}).click();await page.getByRole('button',{name:'Game',exact:true}).click();
    await page.getByRole('dialog',{name:'Pick a Game',exact:true}).getByRole('button',{name:/Trivia Quiz/}).click();const quiz=page.getByRole('dialog',{name:'Trivia Quiz',exact:true});await quiz.getByRole('button',{name:/General Knowledge/}).click();
    const before=await raw(page);
    await page.evaluate(key=>{const method=Storage.prototype.setItem;window.__ledgerWriteCount=0;window.__ledgerReject=true;window.__restoreLedgerSet=()=>{Storage.prototype.setItem=method;};Storage.prototype.setItem=function(name,value){if(name===key){window.__ledgerWriteCount++;if(window.__ledgerReject)throw new DOMException('Synthetic quiz quota refusal','QuotaExceededError');}return method.call(this,name,value);};},key);
    const finish=async()=>{for(let i=0;i<5;i++){await quiz.getByRole('button',{name:/^A\s/}).click();await quiz.getByRole('button',{name:i===4?'See Results':'Next Question',exact:true}).click();}await expect(quiz.getByRole('heading',{name:'Quiz Complete!',exact:true})).toBeVisible();};
    try{
        await finish();await expect(quiz.getByRole('alert')).toContainText('local points/task reward was not saved');await expect(quiz.getByText(/^\+0\s+points$/i)).toBeVisible();expect(await raw(page)).toBe(before);expect(await page.evaluate(()=>window.__ledgerWriteCount)).toBe(1);
        await page.evaluate(()=>{window.__ledgerReject=false;});await quiz.getByRole('button',{name:'Play Again',exact:true}).click();await finish();
        const score=Number((await quiz.getByText(/^[0-5]\/5$/).textContent()).split('/')[0]);await expect.poll(async()=>((await current(page)).points)).toBe(80+score*6+30);
        expect((await current(page)).dailyTasks.completed).toContain('task_game');expect(await page.evaluate(()=>window.__ledgerWriteCount)).toBe(2);
    }finally{await page.evaluate(()=>window.__restoreLedgerSet());}
});
