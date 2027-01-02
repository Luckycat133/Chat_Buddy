import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { expectLocalDataReady } from './helpers/local-data-readiness.js';

const profileKey = 'chat-buddy-user-profile';
const profileLock = 'chat-buddy:local-profile';
const maintenance = 'chat-buddy:local-backup-maintenance';
const cloud = (process.env.E2E_CLOUD_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(cloud).hostname)) throw new Error('Local profile acceptance uses only a disposable loopback runtime');
const original = () => ({ id: 'legacy-local-id', createdAt: '2025-01-01T00:00:00.000Z',
    nickname: 'Browser profile', signature: 'Original signature', avatar: '/avatars/default_cat.png',
    historical: { keep: ['fixture', 42] } });
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ context }) => {
    await context.route('**/*', route => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())
        ? route.continue() : route.abort('blockedbyclient'));
});

async function boot(page, row=original()) {
    await page.route('**/r31-profile-fixture', route => route.fulfill({ contentType:'text/html', body:'<!doctype html><title>Profile fixture</title>' }));
    await page.goto('/r31-profile-fixture');
    return page.evaluate(({ key, row }) => {
        localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
        localStorage.setItem('chat-buddy-onboarding-done','true');
        localStorage.setItem(key, JSON.stringify(row));
        const timestamp = new Date().toISOString();
        localStorage.setItem('chat-buddy-chats', JSON.stringify([{ id:'r31-profile-chat', name:'Local profile test', participants:['user-me','ai-1'],
            createdAt:timestamp,updatedAt:timestamp,messages:[{ id:'own-message',senderId:'user-me',timestamp,content:'My local message' }] }]));
        // Fabricate only the fixture image using the browser itself. Exact
        // color bands make a blank/incorrect crop observable after JPEG.
        const canvas=document.createElement('canvas');canvas.width=400;canvas.height=200;
        const ctx=canvas.getContext('2d');
        for (const [x,w,color] of [[0,100,'red'],[100,75,'lime'],[175,50,'white'],[225,75,'blue'],[300,100,'yellow']]) {
            ctx.fillStyle=color;ctx.fillRect(x,0,w,200);
        }
        return canvas.toDataURL('image/png').split(',')[1];
    }, {key:profileKey,row});
}
const saved = page => page.evaluate(key=>JSON.parse(localStorage.getItem(key)),profileKey);
const editor = page => page.getByRole('heading',{name:'Edit Profile',exact:true});
const nickname = page => page.getByPlaceholder('Enter your nickname');
const signature = page => page.getByPlaceholder('Say something about yourself...');
const save = page => page.getByRole('button',{name:'Save',exact:true});
async function edit(page) {
    await page.goto('/profile/edit');
    await expect(editor(page)).toBeVisible();
}
async function selector(page) {
    await page.getByRole('button',{name:'Avatar',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'Select Avatar',exact:true});
    await expect(dialog).toBeVisible();return dialog;
}
const file = (buffer,name='fixture.png') => ({name,mimeType:'image/png',buffer});
async function pixels(page,source) {
    return page.evaluate(async source => {
        const image=new Image();image.src=source;await image.decode();
        const canvas=document.createElement('canvas');canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;
        const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);
        return {width:canvas.width,height:canvas.height,samples:[.1,.5,.9].map(r=>Array.from(ctx.getImageData(Math.floor(canvas.width*r),Math.floor(canvas.height/2),1,1).data))};
    },source);
}
const rgb = (color, [r,g,b]) => {
    const expected = { red:[255,0,0], green:[0,255,0], white:[255,255,255], blue:[0,0,255], yellow:[255,255,0] }[color];
    [r,g,b].forEach((v,i)=>expect(Math.abs(v-expected[i])).toBeLessThan(55));
};

test('local avatar quick upload has real decoded pixels and only final profile Save changes storage and the local chat avatar', async ({page})=>{
    const encoded=await boot(page);await edit(page);
    const photo=Buffer.from(encoded,'base64');
    const first=await selector(page);
    await first.locator('input[type=file]').setInputFiles(file(Buffer.from('not an actual image')));
    await expect(first.getByRole('alert')).toContainText('Could not decode');
    await first.locator('input[type=file]').setInputFiles(file(photo));
    const preview=first.getByAltText('Avatar preview');
    await expect.poll(()=>preview.getAttribute('src')).toMatch(/^data:image\/jpeg;base64,/);
    const chosen=await preview.getAttribute('src');
    const raster=await pixels(page,chosen);
    expect([raster.width,raster.height]).toEqual([200,100]);
    rgb('red',raster.samples[0]);rgb('white',raster.samples[1]);rgb('yellow',raster.samples[2]);
    await first.getByRole('button',{name:'Confirm',exact:true}).click();
    expect(await saved(page)).toEqual(original());
    await page.getByRole('button',{name:'Cancel',exact:true}).click();
    await expect(page).toHaveURL(/\/profile$/);
    expect(await saved(page)).toEqual(original());

    await edit(page);const second=await selector(page);
    await second.locator('input[type=file]').setInputFiles(file(photo));
    await expect.poll(()=>second.getByAltText('Avatar preview').getAttribute('src')).toMatch(/^data:image\/jpeg;base64,/);
    const committedAvatar=await second.getByAltText('Avatar preview').getAttribute('src');
    await second.getByRole('button',{name:'Confirm',exact:true}).click();
    await nickname(page).fill('Edited browser name');await signature(page).fill('Edited signature');
    expect(await saved(page)).toEqual(original());
    await save(page).click();await expect(page).toHaveURL(/\/profile$/);
    expect(await saved(page)).toEqual({...original(),nickname:'Edited browser name',signature:'Edited signature',avatar:committedAvatar});
    await expect(page.getByText('Edited browser name',{exact:true})).toBeVisible();
    await page.goto('/chat/r31-profile-chat');
    const own=page.locator('[data-message-id="own-message"]');
    await expect(own).toContainText('My local message');
    await expect(own.locator('img')).toHaveAttribute('src',committedAvatar);
    await expect.poll(()=>own.locator('img').evaluate(img=>img.naturalWidth)).toBe(200);
});

test('local advanced portrait crop renders a real 256 square centered image, not the pre-decode blank canvas',async({page})=>{
    const encoded=await boot(page);await edit(page);
    const outer=await selector(page);
    await outer.getByRole('button',{name:'Crop Avatar',exact:true}).click();
    const upload=page.getByRole('dialog',{name:'Upload Photo',exact:true});
    await expect(upload).toBeVisible();
    await upload.locator('input[type=file]').setInputFiles(file(Buffer.from(encoded,'base64')));
    const crop=page.getByRole('dialog',{name:'Crop Avatar',exact:true});
    await expect(crop).toBeVisible();
    await expect(crop.getByRole('button',{name:'Zoom out'})).toBeDisabled();
    await crop.getByRole('button',{name:'Zoom in'}).click();
    await crop.getByRole('button',{name:'Zoom in'}).click();
    await expect(crop.getByText('120%',{exact:true})).toBeVisible();
    await crop.getByRole('button',{name:'Preview',exact:true}).click();
    const result=page.getByRole('dialog',{name:'Preview Avatar',exact:true});
    await expect(result).toBeVisible();
    const source=await result.getByAltText('Avatar preview').getAttribute('src');
    const raster=await pixels(page,source);
    expect([raster.width,raster.height]).toEqual([256,256]);
    rgb('green',raster.samples[0]);rgb('white',raster.samples[1]);rgb('blue',raster.samples[2]);
    await result.getByRole('button',{name:'Confirm',exact:true}).click();
    await expect(outer).toBeVisible();
    await expect(outer.getByAltText('Avatar preview')).toHaveAttribute('src',source);
    await outer.getByRole('button',{name:'Confirm',exact:true}).click();
    expect(await saved(page)).toEqual(original());
    await save(page).click();await expect(page).toHaveURL(/\/profile$/);
    expect(await saved(page)).toEqual({...original(),avatar:source});
    await page.reload();
    await expect(page.getByAltText('Avatar',{exact:true})).toHaveAttribute('src',source);
    await expect.poll(()=>page.getByAltText('Avatar',{exact:true}).evaluate(img=>img.naturalWidth)).toBe(256);
});

test('local profile writes serialize through a native cross-tab lock, merge disjoint edits, and reject a same-field stale form',async({page,context})=>{
    await boot(page);await edit(page);
    const second=await context.newPage();
    try {
        await edit(second);
        await nickname(page).fill('First editor name');await signature(second).fill('Other editor signature');
        await page.evaluate(name=>new Promise(resolve=>{
            void navigator.locks.request(name,()=>new Promise(release=>{window.__r31ProfileRelease=release;resolve();}));
        }),profileLock);
        await save(page).click();await save(second).click();
        await expect.poll(()=>page.evaluate(async name=>(await navigator.locks.query()).pending.filter(x=>x.name===name).length,profileLock)).toBe(2);
        expect(await saved(page)).toEqual(original());
        await page.evaluate(()=>{window.__r31ProfileRelease();delete window.__r31ProfileRelease;});
        await expect(page).toHaveURL(/\/profile$/);await expect(second).toHaveURL(/\/profile$/);
        expect(await saved(page)).toEqual({...original(),nickname:'First editor name',signature:'Other editor signature'});
        await expect(page.getByText('Other editor signature',{exact:true})).toBeVisible();
        await expect(second.getByText('First editor name',{exact:true})).toBeVisible();

        await edit(page);await edit(second);
        await nickname(page).fill('Winning edit');await nickname(second).fill('Losing stale draft');
        await save(page).click();await expect(page).toHaveURL(/\/profile$/);
        await save(second).click();await expect(second.getByRole('alert')).toContainText(/profile changed elsewhere/i);
        await expect(nickname(second)).toHaveValue('Losing stale draft');
        expect((await saved(second)).nickname).toBe('Winning edit');
        await second.getByRole('button',{name:'Reload latest profile (discard draft)'}).click();
        await expect(nickname(second)).toHaveValue('Winning edit');
    } finally { await second.close(); }
});

test('local profile respects the real backup lock and cancel fences a queued stale save without overwriting',async({page,context})=>{
    await boot(page);await edit(page);await nickname(page).fill('Retained draft');
    const other=await context.newPage();
    try {
        await other.goto('/settings');
        await other.evaluate(name=>new Promise(resolve=>{
            void navigator.locks.request(name,()=>new Promise(release=>{window.__r31MaintenanceRelease=release;resolve();}));
        }),maintenance);
        await save(page).click();
        await expect(page.getByRole('alert')).toContainText('Another local data operation is in progress');
        expect(await saved(page)).toEqual(original());
        await expect(nickname(page)).toHaveValue('Retained draft');
        await other.evaluate(()=>{window.__r31MaintenanceRelease();delete window.__r31MaintenanceRelease;});
        await other.evaluate(name=>new Promise(resolve=>{
            void navigator.locks.request(name,()=>new Promise(release=>{window.__r31ProfileRelease=release;resolve();}));
        }),profileLock);
        await save(page).click();
        await expect.poll(()=>page.evaluate(async name=>(await navigator.locks.query()).pending.filter(x=>x.name===name).length,profileLock)).toBe(1);
        await page.getByRole('button',{name:'Cancel',exact:true}).click();
        await expect(page).toHaveURL(/\/profile$/);
        await expect.poll(()=>page.evaluate(async name=>(await navigator.locks.query()).pending.filter(x=>x.name===name).length,profileLock)).toBe(0);
        await other.evaluate(()=>{window.__r31ProfileRelease();delete window.__r31ProfileRelease;});
        await expect.poll(()=>page.evaluate(async name=>(await navigator.locks.query()).held.concat((await navigator.locks.query()).pending).filter(x=>x.name===name).length,profileLock)).toBe(0);
        expect(await saved(page)).toEqual(original());

        await edit(page);await nickname(page).fill('Explicit retry');await save(page).click();
        await expect(page).toHaveURL(/\/profile$/);
        expect((await saved(page)).nickname).toBe('Explicit retry');
    } finally { await other.close(); }
});

test('local backup replacement refreshes profile views and fences stale editors, and clear does not recreate the key',async({page,context})=>{
    await boot(page);await edit(page);await nickname(page).fill('Uncommitted old draft');
    const other=await context.newPage();
    try {
        await other.goto('/settings');await expectLocalDataReady(other);
        const replacement={...original(),nickname:'Restored local profile',signature:'Restored signature',avatar:'/avatars/default_robot.png',historical:{from:'archive'}};
        await other.locator('input[type=file][accept=".json"]').setInputFiles({name:'old-profile.json',mimeType:'application/json',
            buffer:Buffer.from(JSON.stringify({_meta:{app:'Chat Buddy',version:1},[profileKey]:replacement}))});
        await expect(other.locator('.import-msg-success')).toBeVisible();
        await expect(other.getByRole('button',{name:'Profile: Restored local profile'})).toBeVisible();
        expect(await saved(other)).toEqual(replacement);
        await save(page).click();
        await expect(page.getByRole('alert')).toContainText(/profile changed elsewhere/i);
        expect(await saved(page)).toEqual(replacement);
        await page.getByRole('button',{name:'Reload latest profile (discard draft)'}).click();
        await expect(nickname(page)).toHaveValue('Restored local profile');
        await nickname(page).fill('Still stale after clear');
        await expectLocalDataReady(other);
        const dialogs=[];
        other.on('dialog',async dialog=>{dialogs.push(dialog.message());await dialog.accept();});
        const reloaded=other.waitForEvent('load');
        await other.getByRole('button',{name:'Log Out',exact:true}).click();
        await expect.poll(()=>dialogs).toContain('Logged out successfully');
        await reloaded;await expect(other).toHaveURL(/\/chats$/);
        await expect.poll(()=>other.evaluate(key=>localStorage.getItem(key),profileKey)).toBeNull();
        await save(page).click();
        await expect(page.getByRole('alert')).toContainText(/profile changed elsewhere/i);
        expect(await page.evaluate(key=>localStorage.getItem(key),profileKey)).toBeNull();
    } finally { await other.close(); }
});

test('cloud Moments never projects the browser-local name or avatar as the hosted self',async({page,request})=>{
    const tokens=await (await request.post(cloud+'/v1/auth/dev-signin',{data:{displayName:'Synthetic hosted self',email:'profile-'+randomUUID()+'@example.test'}})).json();
    expect(tokens.accessToken).toBeTruthy();
    await page.addInitScript(({session,key,row})=>{
        for(const [k,value] of Object.entries({access_token:session.accessToken,access_expires_at:session.accessExpiresAt,
            refresh_token:session.refreshToken,refresh_expires_at:session.refreshExpiresAt,actor_id:session.actorId,account_id:session.accountId})) sessionStorage.setItem('cb.'+k,value);
        localStorage.setItem('chat-buddy-lang',JSON.stringify('en'));
        localStorage.setItem('chat-buddy-onboarding-done','true');
        localStorage.setItem(key,JSON.stringify(row));
    },{session:tokens,key:profileKey,row:{...original(),nickname:'Browser-only synthetic name',avatar:'/avatars/default_robot.png'}});
    await page.goto('/moments');
    await expect(page.getByRole('button',{name:'Refresh cloud moments'})).toBeEnabled();
    await page.getByRole('button',{name:'Share Moment',exact:true}).click();
    const composer=page.getByRole('dialog',{name:'New Moment'});
    await expect(composer.getByText('You',{exact:true})).toBeVisible();
    await expect(composer.getByText('Browser-only synthetic name',{exact:true})).toHaveCount(0);
    await expect(composer.locator('img[src="/avatars/default_robot.png"]')).toHaveCount(0);
    const text='Synthetic hosted profile boundary';
    await composer.locator('textarea').fill(text);
    const posted=page.waitForResponse(res=>res.url()===cloud+'/v1/moments'&&res.request().method()==='POST');
    await composer.getByRole('button',{name:'Post',exact:true}).click();
    const response=await posted;expect(response.status()).toBe(201);
    expect(JSON.stringify(response.request().postDataJSON())).not.toContain('Browser-only synthetic name');
    expect(JSON.stringify(response.request().postDataJSON())).not.toContain('default_robot.png');
    const target=page.locator('[data-moment-card]').filter({hasText:text});
    await expect(target.getByText('You',{exact:true})).toBeVisible();
    await target.getByRole('button',{name:'Comment',exact:true}).click();
    const comments=page.getByRole('dialog',{name:/Comments/i});
    await expect(comments).toBeVisible();
    await expect(comments.locator('img[src="/avatars/default_robot.png"]')).toHaveCount(0);
    await expect(comments.getByText('Browser-only synthetic name',{exact:true})).toHaveCount(0);
    expect((await saved(page)).nickname).toBe('Browser-only synthetic name');
});
