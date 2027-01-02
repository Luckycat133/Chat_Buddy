import { test, expect } from '@playwright/test';

test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ context, page }) => {
    await context.route('**/*', route => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(route.request().url())
        ? route.continue() : route.abort('blockedbyclient'));
    await page.route('**/r35-keyboard-fixture', route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Keyboard fixture</title>'}));
    await page.goto('/r35-keyboard-fixture');
    await page.evaluate(()=>{
        localStorage.setItem('chat-buddy-lang','"en"');
        localStorage.setItem('chat-buddy-onboarding-done','true');
        const ts=new Date().toISOString();
        const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=';
        localStorage.setItem('chat-buddy-chats',JSON.stringify([
            {id:'r35-direct',name:'Keyboard direct',participants:['user-me','ai-1'],messages:[{id:'r35-image',senderId:'ai-1',content:'[IMG:'+png+']',timestamp:ts}],createdAt:ts,updatedAt:ts},
            {id:'r35-group',name:'Keyboard group',participants:['user-me','ai-1','ai-2'],messages:[],createdAt:ts,updatedAt:ts},
        ]));

        localStorage.setItem('chat-buddy-moments',JSON.stringify({posts:[{id:'r35-moment',authorId:'ai-1',content:'Synthetic keyboard moment',images:[],video:null,
            createdAt:new Date().toISOString(),likes:[],comments:[],reactions:{},shareCount:0,shares:[]}],lastAIPostTime:{},draft:null,lastStoryEventDate:null}));
    });
});
const modal=(page,name)=>page.getByRole('dialog',{name,exact:true});
const focusedInside=dialog=>dialog.evaluate(el=>el.contains(document.activeElement));
const overflow=page=>page.evaluate(()=>document.body.style.overflow);

// Real browser focus order, Escape and focus restoration are not inferred
// from a simulated DOM's layout. None of these cases send a chat/model call.
test('modal keyboard owns navigation while Model Switcher is open, then restores its opener',async({page})=>{
    await page.goto('/settings');
    const opener=page.getByRole('button',{name:/^Model Switcher:/});
    const before=await overflow(page);await opener.click();
    const sheet=modal(page,'Model Switcher');await expect(sheet).toBeVisible();
    await expect.poll(()=>focusedInside(sheet)).toBeTruthy();
    await page.keyboard.press('Control+3');
    await expect(page).toHaveURL(/\/settings$/);await expect(sheet).toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(modal(page,'Search Messages')).toHaveCount(0);
    await expect.poll(()=>overflow(page)).toBe('hidden');
    await page.keyboard.press('Escape');await expect(sheet).toHaveCount(0);await expect(opener).toBeFocused();
    await expect.poll(()=>overflow(page)).toBe(before);
    await page.keyboard.press('Control+3');await expect(page).toHaveURL(/\/friends$/);
});

test('Knowledge Base wraps native forward and backward Tab, recovers outside focus and restores the opener',async({page})=>{
    await page.goto('/settings');const opener=page.getByRole('button',{name:/^Knowledge Base:/});
    await opener.click();const sheet=modal(page,'Knowledge Base');await expect(sheet).toBeVisible();
    const close=sheet.getByRole('button',{name:'Close',exact:true});const upload=sheet.getByRole('button',{name:'Upload Document',exact:true});
    await expect(upload).toBeEnabled();await expect(close).toBeFocused();
    // With an empty knowledge base, Upload Document is the final tab stop.
    await page.keyboard.press('Shift+Tab');await expect(upload).toBeFocused();
    await page.keyboard.press('Tab');await expect(close).toBeFocused();
    await opener.focus();await expect.poll(()=>focusedInside(sheet)).toBeTruthy();
    await page.keyboard.press('Escape');await expect(sheet).toHaveCount(0);await expect(opener).toBeFocused();
});

test('nested avatar upload closes only its own dialog and returns focus through both openers',async({page})=>{
    await page.goto('/profile/edit');const opener=page.getByRole('button',{name:'Avatar',exact:true});
    const before=await overflow(page);await opener.click();const selector=modal(page,'Select Avatar');await expect(selector).toBeVisible();
    const crop=selector.getByRole('button',{name:'Crop Avatar',exact:true});await crop.click();
    const upload=modal(page,'Upload Photo');await expect(upload).toBeVisible();await expect.poll(()=>focusedInside(upload)).toBeTruthy();
    await page.keyboard.down('Escape');await expect(upload).toHaveCount(0);await expect(selector).toBeVisible();await expect(crop).toBeFocused();
    // Holding Escape must not dismiss the resumed selector.
    await page.keyboard.down('Escape');await page.keyboard.up('Escape');await expect(selector).toBeVisible();
    await expect.poll(()=>overflow(page)).toBe('hidden');
    await page.keyboard.press('Escape');await expect(selector).toHaveCount(0);await expect(opener).toBeFocused();await expect.poll(()=>overflow(page)).toBe(before);
});

test('global search focuses its input, ignores an IME Escape and restores the keyboard opener',async({page})=>{
    await page.goto('/settings');const opener=page.getByRole('button',{name:/^Knowledge Base:/});await opener.focus();
    await page.keyboard.press('Control+k');const sheet=modal(page,'Search Messages');await expect(sheet).toBeVisible();
    const input=sheet.getByPlaceholder('Search messages...');await expect(input).toBeFocused();await input.fill('Synthetic query');
    await input.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true,cancelable:true})));
    await expect(sheet).toBeVisible();await expect(input).toHaveValue('Synthetic query');
    await page.keyboard.press('Escape');await expect(sheet).toHaveCount(0);await expect(opener).toBeFocused();
    await page.keyboard.press('Control+/');const help=modal(page,'Keyboard Shortcuts');await expect(help).toBeVisible();
    await page.keyboard.press('Escape');await expect(help).toHaveCount(0);await expect(opener).toBeFocused();
});

test('custom agent editor keeps the deliberate name focus and existing cancel semantics',async({page})=>{
    await page.goto('/agents');const opener=page.getByRole('button',{name:'Create',exact:true});await expect(opener).toBeEnabled();await opener.click();
    const editor=modal(page,'Create Custom Agent');await expect(editor).toBeVisible();const name=editor.getByRole('textbox',{name:'Name *',exact:true});await expect(name).toBeFocused();
    await name.fill('Unsaved synthetic name');await page.keyboard.press('Escape');await expect(editor).toHaveCount(0);await expect(opener).toBeFocused();
    await opener.click();await expect(editor.getByRole('textbox',{name:'Name *',exact:true})).toHaveValue('');
    await editor.getByRole('button',{name:'Cancel',exact:true}).click();await expect(editor).toHaveCount(0);
});

test('local Moments composer and repost sheet admit keyboard focus without dispatching a share',async({page})=>{
    await page.goto('/moments');const opener=page.getByRole('button',{name:'Share Moment',exact:true});await opener.click();
    const composer=modal(page,'New Moment');await expect(composer).toBeVisible();await expect(composer.locator('textarea')).toBeFocused();
    await page.keyboard.press('Escape');await expect(composer).toHaveCount(0);await expect(opener).toBeFocused();
    const moment=page.locator('[data-moment-card]').filter({hasText:'Synthetic keyboard moment'});await expect(moment).toBeVisible();
    const share=moment.getByRole('button',{name:'Share to Chat',exact:true});await share.click();
    const sheet=modal(page,'More ways to share');await expect(sheet).toBeVisible();await expect.poll(()=>focusedInside(sheet)).toBeTruthy();
    await sheet.locator('textarea').fill('Unsent');await page.keyboard.press('Escape');await expect(sheet).toHaveCount(0);await expect(share).toBeFocused();
    const rows=await page.evaluate(()=>JSON.parse(localStorage.getItem('chat-buddy-moments')).posts);
    expect(rows.find(row=>row.id==='r35-moment').shareCount).toBe(0);expect(rows.some(row=>row.content==='Unsent')).toBe(false);
});


test('the remaining blocking Settings panels have native modal ownership and restore connected openers',async({page})=>{
    await page.goto('/settings');
    for(const name of ['Daily Tasks','Knowledge Graph','Learning Report']){
        const opener=page.getByRole('button',{name:new RegExp('^'+name)});await opener.click();
        const panel=modal(page,name);await expect(panel).toBeVisible();await expect.poll(()=>focusedInside(panel)).toBeTruthy();
        await page.keyboard.press('Control+3');await expect(page).toHaveURL(/\/settings$/);await expect(panel).toBeVisible();
        await page.keyboard.press('Escape');await expect(panel).toHaveCount(0);await expect(opener).toBeFocused();
    }
});

test('group announcement, poll and add-member editors admit real keyboard opening and closing without mutating the group',async({page})=>{
    await page.goto('/chat/r35-group/details');
    const group=()=>page.evaluate(async()=>{
        const db=await new Promise((resolve,reject)=>{const req=indexedDB.open('chat-buddy-main',1);req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
        try{return await new Promise((resolve,reject)=>{const tx=db.transaction('kv','readonly');const req=tx.objectStore('kv').get('chat-buddy-chats');req.onsuccess=()=>{const value=req.result?.value?.find(row=>row.id==='r35-group');resolve(value&&{participants:value.participants,announcement:value.announcement??null,messages:value.messages});};req.onerror=()=>reject(req.error);});}finally{db.close();}
    });
    // The group route renders only after its fixture history has hydrated.
    await expect(page.getByRole('button',{name:'Group Announcement',exact:true})).toBeVisible();
    await expect.poll(group).toMatchObject({participants:['user-me','ai-1','ai-2'],announcement:null,messages:[]});
    const original=await group();
    for(const [openName,panelName] of [['Group Announcement','Group Announcement'],['Group Poll','Create Poll'],['Add Members','Add Members']]){
        const opener=page.getByRole('button',{name:openName,exact:true});await expect(opener).toBeVisible();await opener.focus();await page.keyboard.press('Enter');
        const panel=modal(page,panelName);await expect(panel).toBeVisible();await expect.poll(()=>focusedInside(panel)).toBeTruthy();
        if(openName==='Group Announcement')await expect(panel.locator('textarea')).toBeFocused();
        await page.keyboard.press('Escape');await expect(panel).toHaveCount(0);await expect(opener).toBeFocused();
    }
    expect(await group()).toEqual(original);
});

test('real inline image keyboard activation, lightbox Escape and native download control focus return',async({page})=>{
    await page.goto('/chat/r35-direct');
    const row=page.locator('[data-message-id="r35-image"]');const opener=row.getByRole('button',{name:'Image',exact:true});
    await expect(opener).toBeVisible();await expect.poll(()=>opener.locator('img').evaluate(img=>img.naturalWidth)).toBeGreaterThan(0);
    await opener.focus();await page.keyboard.press('Enter');const lightbox=modal(page,'Image');await expect(lightbox).toBeVisible();
    const close=lightbox.getByRole('button',{name:'Close',exact:true});const download=lightbox.getByRole('button',{name:'Download',exact:true});
    await expect(close).toBeFocused();await page.keyboard.press('Shift+Tab');await expect(download).toBeFocused();
    await page.keyboard.press('Escape');await expect(lightbox).toHaveCount(0);await expect(opener).toBeFocused();
});

test('local games use the shared keyboard owner when the quiz replaces its focused category control',async({page})=>{
    await page.goto('/chat/r35-direct');
    const composer=page.locator('form').filter({has:page.getByRole('textbox',{name:'Type a message...'})});
    await composer.getByRole('button',{name:'more',exact:true}).click();
    const game=page.getByRole('button',{name:'Game',exact:true});await expect(game).toBeVisible();await game.click();
    const selector=modal(page,'Pick a Game');await expect(selector).toBeVisible();await expect.poll(()=>focusedInside(selector)).toBeTruthy();
    await selector.getByRole('button',{name:/Trivia Quiz/}).click();
    const quiz=modal(page,'Trivia Quiz');await expect(quiz).toBeVisible();await expect.poll(()=>focusedInside(quiz)).toBeTruthy();
    await quiz.getByRole('button',{name:/General Knowledge/}).click();await expect.poll(()=>focusedInside(quiz)).toBeTruthy();
    await page.keyboard.press('Escape');await expect(quiz).toHaveCount(0);await expect(page).toHaveURL(/\/chat\/r35-direct$/);
    // The existing composer menu deliberately stays mounted under a game.
    // Reopen from that connected opener instead of toggling the menu closed.
    await expect(game).toBeVisible();await expect(game).toBeFocused();await game.click();
    await selector.getByRole('button',{name:/Number Guess/}).click();
    const guess=modal(page,'Number Guess');await expect(guess).toBeVisible();await expect.poll(()=>focusedInside(guess)).toBeTruthy();
    await page.keyboard.press('Escape');await expect(guess).toHaveCount(0);await expect(page).toHaveURL(/\/chat\/r35-direct$/);await expect(game).toBeFocused();
});
