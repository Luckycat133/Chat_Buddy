import { test, expect } from '@playwright/test';
import { expectLocalDataReady, MAINTENANCE_LOCK } from './helpers/local-data-readiness.js';

// Only the default local production build. All model responses are synthetic
// loopback fixtures; the real app still appends, queues, renders and reloads.
const KEY='chat-buddy-stickers', LOCK='chat-buddy:local-stickers', CHAT='r33-sticker-chat';
const emotion={packId:'emotions',stickerId:'e1',emoji:'😊'};
const ai={packId:'ai',stickerId:'miku_sing',emoji:'🎤'};
const original=()=>({favorites:[{packId:'ai',stickerId:'miku_sing',legacy:42}],recentlyUsed:[{...emotion,historical:'keep'}],retained:{fixture:1}});
test.use({serviceWorkers:'block'});
test.beforeEach(async({context})=>{
    await context.route('**/*',route=>/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())?route.continue():route.abort('blockedbyclient'));
});
async function boot(page,record=original()) {
    await page.route('**/r33-sticker-fixture',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Sticker fixture</title>'}));
    await page.goto('/r33-sticker-fixture');
    await page.evaluate(({key,record,chat})=>{
        localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem('chat-buddy-onboarding-done','true');
        localStorage.setItem(key,JSON.stringify(record));
        const timestamp=new Date().toISOString();
        localStorage.setItem('chat-buddy-chats',JSON.stringify([{id:chat,name:'Synthetic sticker chat',participants:['user-me','ai-miku'],messages:[],
            createdAt:timestamp,updatedAt:timestamp}]));
        localStorage.setItem('chat-buddy:api-config',JSON.stringify({baseUrl:location.origin+'/r33-synthetic-model/v1',model:'synthetic-r33',maxRetries:0}));
        sessionStorage.setItem('chat-buddy:session-api-key','synthetic-r33-loopback-only');
    },{key:KEY,record,chat:CHAT});
}
async function mockModel(page) {
    const requests=[];
    await page.route('**/r33-synthetic-model/v1/chat/completions',route=>{
        requests.push(route.request().postDataJSON());
        return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({choices:[{message:{content:'R33 synthetic reply '+requests.length},finish_reason:'stop'}]})});
    });
    return requests;
}
const raw=page=>page.evaluate(key=>localStorage.getItem(key),KEY);
const saved=async page=>JSON.parse(await raw(page));
const picker=page=>page.getByRole('dialog',{name:'Sticker',exact:true});
const tab=(dialog,name)=>dialog.getByRole('button',{name,exact:true});
const send=(dialog,emoji,source)=>dialog.getByRole('button',{name:`Send sticker ${emoji} · ${source}`,exact:true});
const star=(dialog,emoji,source,selected=false)=>dialog.getByRole('button',{name:`${selected?'Remove from favorites':'Add to favorites'} ${emoji} · ${source}`,exact:true});
const bubbles=(page,emoji)=>page.locator('[data-message-id]').filter({hasText:emoji});
const lockCount=(page,name,pendingOnly=false)=>page.evaluate(async({name,pendingOnly})=>{
    const state=await navigator.locks.query();return (pendingOnly?state.pending:state.held.concat(state.pending)).filter(lock=>lock.name===name).length;
},{name,pendingOnly});
async function ready(page) {
    await expect.poll(async()=>{
        if(await lockCount(page,MAINTENANCE_LOCK))return 1;
        await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
        return lockCount(page,MAINTENANCE_LOCK);
    }).toBe(0);
}
async function openChat(page) {
    await page.goto('/chat/'+CHAT);
    await expect(page.locator('form').getByPlaceholder('Type a message...')).toBeVisible();
    await ready(page);
}
async function openPicker(page) {
    const more=page.locator('form').getByRole('button',{name:'more',exact:true});await expect(more).toBeEnabled();await more.click();
    await page.getByRole('button',{name:'Sticker',exact:true}).click();
    const dialog=picker(page);await expect(dialog).toBeVisible();return dialog;
}
async function hold(page) {
    await page.evaluate(name=>new Promise(resolve=>{
        void navigator.locks.request(name,()=>new Promise(release=>{window.__r33Release=release;resolve();}));
    }),LOCK);
}
async function release(page) {
    await page.evaluate(()=>{window.__r33Release?.();delete window.__r33Release;});
}

test('local actual sticker send preserves recent identity across repeated selections and reload; AI favorites resolve and never send by themselves',async({page})=>{
    await boot(page);const requests=await mockModel(page);await openChat(page);
    let dialog=await openPicker(page);
    await tab(dialog,'Favorites').click();
    await expect(send(dialog,'🎤','Miku')).toBeVisible();
    await expect(star(dialog,'🎤','Miku',true)).toHaveAttribute('aria-pressed','true');
    await tab(dialog,'AI Special').click();
    await star(dialog,'🥬','Miku').click();
    await expect(star(dialog,'🥬','Miku',true)).toHaveAttribute('aria-pressed','true');
    expect(requests).toHaveLength(0);expect(await bubbles(page,'🥬').count()).toBe(0);
    const expected=original();expected.favorites.push({packId:'ai',stickerId:'miku_leek'});
    expect(await saved(page)).toEqual(expected);
    await tab(dialog,'Recent').click();await send(dialog,'😊','Emotions').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('R33 synthetic reply 1',{exact:true})).toBeVisible();
    await expect(bubbles(page,'😊')).toHaveCount(1);
    expect(await saved(page)).toEqual(expected);
    dialog=await openPicker(page);
    await send(dialog,'😊','Emotions').click();await expect(dialog).toHaveCount(0);
    await expect(page.getByText('R33 synthetic reply 2',{exact:true})).toBeVisible();
    await expect(bubbles(page,'😊')).toHaveCount(2);expect(await saved(page)).toEqual(expected);
    expect(requests).toHaveLength(2);
    await page.reload();await expect(bubbles(page,'😊')).toHaveCount(2);
    dialog=await openPicker(page);await tab(dialog,'Favorites').click();
    await expect(send(dialog,'🎤','Miku')).toBeVisible();await expect(send(dialog,'🥬','Miku')).toBeVisible();
    expect(await saved(page)).toEqual(expected);
});

test('local actual legacy malformed recents show only provable identities, preserve opaque rows and retain the right-click favorite shortcut',async({page})=>{
    const missing={packId:'emotions',emoji:'😊',historical:'unique old row'};
    const ambiguous={packId:'ai',emoji:'💙',historical:'ambiguous'};
    const unknown={packId:'actions',stickerId:'old-unknown',emoji:'👋',historical:'explicit unknown'};
    const record={favorites:[],recentlyUsed:[missing,ambiguous,unknown],retained:7};
    await boot(page,record);const requests=await mockModel(page);await openChat(page);
    const dialog=await openPicker(page);
    await expect(dialog.getByText(/Some historical sticker entries/)).toBeVisible();
    await expect(dialog.getByRole('button',{name:/^Send sticker/})).toHaveCount(1);
    expect(await saved(page)).toEqual(record);
    await send(dialog,'😊','Emotions').click({button:'right'});
    const menu=dialog.getByRole('group',{name:'Sticker favorite action'});
    await menu.getByRole('button',{name:'Add to favorites',exact:true}).click();
    await expect(menu).toHaveCount(0);await expect(star(dialog,'😊','Emotions',true)).toHaveAttribute('aria-pressed','true');
    expect(requests).toHaveLength(0);
    expect(await saved(page)).toEqual({...record,favorites:[{packId:'emotions',stickerId:'e1'}]});
    await send(dialog,'😊','Emotions').click();await expect(dialog).toHaveCount(0);
    await expect(page.getByText('R33 synthetic reply 1',{exact:true})).toBeVisible();
    expect(await saved(page)).toEqual({...record,favorites:[{packId:'emotions',stickerId:'e1'}],recentlyUsed:[{...missing,stickerId:'e1'},ambiguous,unknown]});
    await expect(bubbles(page,'😊')).toHaveCount(1);
});

test('local real accepted sticker is not resent or reported unsent when native recent history storage fails',async({page})=>{
    const record={...original(),recentlyUsed:[emotion,ai]};
    await boot(page,record);const requests=await mockModel(page);await openChat(page);
    const dialog=await openPicker(page);
    await page.evaluate(key=>{
        const original=Storage.prototype.setItem;
        Storage.prototype.setItem=function(k,v){if(k===key)throw new DOMException('Synthetic quota','QuotaExceededError');return original.call(this,k,v);};
        window.__r33RestoreQuota=()=>{Storage.prototype.setItem=original;};
    },KEY);
    try {
        await send(dialog,'🎤','Miku').click();await expect(dialog).toHaveCount(0);
        await expect(page.getByText('Sticker queued in this chat, but recent sticker history could not be saved.',{exact:true})).toBeVisible();
        await expect(bubbles(page,'🎤')).toHaveCount(1);
        expect(await saved(page)).toEqual(record);
    } finally { await page.evaluate(()=>window.__r33RestoreQuota()); }
    await expect(page.getByText('R33 synthetic reply 1',{exact:true})).toBeVisible();
    expect(requests).toHaveLength(1);expect(await saved(page)).toEqual(record);
    const reopened=await openPicker(page);
    await send(reopened,'😊','Emotions').click();await expect(reopened).toHaveCount(0);
    await expect(page.getByText('R33 synthetic reply 2',{exact:true})).toBeVisible();
    await expect(bubbles(page,'🎤')).toHaveCount(1);await expect(bubbles(page,'😊')).toHaveCount(1);
    expect(requests).toHaveLength(2);
});

test('local native cross-tab sticker favorites merge under one Web Lock and closing a queued picker withdraws its request',async({page,context})=>{
    const record={favorites:[],recentlyUsed:[],retained:{fixture:2}};await boot(page,record);const requests=await mockModel(page);await openChat(page);
    const other=await context.newPage();
    try {
        await openChat(other);let a=await openPicker(page),b=await openPicker(other);
        await tab(a,'Emotions').click();await tab(b,'Actions').click();await hold(page);
        await star(a,'😊','Emotions').click();await expect.poll(()=>lockCount(page,LOCK,true)).toBe(1);
        await star(b,'👋','Actions').click();
        await expect.poll(()=>lockCount(page,LOCK,true)).toBe(2);expect(await saved(page)).toEqual(record);
        await release(page);
        await expect(star(a,'😊','Emotions',true)).toHaveAttribute('aria-pressed','true');
        await expect(star(b,'👋','Actions',true)).toHaveAttribute('aria-pressed','true');
        const committed={...record,favorites:[{packId:'emotions',stickerId:'e1'},{packId:'actions',stickerId:'a1'}]};
        expect(await saved(page)).toEqual(committed);
        await tab(a,'Favorites').click();await tab(b,'Favorites').click();
        await expect(send(a,'👋','Actions')).toBeVisible();await expect(send(b,'😊','Emotions')).toBeVisible();

        await tab(a,'Emotions').click();await hold(other);await star(a,'😂','Emotions').click();
        await expect.poll(()=>lockCount(page,LOCK,true)).toBe(1);
        await a.getByRole('button',{name:'Close',exact:true}).click();await expect(a).toHaveCount(0);
        await expect.poll(()=>lockCount(page,LOCK,true)).toBe(0);
        expect(await lockCount(page,LOCK)).toBe(1);expect(await saved(page)).toEqual(committed);
        await release(other);await expect.poll(()=>lockCount(page,LOCK)).toBe(0);
        expect(await saved(page)).toEqual(committed);expect(await page.locator('[data-message-id]').count()).toBe(0);

        // The already accepted chat append is different from a pending,
        // optional history update. Closing withdraws only that lock request.
        a=await openPicker(page);await tab(a,'Favorites').click();await hold(other);
        await send(a,'😊','Emotions').click();
        await expect.poll(()=>lockCount(page,LOCK,true)).toBe(1);
        await expect(bubbles(page,'😊')).toHaveCount(1);
        await a.getByRole('button',{name:'Close',exact:true}).click();await expect(a).toHaveCount(0);
        await expect(page.getByText('Sticker queued in this chat; recent sticker history update was cancelled.',{exact:true})).toBeVisible();
        await expect.poll(()=>lockCount(page,LOCK,true)).toBe(0);
        expect(await lockCount(page,LOCK)).toBe(1);expect(await saved(page)).toEqual(committed);
        await release(other);await expect.poll(()=>lockCount(page,LOCK)).toBe(0);
        await expect(page.getByText('R33 synthetic reply 1',{exact:true})).toBeVisible();
        expect(requests).toHaveLength(1);await expect(bubbles(page,'😊')).toHaveCount(1);
        expect(await saved(page)).toEqual(committed);
    } finally {await release(page);await other.close();}
});

test('local native backup replacement and clear fence stale context-menu favorite authority without recreating the key',async({page,context})=>{
    await boot(page);await openChat(page);const dialog=await openPicker(page);
    await send(dialog,'😊','Emotions').click({button:'right'});
    const menu=dialog.getByRole('group',{name:'Sticker favorite action'});await expect(menu).toBeVisible();
    const other=await context.newPage();
    try {
        await other.goto('/settings');await expectLocalDataReady(other);
        const replacement={favorites:[],recentlyUsed:[ai],retained:{archive:true}};
        await other.locator('input[type=file][accept=".json"]').setInputFiles({name:'old-stickers.json',mimeType:'application/json',
            buffer:Buffer.from(JSON.stringify({_meta:{app:'Chat Buddy',version:1},[KEY]:replacement}))});
        await expect(other.locator('.import-msg-success')).toBeVisible();
        await expect(send(dialog,'🎤','Miku')).toBeVisible();await expect(send(dialog,'😊','Emotions')).toHaveCount(0);
        await menu.getByRole('button',{name:'Add to favorites',exact:true}).click();
        await expect(dialog.getByRole('alert')).toContainText('Sticker preferences changed elsewhere');
        expect(await saved(page)).toEqual(replacement);
        await dialog.getByRole('button',{name:'Reload preferences',exact:true}).click();await expect(menu).toHaveCount(0);
        await send(dialog,'🎤','Miku').click({button:'right'});await expect(menu).toBeVisible();
        await expectLocalDataReady(other);
        const dialogs=[];other.on('dialog',async event=>{dialogs.push(event.message());await event.accept();});
        const reloaded=other.waitForEvent('load');await other.getByRole('button',{name:'Log Out',exact:true}).click();
        await expect.poll(()=>dialogs).toContain('Logged out successfully');await reloaded;await expect(other).toHaveURL(/\/chats$/);
        await expect.poll(()=>raw(page)).toBeNull();await expect(send(dialog,'🎤','Miku')).toHaveCount(0);
        if(await menu.isVisible()){
            await menu.getByRole('button',{name:'Add to favorites',exact:true}).click();
            await expect(dialog.getByRole('alert')).toContainText('Sticker preferences changed elsewhere');
        } else await expect(dialog).toHaveCount(0);
        expect(await raw(page)).toBeNull();
    } finally {await other.close();}
});

test('local narrow viewport exposes explicit favorite and close controls without sending an emoji',async({page})=>{
    await page.setViewportSize({width:390,height:700});
    await boot(page);await openChat(page);const dialog=await openPicker(page);
    const box=await dialog.boundingBox();expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(390);
    await tab(dialog,'Emotions').click();
    await star(dialog,'😂','Emotions').click();
    await expect(star(dialog,'😂','Emotions',true)).toHaveAttribute('aria-pressed','true');
    expect((await saved(page)).favorites).toContainEqual({packId:'emotions',stickerId:'e2'});
    expect(await bubbles(page,'😂').count()).toBe(0);
    await dialog.getByRole('button',{name:'Close',exact:true}).click();await expect(dialog).toHaveCount(0);
});
