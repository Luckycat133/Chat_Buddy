import {test,expect} from '@playwright/test';
import {expectLocalDataReady,MAINTENANCE_LOCK} from './helpers/local-data-readiness.js';

const KEY='chat-buddy-moments',LOCK='chat-buddy:local-moments',FIXTURE='/r37-moments-fixture';
const post=(over={})=>({id:'source',authorId:'user-me',content:'Retained local source',images:[],video:null,createdAt:'2026-07-01T12:00:00.000Z',
    visibility:'public',likes:[],comments:[],reactions:{},shareCount:0,shares:[],unknownField:{keep:true},...over});
const record=(over={})=>({posts:[post()],lastAIPostTime:{},imageApiUrl:'',draft:null,lastStoryEventDate:null,futureField:{retain:['exact',23]},...over});
const raw=p=>p.evaluate(k=>localStorage.getItem(k),KEY);
const data=async p=>JSON.parse(await raw(p));
const card=(p,text='Retained local source')=>p.locator('[data-moment-card]').filter({hasText:text});
const composer=p=>p.getByRole('dialog',{name:'New Moment',exact:true});
const share=p=>p.getByRole('dialog',{name:'More ways to share',exact:true});
const comments=p=>p.getByRole('dialog').filter({has:p.getByRole('heading',{name:/^Comments/})});
const openPost=p=>composer(p).getByRole('button',{name:'Post',exact:true});
const closePost=p=>composer(p).getByRole('button',{name:'Close',exact:true});
test.use({serviceWorkers:'block',timezoneId:'UTC'});
test.beforeEach(async({context})=>{
    await context.route('**/*',route=>/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())?route.continue():route.abort('blockedbyclient'));
    await context.route('**/r37-moments-fixture',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Local moments fixture</title>'}));
});
async function boot(p,value=record()){
    await p.goto(FIXTURE);
    await p.evaluate(({key,value})=>{
        localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem('chat-buddy-onboarding-done','true');
        if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,typeof value==='string'?value:JSON.stringify({...value,lastStoryEventDate:value.lastStoryEventDate??new Date().toDateString()}));
        localStorage.setItem('unrelated-moments-fixture','kept');
        const timestamp=new Date().toISOString();
        localStorage.setItem('chat-buddy-chats',JSON.stringify([{id:'r37-share-chat',name:'Synthetic Moments conversation',participants:['user-me','ai-1'],messages:[],createdAt:timestamp,updatedAt:timestamp}]));
    },{key:KEY,value});
}
const countLock=(p,name,pending=false)=>p.evaluate(async({name,pending})=>{
    const info=await navigator.locks.query();return (pending?info.pending:[...info.pending,...info.held]).filter(l=>l.name===name).length;
},{name,pending});
async function ready(p){
    await expect.poll(async()=>{
        if(await countLock(p,MAINTENANCE_LOCK))return 1;
        await p.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
        return countLock(p,MAINTENANCE_LOCK);
    }).toBe(0);
}
async function moments(p,source='Retained local source'){
    await p.goto('/moments');await expect(p.getByRole('heading',{name:'Moments',exact:true})).toBeVisible();
    if(source)await expect(card(p,source)).toBeVisible();await ready(p);
}
async function compose(p){await p.getByRole('button',{name:'Share Moment',exact:true}).first().click();await expect(composer(p)).toBeVisible();}
async function hold(p,name){
    await p.goto(FIXTURE);
    await p.evaluate(name=>new Promise(resolve=>{void navigator.locks.request(name,()=>new Promise(release=>{window.__momentsRelease=release;resolve();}));}),name);
}
const release=p=>p.evaluate(()=>window.__momentsRelease?.());
async function quota(p){
    await p.evaluate(k=>{
        const original=Storage.prototype.setItem;window.__momentWrites=0;window.__momentReject=true;
        window.__momentUndo=()=>{Storage.prototype.setItem=original;};
        Storage.prototype.setItem=function(key,value){if(key===k){window.__momentWrites++;if(window.__momentReject)throw new DOMException('Synthetic quota','QuotaExceededError');}return original.call(this,key,value);};
    },KEY);
}
const allowQuota=p=>p.evaluate(()=>{window.__momentReject=false;window.__momentWrites=0;});
const undoQuota=p=>p.evaluate(()=>window.__momentUndo?.());
const draft=content=>({content,images:[],location:'',visibility:'public'});

test('post quota refusal keeps the opened draft and explicit retry atomically publishes and clears it',async({page})=>{
    await boot(page,record({draft:draft('Saved earlier')}));await moments(page);await compose(page);const before=await raw(page);
    await quota(page);
    try{
        await composer(page).locator('textarea').fill('New confirmed moment');await openPost(page).click();
        await expect(composer(page).getByRole('alert')).toContainText('Moment not saved');
        await expect(composer(page).locator('textarea')).toHaveValue('New confirmed moment');expect(await raw(page)).toBe(before);
        await allowQuota(page);await openPost(page).click();await expect(composer(page)).toHaveCount(0);
        await expect(card(page,'New confirmed moment')).toBeVisible();
        const saved=await data(page);expect(saved.draft).toBeNull();expect(saved.posts.filter(p=>p.content==='New confirmed moment')).toHaveLength(1);
        expect(saved.posts.find(p=>p.id==='source')).toEqual(post());expect(saved.futureField).toEqual(record().futureField);
        expect(await page.evaluate(()=>window.__momentWrites)).toBe(1);
    }finally{await undoQuota(page);}
});

test('two actual tabs admitted to the maintenance permit serialize a like and comment without lost updates',async({page,context})=>{
    await boot(page);await moments(page);const other=await context.newPage(),holder=await context.newPage();
    try{
        await moments(other);await card(other).getByRole('button',{name:'Comment',exact:true}).click();await expect(comments(other)).toBeVisible();
        await comments(other).getByRole('textbox').fill('Second tab comment');
        await hold(holder,LOCK);const before=await raw(page);
        await Promise.all([card(page).getByRole('button',{name:'Like',exact:true}).click(),comments(other).locator('button[type=submit]').click()]);
        await expect.poll(()=>countLock(holder,LOCK,true)).toBe(2);expect(await raw(page)).toBe(before);
        await release(holder);await expect.poll(async()=>((await data(page)).posts[0].comments.length)).toBe(1);
        await expect.poll(async()=>((await data(page)).posts[0].likes)).toEqual(['user-me']);
        await expect(comments(other).getByText('Second tab comment',{exact:true})).toBeVisible();
        expect((await data(other)).posts[0].comments[0]).toMatchObject({authorId:'user-me',content:'Second tab comment'});
    }finally{await release(holder);await holder.close();await other.close();}
});

test('one draft owner cannot overwrite a newer tab draft, including through publish or close',async({page,context})=>{
    await boot(page,record({draft:draft('Opened common draft')}));await moments(page);const other=await context.newPage();
    try{
        await moments(other);await compose(page);await compose(other);
        await composer(page).locator('textarea').fill('Draft owned by first tab');await closePost(page).click();await expect(composer(page)).toHaveCount(0);
        expect((await data(other)).draft.content).toBe('Draft owned by first tab');
        await composer(other).locator('textarea').fill('Conflicting second tab body');await openPost(other).click();
        await expect(composer(other).getByRole('alert')).toContainText('changed');await expect(composer(other).locator('textarea')).toHaveValue('Conflicting second tab body');
        await closePost(other).click();await expect(composer(other)).toBeVisible();expect((await data(other)).draft.content).toBe('Draft owned by first tab');
        expect((await data(other)).posts).toEqual([post()]);
        await composer(other).getByRole('button',{name:'Close without overwriting the saved draft',exact:true}).click();await expect(composer(other)).toHaveCount(0);
        await compose(other);await expect(composer(other).locator('textarea')).toHaveValue('Draft owned by first tab');
    }finally{await other.close();}
});

test('native maintenance refusal preserves the note and one explicit repost commits source share and new row together',async({page,context})=>{
    await boot(page);await moments(page);const holder=await context.newPage();
    try{
        await card(page).getByRole('button',{name:'Share to Chat',exact:true}).click();await expect(share(page)).toBeVisible();
        await share(page).locator('textarea').fill('Confirmed repost note');await hold(holder,MAINTENANCE_LOCK);
        const before=await raw(page);await share(page).getByRole('button',{name:'Repost to Moments',exact:true}).click();
        await expect(share(page).getByRole('alert')).toContainText('Another local data operation');expect(await raw(page)).toBe(before);
        await expect(share(page).locator('textarea')).toHaveValue('Confirmed repost note');
        await release(holder);await ready(page);await share(page).getByRole('button',{name:'Repost to Moments',exact:true}).click();
        await expect(share(page)).toHaveCount(0);const saved=await data(page),source=saved.posts.find(p=>p.id==='source'),copy=saved.posts.find(p=>p.content==='Confirmed repost note');
        expect(saved.posts).toHaveLength(2);expect(copy.repostOf).toMatchObject({id:'source',content:post().content});expect(source.shareCount).toBe(1);
        expect(source.shares).toMatchObject([{target:'moments',targetId:copy.id}]);
    }finally{await release(holder);await holder.close();}
});

test('actual v1 identical-byte restore retires open draft and delayed simulation; privacy clear removes only app data',async({page,context})=>{
    await page.clock.install({time:new Date('2026-07-01T12:00:00Z')});
    await page.addInitScript(()=>{Math.random=()=>0.99;});
    await boot(page);await moments(page);const other=await context.newPage();
    try{
        await other.goto('/settings');await expectLocalDataReady(other);
        await compose(page);await composer(page).locator('textarea').fill('Fresh pre-restore source');await openPost(page).click();
        await expect(composer(page)).toHaveCount(0);await expect(card(page,'Fresh pre-restore source')).toBeVisible();
        await compose(page);const time=await page.evaluate(()=>Date.now());await page.clock.pauseAt(time+1500);
        const exact=await raw(page);
        await other.locator('input[type=file][accept=".json"]').setInputFiles({name:'r37-identical.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({_meta:{app:'Chat Buddy',version:1},[KEY]:{...JSON.parse(exact),imageApiKey:'synthetic-legacy-session-value'}}))});
        await expect(other.locator('.import-msg-success')).toBeVisible();await expect(composer(page)).toHaveCount(0);expect(await raw(page)).toBe(exact);
        await page.clock.runFor(65000);expect(await raw(page)).toBe(exact); // no old simulated engagement
        // The virtual clock was intentionally stopped on this *other* open
        // document. Restore ordinary clock progress before starting another
        // maintenance operation; its existing local save timers must be able
        // to finish. Observe the same unchanged native readiness gate.
        const pausedLocks=await other.evaluate(async()=>(await navigator.locks.query()).held.map(lock=>({name:lock.name,mode:lock.mode})));
        await page.clock.resume();
        await expectLocalDataReady(other);
        expect(await countLock(other,MAINTENANCE_LOCK)).toBe(0);
        console.log('Post-restore paused locks',JSON.stringify(pausedLocks));const dialogs=[];other.on('dialog',async d=>{dialogs.push(d.message());await d.accept();});const loaded=other.waitForEvent('load');
        await other.getByRole('button',{name:'Log Out',exact:true}).click();await expect.poll(()=>dialogs).toContain('Logged out successfully');await loaded;
        await page.clock.runFor(1000);await expect(card(page,'Fresh pre-restore source')).toHaveCount(0);expect(await raw(page)).toBeNull();
        expect(await page.evaluate(()=>localStorage.getItem('unrelated-moments-fixture'))).toBe('kept');
    }finally{await other.close();}
});

test('real canvas photo selection preserves the 800px JPEG, reports a bad decode and posts only the successful raster',async({page})=>{
    await boot(page);await moments(page);await compose(page);
    const source=await page.evaluate(()=>{const c=document.createElement('canvas');c.width=1000;c.height=500;const ctx=c.getContext('2d');ctx.fillStyle='#5577aa';ctx.fillRect(0,0,c.width,c.height);return c.toDataURL('image/png').split(',')[1];});
    await composer(page).locator('input[type=file]').setInputFiles([{name:'synthetic.png',mimeType:'image/png',buffer:Buffer.from(source,'base64')},{name:'bad.png',mimeType:'image/png',buffer:Buffer.from('not a PNG')}]);
    const preview=composer(page).locator('img[src^="data:image/jpeg"]');await expect(preview).toHaveCount(1);
    await expect.poll(()=>preview.evaluate(el=>[el.naturalWidth,el.naturalHeight])).toEqual([800,400]);
    await expect(composer(page).getByRole('alert')).toContainText('Some photos could not be decoded');
    await composer(page).locator('textarea').fill('Canvas photo receipt');await openPost(page).click();await expect(composer(page)).toHaveCount(0);
    const row=(await data(page)).posts.find(p=>p.content==='Canvas photo receipt');expect(row.images).toHaveLength(1);
    const image=card(page,'Canvas photo receipt').locator('img[src^="data:image/jpeg"]');await expect.poll(()=>image.evaluate(el=>el.naturalWidth)).toBe(800);
});

test('malformed retained rows are never rewritten, and restricted local moments cannot initiate public reposts',async({page})=>{
    const legacy=record({posts:[post(),null,post({id:'historic-cloud',cloud:true,content:'Do not adopt hosted row'}),post({id:'private',visibility:'private',content:'Only my retained note'}),post({id:'malformed',likes:42,content:'Malformed interaction row'})]});
    await boot(page,legacy);await moments(page);await expect(page.getByRole('alert')).toContainText('retained moments');
    await expect(card(page,'Do not adopt hosted row')).toHaveCount(0);await expect(card(page,'Only my retained note').getByRole('button',{name:'Share to Chat',exact:true})).toHaveCount(0);
    await expect(card(page,'Malformed interaction row').getByRole('button',{name:'Like',exact:true})).toBeDisabled();
    await card(page).getByRole('button',{name:'Like',exact:true}).click();await expect.poll(async()=>((await data(page)).posts[0].likes)).toEqual(['user-me']);
    const saved=await data(page);expect(saved.posts.slice(1)).toEqual(legacy.posts.slice(1));expect(saved.futureField).toEqual(legacy.futureField);
});

test('opening Settings does not create a feed, and two real first opens seed one batch of template-only posts',async({page,context})=>{
    await page.clock.install({time:new Date('2026-07-01T12:00:00Z')});await boot(page,null);await page.goto('/settings');await expectLocalDataReady(page);expect(await raw(page)).toBeNull();
    const other=await context.newPage(),holder=await context.newPage();
    try{
        await other.clock.install({time:new Date('2026-07-01T12:00:00Z')});await other.goto('/settings');await expectLocalDataReady(other);
        await hold(holder,LOCK);
        await Promise.all([page.getByRole('navigation',{name:'Primary'}).getByRole('link',{name:'Moments'}).click(),other.getByRole('navigation',{name:'Primary'}).getByRole('link',{name:'Moments'}).click()]);
        await expect.poll(()=>countLock(holder,LOCK,true)).toBe(2);expect(await raw(page)).toBeNull();
        await release(holder);await expect.poll(async()=>((await data(page))?.posts?.length??0)).toBe(4);
        const saved=await data(page);expect(new Set(saved.posts.map(p=>p.authorId)).size).toBe(4);expect(saved.posts.every(p=>p.authorId.startsWith('ai-'))).toBe(true);
        await expect(page.locator('[data-moment-card]')).toHaveCount(4);await expect(other.locator('[data-moment-card]')).toHaveCount(4);
    }finally{await release(holder);await holder.close();await other.close();}
});

test('real local chat append remains confirmed once when the independent Moments share counter refuses storage',async({page})=>{
    await boot(page);await moments(page);
    await card(page).getByRole('button',{name:'Share to Chat',exact:true}).click();await expect(share(page)).toBeVisible();
    const chat=share(page).getByRole('button',{name:/Synthetic Moments conversation/});await expect(chat).toBeVisible();await ready(page);
    const before=await raw(page);await quota(page);
    try{
        await chat.click();await expect(share(page).getByRole('alert')).toContainText('count could not be saved');await expect(chat).toBeDisabled();
        expect(await raw(page)).toBe(before);
        const readMessages=()=>page.evaluate(async()=>{
            const db=await new Promise((resolve,reject)=>{const req=indexedDB.open('chat-buddy-main',1);req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
            try{return await new Promise((resolve,reject)=>{const tx=db.transaction('kv','readonly');const req=tx.objectStore('kv').get('chat-buddy-chats');req.onsuccess=()=>resolve(req.result?.value?.find(row=>row.id==='r37-share-chat')?.messages??[]);req.onerror=()=>reject(req.error);});}finally{db.close();}
        });
        const matches=async()=>(await readMessages()).filter(m=>m.senderId==='user-me'&&m.content.includes('Shared Moment')&&m.content.endsWith('Retained local source'));
        await expect.poll(async()=>((await matches()).length)).toBe(1);
        await allowQuota(page);await expect(chat).toBeDisabled();expect(await raw(page)).toBe(before);expect(await matches()).toHaveLength(1);
    }finally{await undoQuota(page);}
});
