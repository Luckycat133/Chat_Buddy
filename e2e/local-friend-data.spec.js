import { test, expect } from '@playwright/test';
import { expectLocalDataReady, MAINTENANCE_LOCK } from './helpers/local-data-readiness.js';

// Run against a real default (not hosted) production web build. All browser
// state, images and data are synthetic and the network stays on loopback.
const KEY = 'chat-buddy-friend-data';
const LOCK = 'chat-buddy:local-friend-data';
const alpha = { id: 'r32-alpha', name: '甲组', name_en: 'Alpha group', color: '#FF6B9D', icon: '🌸', legacy: 42 };
const beta = { id: 'r32-beta', name: '乙组', name_en: 'Beta group', color: '#4ECDC4', icon: '📚' };
const original = () => ({ groups: [alpha, beta], friendMeta: {
    'ai-1': { groupId: alpha.id, remark: 'Old local note', starred: false, legacy: { keep: 1 } },
    'ai-2': { groupId: beta.id, remark: 'Other local note', pinned: true },
}, interactions: { 'ai-1': [{ type: 'CHATTED', timestamp: '2025-01-01T00:00:00.000Z', legacy: 7 }] }, historical: { unchanged: true } });
test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ context }) => {
    await context.route('**/*', route => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())
        ? route.continue() : route.abort('blockedbyclient'));
});
async function boot(page, record=original()) {
    await page.route('**/r32-friend-fixture', route => route.fulfill({contentType:'text/html',body:'<!doctype html><title>Local friends fixture</title>'}));
    await page.goto('/r32-friend-fixture');
    await page.evaluate(({ key, record }) => {
        localStorage.setItem('chat-buddy-lang',JSON.stringify('en'));
        localStorage.setItem('chat-buddy-onboarding-done','true');
        localStorage.setItem(key,JSON.stringify(record));
    },{key:KEY,record});
}
const raw = page => page.evaluate(key => localStorage.getItem(key),KEY);
const saved = async page => JSON.parse(await raw(page));
const groupRow = (page,id) => page.locator(`[data-friend-group-id="${id}"]`);
const formName = page => page.getByLabel('Group Name (Chinese)',{exact:true});
const formEnglish = page => page.getByLabel('Group Name (English)',{exact:true});
const saveGroup = page => page.getByRole('button',{name:'Save',exact:true});
const friendCard = (page,remark) => page.getByRole('button',{name:new RegExp('View profile: '+remark,'i')});
const detail = page => page.getByRole('dialog',{name:'Friend Detail'});
const filter = (page,name) => page.getByRole('button',{name:new RegExp(name)});
const lockCount = (page,name,pendingOnly=false) => page.evaluate(async ({name,pendingOnly})=>{
    const state=await navigator.locks.query();
    return (pendingOnly ? state.pending : state.held.concat(state.pending)).filter(lock=>lock.name===name).length;
},{name,pendingOnly});
async function ready(page) {
    await expect.poll(async()=>{
        if(await lockCount(page,MAINTENANCE_LOCK)) return 1;
        await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
        return lockCount(page,MAINTENANCE_LOCK);
    }).toBe(0);
}
async function groups(page) {
    await page.goto('/friends/groups');
    await expect(page.getByRole('heading',{name:'Friend Groups',exact:true})).toBeVisible();
    await ready(page);
}
async function friends(page) {
    await page.goto('/friends');
    await expect(page.getByRole('heading',{name:'Friends',exact:true})).toBeVisible();
    await expect(friendCard(page,'Old local note')).toBeVisible();
    await ready(page);
}
async function edit(page,id=alpha.id) {
    await groupRow(page,id).getByRole('button',{name:/Edit Group/}).click();
    await expect(formName(page)).toBeVisible();
}
async function hold(page,name) {
    await page.evaluate(name=>new Promise(resolve=>{
        void navigator.locks.request(name,()=>new Promise(release=>{window.__r32FriendRelease=release;resolve();}));
    }),name);
}
async function release(page) {
    await page.evaluate(()=>{window.__r32FriendRelease?.();delete window.__r32FriendRelease;});
}
const cancelGroup = page => page.getByRole('button',{name:'Cancel',exact:true});

test('local actual friend detail saves explicit remarks, not blur or close, and moves and stars one friend without overwriting other data',async({page})=>{
    await boot(page);await friends(page);
    await friendCard(page,'Old local note').click();let modal=detail(page);
    await expect(modal).toBeVisible();
    const remark=()=>modal.getByLabel('Remark',{exact:true});
    await remark().fill('Discarded local note');
    await modal.getByRole('heading',{name:'Friend Detail'}).click();
    expect(await saved(page)).toEqual(original());
    await modal.getByRole('button',{name:'Close',exact:true}).click();
    await friendCard(page,'Old local note').click();modal=detail(page);
    await expect(remark()).toHaveValue('Old local note');
    await remark().fill('Saved local note');
    await modal.getByRole('button',{name:'Save remark',exact:true}).click();
    await expect(modal.getByRole('heading',{name:'Saved local note',exact:true})).toBeVisible();
    expect((await saved(page)).friendMeta['ai-1'].remark).toBe('Saved local note');
    await modal.getByRole('button',{name:'Star',exact:true}).click();
    await expect(modal.getByRole('button',{name:'Unstar',exact:true})).toHaveAttribute('aria-pressed','true');
    await modal.getByRole('button',{name:'Move to Group',exact:true}).click();
    await expect(modal.getByRole('button',{name:'Move to Group',exact:true})).toHaveAttribute('aria-expanded','true');
    await modal.getByRole('button',{name:/Beta group/}).click();
    await expect(modal.getByRole('button',{name:'Move to Group',exact:true})).toContainText('Beta group');
    const expected=original();expected.friendMeta['ai-1']={...expected.friendMeta['ai-1'],remark:'Saved local note',starred:true,groupId:beta.id};
    expect(await saved(page)).toEqual(expected);
    await modal.getByRole('button',{name:'Close',exact:true}).click();
    await page.reload();
    await expect(friendCard(page,'Saved local note')).toBeVisible();
    await filter(page,'Starred').click();await expect(friendCard(page,'Saved local note')).toBeVisible();
    await expect(friendCard(page,'Other local note')).toHaveCount(0);
    expect(await saved(page)).toEqual(expected);
});

test('local group form retains its draft through native quota and maintenance rejection, and only an explicit retry creates one group',async({page,context})=>{
    await boot(page);await groups(page);
    await page.getByRole('button',{name:'Add Group',exact:true}).click();
    await formName(page).fill('新组');await formEnglish(page).fill('New group');
    await page.evaluate(key=>{
        const original=Storage.prototype.setItem;
        Storage.prototype.setItem=function(k,v){if(k===key)throw new DOMException('Synthetic quota','QuotaExceededError');return original.call(this,k,v);};
        window.__restoreR32Quota=()=>{Storage.prototype.setItem=original;};
    },KEY);
    try {
        await saveGroup(page).click();
        await expect(page.getByRole('alert')).toContainText('Could not save local friend data');
        await expect(formEnglish(page)).toHaveValue('New group');expect(await saved(page)).toEqual(original());
    } finally { await page.evaluate(()=>window.__restoreR32Quota()); }
    const other=await context.newPage();
    try {
        await groups(other);await hold(other,MAINTENANCE_LOCK);
        await saveGroup(page).click();
        await expect(page.getByRole('alert')).toContainText('Another local data operation is in progress');
        await expect(formEnglish(page)).toHaveValue('New group');expect(await saved(page)).toEqual(original());
        await release(other);await ready(page);
        await saveGroup(page).click();
        await expect(formEnglish(page)).toHaveCount(0);
        const result=await saved(page);
        expect(result.groups).toHaveLength(3);
        expect(result.groups.slice(0,2)).toEqual(original().groups);
        expect(result.groups[2]).toMatchObject({name:'新组',name_en:'New group'});
        expect(new Set(result.groups.map(g=>g.id)).size).toBe(3);
        expect({...result,groups:result.groups.slice(0,2)}).toEqual(original());
        await expect(other.getByText('New group',{exact:true})).toBeVisible();
    } finally { await other.close(); }
});

test('local real cross-tab Web Locks merge disjoint group drafts and report same-field conflicts without losing the losing form',async({page,context})=>{
    await boot(page);await groups(page);
    const other=await context.newPage();
    try {
        await groups(other);await edit(page);await edit(other);
        await formEnglish(page).fill('Winning name');
        await other.getByRole('button',{name:'#DDA0DD',exact:true}).click();
        await hold(page,LOCK);
        await saveGroup(page).click();await saveGroup(other).click();
        await expect.poll(()=>lockCount(page,LOCK,true)).toBe(2);
        expect(await saved(page)).toEqual(original());
        await release(page);
        await expect(formName(page)).toHaveCount(0);await expect(formName(other)).toHaveCount(0);
        expect((await saved(page)).groups[0]).toEqual({...alpha,name_en:'Winning name',color:'#DDA0DD'});
        await expect(groupRow(other,alpha.id)).toContainText('Winning name');

        await edit(page);await edit(other);await formEnglish(page).fill('First edit');await formEnglish(other).fill('Losing edit');
        await saveGroup(page).click();await expect(formName(page)).toHaveCount(0);
        await saveGroup(other).click();
        await expect(other.getByRole('alert')).toContainText('Friend data changed elsewhere');
        await expect(formEnglish(other)).toHaveValue('Losing edit');
        expect((await saved(other)).groups[0]).toEqual({...alpha,name_en:'First edit',color:'#DDA0DD'});
        await other.getByRole('button',{name:'Reload latest friend data (discard draft)'}).click();
        await expect(formEnglish(other)).toHaveValue('First edit');
    } finally { await release(page);await other.close(); }
});

test('local deletion atomically unassigns only current members and a second tab leaves a vanished group filter',async({page,context})=>{
    await boot(page);await friends(page);
    await filter(page,'Alpha group').click();
    await expect(filter(page,'Alpha group')).toHaveAttribute('aria-pressed','true');
    await expect(friendCard(page,'Other local note')).toHaveCount(0);
    const other=await context.newPage();
    try {
        await groups(other);
        other.once('dialog',dialog=>dialog.accept());
        await groupRow(other,alpha.id).getByRole('button',{name:/Delete Group/}).click();
        await expect(groupRow(other,alpha.id)).toHaveCount(0);
        await expect(filter(page,'Alpha group')).toHaveCount(0);
        await expect(filter(page,'^All')).toHaveAttribute('aria-pressed','true');
        await expect(friendCard(page,'Old local note')).toBeVisible();
        await expect(friendCard(page,'Other local note')).toBeVisible();
        const expected=original();expected.groups=[beta];expected.friendMeta['ai-1'].groupId=null;
        expect(await saved(page)).toEqual(expected);
        await friendCard(page,'Old local note').click();
        await expect(detail(page).getByRole('button',{name:'Move to Group'})).toContainText('Ungrouped');
    } finally { await other.close(); }
});

test('local cancel physically removes a queued native mutation before the lock holder releases',async({page,context})=>{
    await boot(page);await groups(page);await edit(page);await formEnglish(page).fill('Expired draft');
    const other=await context.newPage();
    try {
        await groups(other);await hold(other,LOCK);await saveGroup(page).click();
        await expect.poll(()=>lockCount(page,LOCK,true)).toBe(1);
        await cancelGroup(page).click();await expect(formEnglish(page)).toHaveCount(0);
        await expect.poll(()=>lockCount(page,LOCK,true)).toBe(0);
        expect(await lockCount(page,LOCK)).toBe(1);expect(await saved(page)).toEqual(original());
        await release(other);await expect.poll(()=>lockCount(page,LOCK)).toBe(0);
        expect(await saved(page)).toEqual(original());

        await edit(page);await formEnglish(page).fill('Later explicit');await saveGroup(page).click();
        await expect(formEnglish(page)).toHaveCount(0);
        expect((await saved(page)).groups[0].name_en).toBe('Later explicit');
    } finally { await other.close(); }
});

test('local actual old backup restoration fences an open group edit; clear cannot resurrect a stale new group',async({page,context})=>{
    await boot(page);await groups(page);await edit(page);await formEnglish(page).fill('Old draft');
    const other=await context.newPage();
    try {
        await other.goto('/settings');await expectLocalDataReady(other);
        const replacement={groups:[],friendMeta:{'ai-1':{remark:'Restored note',legacy:8}},interactions:{},historical:{from:'archive'}};
        await other.locator('input[type=file][accept=".json"]').setInputFiles({name:'local-friends-v1.json',mimeType:'application/json',
            buffer:Buffer.from(JSON.stringify({_meta:{app:'Chat Buddy',version:1},[KEY]:replacement}))});
        await expect(other.locator('.import-msg-success')).toBeVisible();
        await expect(groupRow(page,alpha.id)).toHaveCount(0);expect(await saved(page)).toEqual(replacement);
        await saveGroup(page).click();await expect(page.getByRole('alert')).toContainText('Friend data changed elsewhere');
        await expect(formEnglish(page)).toHaveValue('Old draft');expect(await saved(page)).toEqual(replacement);
        await page.getByRole('button',{name:'Reload latest friend data (discard draft)'}).click();
        await expect(formEnglish(page)).toHaveCount(0);
        await page.getByRole('button',{name:'Add Group',exact:true}).first().click();
        await formName(page).fill('旧草稿');await formEnglish(page).fill('Stale new group');
        await expectLocalDataReady(other);
        const dialogs=[];other.on('dialog',async dialog=>{dialogs.push(dialog.message());await dialog.accept();});
        const reloaded=other.waitForEvent('load');
        await other.getByRole('button',{name:'Log Out',exact:true}).click();
        await expect.poll(()=>dialogs).toContain('Logged out successfully');
        await reloaded;await expect(other).toHaveURL(/\/chats$/);
        await expect.poll(()=>raw(page)).toBeNull();
        await saveGroup(page).click();await expect(page.getByRole('alert')).toContainText('Friend data changed elsewhere');
        expect(await raw(page)).toBeNull();await expect(formEnglish(page)).toHaveValue('Stale new group');
    } finally { await other.close(); }
});
