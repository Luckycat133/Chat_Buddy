import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { expectLocalDataReady, MAINTENANCE_LOCK } from './helpers/local-data-readiness.js';
import golden from '../docs/fixtures/portable-preferences-v1.json' with { type:'json' };

// Default production build, real DOM/CSS/native storage and locks. No model
// request, external asset, or hosted account is needed for these preferences.
const THEME='chat-buddy-theme', UI='chat-buddy-lang', AI='chat-buddy-ai-lang';
const LOCK='chat-buddy:presentation-preferences';
const original=()=>({mode:'light',oledEnabled:false,accentColor:'#123456',animationIntensity:'standard',bubbleStyle:'tail',
    chatBackground:'gradient_blue',customBackground:null,retained:{fixture:42}});
test.use({serviceWorkers:'block',locale:'en-US'});
test.beforeEach(async({context})=>{
    await context.route('**/*',route=>/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())?route.continue():route.abort('blockedbyclient'));
});
async function boot(page,theme=original(),ui='en',ai='auto'){
    await page.route('**/r34-preference-fixture',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Preferences fixture</title>'}));
    await page.goto('/r34-preference-fixture');
    await page.evaluate(({theme,ui,ai,THEME,UI,AI})=>{
        localStorage.setItem('chat-buddy-onboarding-done','true');
        localStorage.setItem(THEME,JSON.stringify(theme));
        if(ui===null)localStorage.removeItem(UI);else localStorage.setItem(UI,JSON.stringify(ui));
        if(ai===null)localStorage.removeItem(AI);else localStorage.setItem(AI,JSON.stringify(ai));
    },{theme,ui,ai,THEME,UI,AI});
}
const raw=page=>page.evaluate(({THEME,UI,AI})=>({theme:localStorage.getItem(THEME),ui:localStorage.getItem(UI),ai:localStorage.getItem(AI)}),{THEME,UI,AI});
const saved=async page=>JSON.parse((await raw(page)).theme);
const root=page=>page.locator('html');
const card=page=>page.getByRole('switch',{name:/^Theme:/});
const accent=(page,name='Coral')=>page.getByRole('button',{name,exact:true});
const css=page=>page.evaluate(()=>document.documentElement.style.getPropertyValue('--color-primary'));
const locks=(page,name,pendingOnly=false)=>page.evaluate(async({name,pendingOnly})=>{
    const status=await navigator.locks.query();
    return (pendingOnly?status.pending:status.held.concat(status.pending)).filter(item=>item.name===name).length;
},{name,pendingOnly});
async function settings(page){
    await page.goto('/settings');
    await expect(page.getByRole('heading',{name:'Control Center',exact:true})).toBeVisible();
    await expectLocalDataReady(page);
}
async function importFile(page,record,name='preferences.json'){
    await expectLocalDataReady(page);
    await page.locator('input[type=file][accept=".json"]').setInputFiles({name,mimeType:'application/json',buffer:Buffer.from(JSON.stringify(record))});
    await expect(page.locator('.import-msg-success')).toBeVisible();
}
async function hold(page,name){
    await page.evaluate(name=>new Promise(resolve=>{
        void navigator.locks.request(name,()=>new Promise(release=>{window.__r34Release=release;resolve();}));
    }),name);
}
async function release(page){await page.evaluate(()=>{window.__r34Release?.();delete window.__r34Release;});}
async function exported(page,name){
    const downloaded=page.waitForEvent('download');await page.getByRole('button',{name}).click();
    return JSON.parse(await readFile(await (await downloaded).path(),'utf8'));
}

test('actual portable preferences import updates language, native theme tokens and appearance live without losing original local fields',async({page})=>{
    await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
    await boot(page);await settings(page);
    expect(await css(page)).toBe('#123456');
    await importFile(page,golden);
    await expect(root(page)).toHaveAttribute('lang','zh-CN');
    await expect(page.getByRole('heading',{name:'控制中心',exact:true})).toBeVisible();
    await expect(page.locator('.import-msg-success')).toContainText('已恢复 5 项数据');
    await expect(root(page)).toHaveClass(/\bdark\b/);await expect(root(page)).toHaveClass(/\boled\b/);
    await expect(root(page)).toHaveClass(/\banim-subtle\b/);
    await expect.poll(()=>css(page)).toBe('#123456');
    expect(await saved(page)).toEqual({...original(),mode:'dark',oledEnabled:true,animationIntensity:'subtle'});
    expect(await raw(page)).toMatchObject({ui:'"zh"',ai:'"en"'});
    expect(await exported(page,/^导出跨端偏好:/)).toEqual(golden);
});

test('actual browser system language and color scheme stay separate from explicit UI and AI choices, including portable export',async({page})=>{
    await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
    await boot(page,{...original(),mode:'system',oledEnabled:true},null,null);await settings(page);
    await expect(root(page)).toHaveAttribute('lang','en');await expect(root(page)).toHaveClass(/\bdark\b/);await expect(root(page)).toHaveClass(/\boled\b/);
    expect((await raw(page)).ui).toBeNull();expect((await raw(page)).ai).toBeNull();
    await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
    await expect(root(page)).not.toHaveClass(/\bdark\b/);await expect(root(page)).not.toHaveClass(/\boled\b/);
    expect((await saved(page)).mode).toBe('system');expect((await saved(page)).oledEnabled).toBe(true);
    await page.getByRole('button',{name:'Interface Language',exact:true}).click();
    await expect(root(page)).toHaveAttribute('lang','zh-CN');
    await page.getByRole('button',{name:/^跟随系统语言:/}).click();
    await expect(root(page)).toHaveAttribute('lang','en');expect((await raw(page)).ui).toBe('"__not_set__"');
    await page.getByRole('button',{name:'AI Language: Same as interface',exact:true}).click();
    await expect(page.getByRole('button',{name:'AI Language: English',exact:true})).toBeVisible();
    await page.getByRole('button',{name:'AI Language: English',exact:true}).click();
    await expect(page.getByRole('button',{name:'AI Language: 中文',exact:true})).toBeVisible();
    expect((await raw(page)).ai).toBe('"zh"');
    await expect(card(page)).toHaveAccessibleName('Theme: System');
    await card(page).click();await expect(card(page)).toHaveAccessibleName('Theme: Light');
    await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
    await expect(root(page)).not.toHaveClass(/\bdark\b/);
    await card(page).click();await expect(card(page)).toHaveAccessibleName('Theme: Dark');await expect(root(page)).toHaveClass(/\bdark\b/);
    await card(page).click();await expect(card(page)).toHaveAccessibleName('Theme: System');await expect(root(page)).toHaveClass(/\bdark\b/);
    const data=await exported(page,/^Export portable preferences:/);
    expect(data).toEqual({format:'chat-buddy.preferences',version:1,uiLanguage:'system',aiLanguage:'zh',themeMode:'system',oledEnabled:true,animationIntensity:'standard'});
});

test('actual same-origin native preference lock merges disjoint theme and accent edits from two tabs and refreshes both DOMs',async({page,context})=>{
    await page.emulateMedia({reducedMotion:'reduce'});await boot(page);await settings(page);
    const other=await context.newPage();
    try{
        await other.emulateMedia({reducedMotion:'reduce'});await settings(other);await hold(page,LOCK);
        await card(page).click();await expect.poll(()=>locks(page,LOCK,true)).toBe(1);
        await accent(other).click();await expect.poll(()=>locks(page,LOCK,true)).toBe(2);expect(await saved(page)).toEqual(original());
        await release(page);await expect(card(page)).toHaveAccessibleName('Theme: Dark');
        await expect(card(other)).toHaveAccessibleName('Theme: Dark');await expect(root(page)).toHaveClass(/\bdark\b/);await expect(root(other)).toHaveClass(/\bdark\b/);
        await expect(accent(page)).toHaveAttribute('aria-pressed','true');await expect(accent(other)).toHaveAttribute('aria-pressed','true');
        await expect.poll(()=>css(page)).toBe('#ff7e9d');await expect.poll(()=>css(other)).toBe('#ff7e9d');
        expect(await saved(page)).toEqual({...original(),mode:'dark',accentColor:'#ff7e9d'});
        await other.getByRole('switch',{name:'Animations: Standard',exact:true}).click();
        await expect(root(page)).toHaveClass(/\banim-intense\b/);await expect(root(other)).toHaveClass(/\banim-intense\b/);
        expect(await saved(page)).toEqual({...original(),mode:'dark',accentColor:'#ff7e9d',animationIntensity:'intense'});
    }finally{await release(page);await other.close();}
});

test('actual native quota and backup maintenance refusals leave existing token and mode, then explicit retry commits once',async({page,context})=>{
    await page.emulateMedia({reducedMotion:'reduce'});await boot(page);await settings(page);
    await page.evaluate(key=>{
        const originalSet=Storage.prototype.setItem;
        Storage.prototype.setItem=function(k,v){if(k===key)throw new DOMException('Synthetic quota','QuotaExceededError');return originalSet.call(this,k,v);};
        window.__r34RestoreQuota=()=>{Storage.prototype.setItem=originalSet;};
    },THEME);
    try{
        await accent(page).click();
        await expect(page.getByRole('alert')).toContainText('Could not save the preference');
        await expect(accent(page)).toHaveAttribute('aria-pressed','false');
        expect(await css(page)).toBe('#123456');expect(await saved(page)).toEqual(original());
    }finally{await page.evaluate(()=>window.__r34RestoreQuota());}
    const other=await context.newPage();
    try{
        await settings(other);await hold(other,MAINTENANCE_LOCK);
        await card(page).click();
        await expect(page.getByRole('alert')).toContainText('Another local data operation is in progress');
        await expect(card(page)).toHaveAccessibleName('Theme: Light');expect(await saved(page)).toEqual(original());
        await release(other);await expectLocalDataReady(page);
        await card(page).click();await expect(card(page)).toHaveAccessibleName('Theme: Dark');
        await expect(root(page)).toHaveClass(/\bdark\b/);expect(await saved(page)).toEqual({...original(),mode:'dark'});
        await expect(page.getByRole('alert')).toHaveCount(0);
    }finally{await other.close();}
});

test('actual old Web v1 malformed known preference values project defaults with retained bytes and explicit fixes only',async({page})=>{
    await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});await boot(page);await settings(page);
    const historical={mode:'retired-mode',oledEnabled:'false',accentColor:{opaque:1},animationIntensity:'bad token',
        bubbleStyle:{old:1},customBackground:null,retained:{from:'old'}};
    await importFile(page,{_meta:{app:'Chat Buddy',version:1},[THEME]:historical,[UI]:'retired-language',[AI]:'retired-ai'},'old-presentation.json');
    await expect(root(page)).toHaveAttribute('lang','en');await expect(root(page)).not.toHaveClass(/\bdark\b/);
    await expect(root(page)).toHaveClass(/\banim-standard\b/);await expect(card(page)).toHaveAccessibleName('Theme: System');
    await expect(page.getByRole('switch',{name:'Bubble Style: Rounded',exact:true})).toBeVisible();
    await expect(page.getByText(/Some saved preferences are unavailable or use older values/)).toHaveCount(2);
    expect(await css(page)).toBe('');expect(await saved(page)).toEqual(historical);
    expect(await raw(page)).toMatchObject({ui:'"retired-language"',ai:'"retired-ai"'});
    await accent(page).click();await expect(accent(page)).toHaveAttribute('aria-pressed','true');
    expect(await saved(page)).toEqual({...historical,accentColor:'#ff7e9d'});
    await card(page).click();await expect(card(page)).toHaveAccessibleName('Theme: Light');
    expect(await saved(page)).toEqual({...historical,mode:'light',accentColor:'#ff7e9d'});
    await page.getByRole('button',{name:'Interface Language',exact:true}).click();
    await expect(root(page)).toHaveAttribute('lang','zh-CN');expect((await raw(page)).ui).toBe('"zh"');
    expect((await raw(page)).ai).toBe('"retired-ai"');
});

test('actual clear in another tab removes presentation keys and resets already-mounted DOM without recreating defaults',async({page,context})=>{
    await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
    await boot(page,{...original(),mode:'dark',oledEnabled:true,animationIntensity:'intense'});await settings(page);
    await expect(root(page)).toHaveClass(/\bdark\b/);await expect(root(page)).toHaveClass(/\boled\b/);
    const other=await context.newPage();
    try{
        await settings(other);const dialogs=[];other.on('dialog',async event=>{dialogs.push(event.message());await event.accept();});
        const load=other.waitForEvent('load');await other.getByRole('button',{name:'Log Out',exact:true}).click();
        await expect.poll(()=>dialogs).toContain('Logged out successfully');await load;
        await expect.poll(()=>raw(page)).toEqual({theme:null,ui:null,ai:null});
        await expect(root(page)).not.toHaveClass(/\bdark\b/);await expect(root(page)).not.toHaveClass(/\boled\b/);
        await expect(root(page)).toHaveClass(/\banim-standard\b/);await expect.poll(()=>css(page)).toBe('');
        await expect(card(page)).toHaveAccessibleName('Theme: System');
        expect(await raw(page)).toEqual({theme:null,ui:null,ai:null});
    }finally{await other.close();}
});
