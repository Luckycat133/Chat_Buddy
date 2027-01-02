import {test,expect} from '@playwright/test';
import {expectLocalDataReady,MAINTENANCE_LOCK} from './helpers/local-data-readiness.js';
const FIXTURE='/r39-chat-fixture',KEY='chat-buddy-chats',ALIAS='chat-buddy:chat-buddy-chats',DOC='r39-retained-kv';
const when='2026-07-02T12:00:00.000Z';
const row=(id='r39-old',title='Old local group')=>({id,name:title,participants:['user-me','ai-1','ai-2'],admins:['user-me'],messages:[],polls:[],createdAt:when,updatedAt:when});
test.use({serviceWorkers:'block',timezoneId:'UTC'});
test.beforeEach(async({context})=>{
    await context.route('**/*',route=>/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())?route.continue():route.abort('blockedbyclient'));
    await context.route('**/r39-chat-fixture',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Local archive fixture</title>'}));
});
async function boot(page){
    await page.goto(FIXTURE);
    await page.evaluate(({key,rows,doc})=>{
        localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem('chat-buddy-onboarding-done','true');
        localStorage.setItem(key,JSON.stringify(rows));localStorage.setItem('unrelated-r39','keep');
        return new Promise((resolve,reject)=>{
            const request=indexedDB.open('chat-buddy-main',1);
            request.onupgradeneeded=()=>request.result.createObjectStore('kv',{keyPath:'key'});
            request.onerror=()=>reject(request.error);
            request.onsuccess=()=>{const db=request.result,tx=db.transaction('kv','readwrite'),store=tx.objectStore('kv');
                store.put({key,value:rows,updatedAt:1});store.put({key:doc,value:{keep:7},updatedAt:2});
                tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>{db.close();reject(tx.error);};
            };
        });
    },{key:KEY,rows:[row()],doc:DOC});
}
async function stored(page,key=KEY){return page.evaluate(k=>new Promise((resolve,reject)=>{
    const open=indexedDB.open('chat-buddy-main',1);open.onerror=()=>reject(open.error);open.onsuccess=()=>{
        const db=open.result,tx=db.transaction('kv','readonly'),r=tx.objectStore('kv').get(k);
        tx.oncomplete=()=>{db.close();resolve(r.result??null);};tx.onabort=()=>{db.close();reject(tx.error);};
    };
}),key);}
async function raw(page,key=KEY){return page.evaluate(k=>localStorage.getItem(k),key);}
async function importInto(page,backup){
    await page.goto('/settings');await expectLocalDataReady(page);
    await page.locator('input[type=file][accept=".json"]').setInputFiles({name:'r39-fixture.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(backup))});
    await expect(page.locator('.import-msg-success')).toBeVisible();
}
const name=page=>page.getByRole('textbox',{name:'Group Name',exact:true});
async function openDetails(page,id='r39-old',title='Old local group'){
    await page.goto('/chat/'+id+'/details');await expect(name(page)).toHaveValue(title);
}
async function idle(page){await expect.poll(async()=>page.evaluate(async lock=>{
    const count=async()=>{const result=await navigator.locks.query();return result.held.concat(result.pending).filter(l=>l.name===lock).length;};
    const first=await count();if(first)return first;await new Promise(resolve=>setTimeout(resolve,0));return count();
},MAINTENANCE_LOCK)).toBe(0);}

test('real v1 legacy-only chat import patches the primary chat row and leaves unrelated main-store rows',async({page})=>{
    await boot(page);await openDetails(page);const replacement=[row('r39-v1','Deliberate legacy import')],beforeDoc=await stored(page,DOC);
    await importInto(page,{_meta:{app:'Chat Buddy',version:1},[ALIAS]:JSON.stringify(replacement)});
    expect((await stored(page))?.value).toEqual(replacement);expect(await stored(page,DOC)).toEqual(beforeDoc);
    await openDetails(page,'r39-v1','Deliberate legacy import');
    await expect.poll(async()=>((await stored(page))?.value.map(c=>c.id))).toEqual(['r39-v1']);
    expect(await page.evaluate(()=>localStorage.getItem('unrelated-r39'))).toBe('keep');
});

test('an explicit empty v2 main store keeps omitted raw fallback bytes but cannot resurrect old chats on reload',async({page})=>{
    await boot(page);await openDetails(page);const before=await raw(page);
    await importInto(page,{_meta:{app:'Chat Buddy',version:2},localStorage:{},indexedDB:{'chat-buddy-main':{kv:[]}}});
    expect(await stored(page)).toBeNull();expect(await raw(page)).toBe(before);
    await page.goto('/chat/r39-old/details');await expect(page.getByText('Chat not found',{exact:true})).toBeVisible();expect(await stored(page)).toBeNull();
    await page.reload();await expect(page.getByText('Chat not found',{exact:true})).toBeVisible();expect(await stored(page)).toBeNull();expect(await raw(page)).toBe(before);
    // An explicitly chosen later legacy archive can intentionally repopulate the history.
    const deliberate=[row('r39-return','Intentional return')];
    await importInto(page,{_meta:{app:'Chat Buddy',version:1},[KEY]:deliberate});
    await openDetails(page,'r39-return','Intentional return');expect((await stored(page)).value).toEqual(deliberate);
});

test('observed native archive replacement withdraws an already-open ordinary composer without rewriting restored bytes',async({page,context})=>{
    await boot(page);await page.goto('/chat/r39-old');const input=page.getByRole('textbox',{name:'Type a message...'});await expect(input).toBeVisible();await idle(page);
    const other=await context.newPage();
    try{
        await other.goto('/settings');await expectLocalDataReady(other);
        // Both actual tabs are fully admitted before the explicit replacement.
        await page.reload();await expect(input).toBeVisible();await idle(page);
        const replacement=[{...row('r39-old','Restored same-id group'),messages:[{id:'retained',senderId:'user-me',content:'Restored exact content',timestamp:when,status:'sent',readBy:['user-me']}]}];
        await importInto(other,{_meta:{app:'Chat Buddy',version:2},localStorage:{[KEY]:replacement},indexedDB:{'chat-buddy-main':{kv:[{key:KEY,value:replacement,updatedAt:987}]}}});
        await expect(page.locator('[data-local-chat-archive="stale"]')).toBeVisible();
        await input.fill('Do not write over the restore');await expect(page.getByRole('button',{name:'Send',exact:true})).toBeDisabled();
        await expect(input).toHaveValue('Do not write over the restore');
        expect((await stored(page))?.value).toEqual(replacement);expect(JSON.parse(await raw(page))).toEqual(replacement);
        await page.getByRole('button',{name:'Reload this page',exact:true}).click();await expect(page.getByText('Restored exact content',{exact:true})).toBeVisible();
        expect((await stored(page))?.value.map(c=>c.id)).toEqual(['r39-old']);
    }finally{await other.close();}
});

test('a real late native put abort leaves the primary and mirror unchanged and retries one local snapshot, not its command',async({page})=>{
    await boot(page);await openDetails(page);await idle(page);
    const primary=await stored(page),mirror=await raw(page);
    await page.evaluate(key=>{
        const original=IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put=function(record,...args){
            const request=original.call(this,record,...args);
            if(record?.key===key&&this.transaction.mode==='readwrite'){
                IDBObjectStore.prototype.put=original;
                request.addEventListener('success',()=>this.transaction.abort(),{once:true});
            }
            return request;
        };
    },KEY);
    await name(page).fill('Unsaved renamed group');await name(page).blur();
    const warning=page.locator('[data-local-chat-archive="unsaved"]');await expect(warning).toBeVisible();await expect(name(page)).toHaveValue('Unsaved renamed group');
    expect(await stored(page)).toEqual(primary);expect(await raw(page)).toBe(mirror);
    await warning.getByRole('button',{name:'Retry local save',exact:true}).click();
    await expect.poll(async()=>((await stored(page))?.value[0].name)).toBe('Unsaved renamed group');
    await expect(warning).toHaveCount(0);await expect.poll(async()=>JSON.parse(await raw(page))[0].name).toBe('Unsaved renamed group');
    await page.reload();await expect(name(page)).toHaveValue('Unsaved renamed group');
});

test('a newer native primary row without a notification defeats the old opened snapshot rather than overwriting it',async({page})=>{
    await boot(page);await openDetails(page);await idle(page);const oldMirror=await raw(page),replacement=[row('r39-old','Independent primary')];
    await page.evaluate(({key,rows})=>new Promise((resolve,reject)=>{
        const request=indexedDB.open('chat-buddy-main',1);request.onerror=()=>reject(request.error);request.onsuccess=()=>{
            const db=request.result,tx=db.transaction('kv','readwrite');tx.objectStore('kv').put({key,value:rows,updatedAt:777});
            tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>{db.close();reject(tx.error);};
        };
    }),{key:KEY,rows:replacement});
    await name(page).fill('Stale field edit');await name(page).blur();
    await expect(page.getByRole('button',{name:'Reload this page',exact:true})).toBeVisible();
    expect((await stored(page))?.value).toEqual(replacement);expect(await raw(page)).toBe(oldMirror);
    await expect(page.getByRole('button',{name:'Retry local save'})).toHaveCount(0);
    await page.getByRole('button',{name:'Reload this page',exact:true}).click();await expect(name(page)).toHaveValue('Independent primary');
    expect(await raw(page)).toBe(oldMirror); // recoverable divergent legacy bytes, not a second authority
});

test('legacy chat-row compensation restores the exact old primary and independent kv when a local mirror write refuses',async({page})=>{
    await boot(page);await page.goto('/settings');await expectLocalDataReady(page);
    const old=await stored(page),doc=await stored(page,DOC),mirror=await raw(page),replacement=[row('r39-quota','Refused legacy import')];
    await page.evaluate(key=>{
        const original=Storage.prototype.setItem;
        Storage.prototype.setItem=function(k,value){
            if(k===key){Storage.prototype.setItem=original;throw new DOMException('synthetic quota','QuotaExceededError');}
            return original.call(this,k,value);
        };
    },KEY);
    await page.locator('input[type=file][accept=".json"]').setInputFiles({name:'r39-refused.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({_meta:{app:'Chat Buddy',version:1},[KEY]:replacement}))});
    await expect(page.locator('.import-msg-error')).toBeVisible();expect(await stored(page)).toEqual(old);expect(await stored(page,DOC)).toEqual(doc);expect(await raw(page)).toBe(mirror);
    await openDetails(page);await expect(name(page)).toHaveValue('Old local group');
});

test('a real maintenance lease refuses an ordinary queued pin write; an explicit save retry commits only the intended current snapshot',async({page,context})=>{
    await boot(page);await page.goto('/chats');
    // The dashboard also links to this chat. Right-click the actual catalog
    // row with its heading, not the independent recent-chat preview.
    const target=page.locator('a[href="/chat/r39-old"]').filter({has:page.getByRole('heading',{name:'Old local group',exact:true})});
    await expect(target).toBeVisible();await target.click({button:'right'});
    const pin=page.getByRole('button',{name:'Pin',exact:true});await expect(pin).toBeEnabled();await idle(page);
    const old=await stored(page),mirror=await raw(page),holder=await context.newPage();
    try{
        await holder.goto(FIXTURE);
        await holder.evaluate(lock=>new Promise(resolve=>{void navigator.locks.request(lock,()=>new Promise(release=>{window.__releaseR39=release;resolve();}));}),MAINTENANCE_LOCK);
        await pin.click();
        const warning=page.locator('[data-local-chat-archive="unsaved"]');await expect(warning).toBeVisible();
        expect(await stored(page)).toEqual(old);expect(await raw(page)).toBe(mirror);
        await holder.evaluate(()=>window.__releaseR39());await idle(page);
        // Releasing the maintenance permit itself cannot reattempt an old command.
        expect(await stored(page)).toEqual(old);
        await warning.getByRole('button',{name:'Retry local save',exact:true}).click();
        await expect.poll(async()=>((await stored(page))?.value[0].isPinned)).toBe(true);
        await expect(warning).toHaveCount(0);expect((await stored(page)).value[0].messages).toEqual([]);
    }finally{await holder.evaluate(()=>window.__releaseR39?.());await holder.close();}
});

test('partial native privacy clear with a denied old chat removal cannot remigrate the retained bytes',async({page})=>{
    await boot(page);await page.goto('/settings');await expectLocalDataReady(page);const before=await raw(page);
    await page.evaluate(key=>{
        const original=Storage.prototype.removeItem;
        Storage.prototype.removeItem=function(name){if(this===localStorage&&name===key)throw new DOMException('synthetic unavailable old chat key','SecurityError');return original.call(this,name);};
    },KEY);
    const messages=[];page.on('dialog',async d=>{messages.push(d.message());await d.accept();});
    await page.getByRole('button',{name:'Log Out',exact:true}).click();
    await expect.poll(()=>messages).toContain('Some local data could not be cleared. Please try again.');
    expect(await stored(page)).toBeNull();expect(await raw(page)).toBe(before);expect(await page.evaluate(()=>localStorage.getItem('unrelated-r39'))).toBe('keep');
    // New document releases the injected removal denial. Seed only the
    // presentation/onboarding fixture, not any chat or migration state.
    await page.goto(FIXTURE);await page.evaluate(()=>{localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem('chat-buddy-onboarding-done','true');});
    await page.goto('/chat/r39-old/details');await expect(page.getByText('Chat not found',{exact:true})).toBeVisible();
    expect(await stored(page)).toBeNull();expect(await raw(page)).toBe(before);
});
