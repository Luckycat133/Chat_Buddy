import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StickerProvider, useSticker } from './StickerContext';
import StickerPicker from '../components/StickerPicker';
import { LanguageProvider } from './LanguageContext';
import { clearAllAppData, importData } from '../config/backupStorage';
import { withLocalBackupOperation } from '../config/localBackupStore';
import { STICKER_PACKS, AI_STICKERS, getPackStickers, findSticker } from '../data/stickers';

const key = 'chat-buddy-stickers';
const emotion = { packId:'emotions', stickerId:'e1', emoji:'😊' };
const ai = { packId:'ai', stickerId:'miku_sing', emoji:'🎤' };
const original = () => ({ favorites:[{packId:'ai',stickerId:'miku_sing',legacy:42}],
    recentlyUsed:[{ ...emotion, historical:'keep' }], retained:{fixture:1} });
const read = () => JSON.parse(localStorage.getItem(key));
const hook = () => renderHook(useSticker,{wrapper:StickerProvider});
const call = async fn => { let value; await act(async()=>{value=await fn();});return value; };
const picker = props => render(<LanguageProvider><StickerProvider><StickerPicker aiId="ai-miku" {...props}/></StickerProvider></LanguageProvider>);
const glyph = text => screen.getAllByRole('button').find(button=>button.closest('.grid') && button.textContent.trim()===text);
beforeEach(()=>{localStorage.clear();localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem(key,JSON.stringify(original()));});
afterEach(()=>{localStorage.clear();vi.restoreAllMocks();});

describe('R33 local sticker identity, receipts and retention',()=>{
    it('resolves old AI favorites in the same existing persisted pack shape',()=>{
        const {result}=hook();
        expect(result.current.getFavorites()).toEqual([expect.objectContaining({...ai,id:ai.stickerId})]);
        expect(read()).toEqual(original());
    });
    it('reusing a recent sticker through the real picker keeps the stable id and retains unknown fields',async()=>{
        const onSelect=vi.fn(()=>({success:true}));
        picker({onSelect});
        fireEvent.click(glyph('😊'));
        await waitFor(()=>expect(onSelect).toHaveBeenCalledWith('😊'));
        await waitFor(()=>expect(read().recentlyUsed).toEqual([{...emotion,historical:'keep'}]));
        expect(read().retained).toEqual(original().retained);
    });
    it('a rejected send does not record a recent sticker or close the picker',async()=>{
        localStorage.setItem(key,JSON.stringify({...original(),recentlyUsed:[{packId:'actions',stickerId:'a1',emoji:'👋'},emotion]}));
        const before=read();const onSelect=vi.fn(()=>({success:false,error:'ai_busy'})),onClose=vi.fn();
        picker({onSelect,onClose});
        fireEvent.click(glyph('😊'));
        await waitFor(()=>expect(onSelect).toHaveBeenCalledWith('😊'));
        await waitFor(()=>expect(read()).toEqual(before));
        expect(onClose).not.toHaveBeenCalled();
    });
    it('never reinterprets a damaged explicit identity, and only recovers a uniquely identifiable old missing-id record',()=>{
        const data={...original(),recentlyUsed:[
            {packId:'emotions',emoji:'😊',legacy:1},
            {packId:'ai',emoji:'💙',legacy:'ambiguous'},
            {packId:'emotions',stickerId:'gone',emoji:'😊'},
            {packId:'actions',stickerId:'a1',emoji:'wrong'},
        ]};
        localStorage.setItem(key,JSON.stringify(data));const {result}=hook();
        expect(result.current.getRecentlyUsed()).toEqual([
            expect.objectContaining({...emotion,id:'e1'}),
            expect.objectContaining({packId:'actions',stickerId:'a1',id:'a1',emoji:'👋'}),
        ]);
        expect(read()).toEqual(data);
    });
    it('two independent providers preserve and refresh disjoint favorites and recents',async()=>{
        const a=hook(),b=hook();
        await call(()=>a.result.current.addFavorite('actions','a1'));
        await call(()=>b.result.current.addRecentlyUsed('ai','miku_sing','🎤'));
        expect(read().favorites).toEqual([...original().favorites,{packId:'actions',stickerId:'a1'}]);
        expect(read().recentlyUsed).toEqual([ai,...original().recentlyUsed]);
        expect(a.result.current.getRecentlyUsed()[0]).toMatchObject(ai);
        expect(b.result.current.isFavorite('actions','a1')).toBe(true);
    });
    it('guarded preferences reject a maintenance conflict rather than write through it',async()=>{
        let release;const hold=withLocalBackupOperation(()=>new Promise(resolve=>{release=resolve;}));
        const {result}=hook();
        try {
            expect(await call(()=>result.current.addFavorite('actions','a1'))).toMatchObject({ok:false,error:'local_data_busy'});
            expect(read()).toEqual(original());
        } finally {release();await hold;}
        expect(await call(()=>result.current.addFavorite('actions','a1'))).toMatchObject({ok:true});
        expect(read().favorites).toHaveLength(2);
    });
    it('a quota failure returns an explicit false receipt and does not change the displayed favorite',async()=>{
        const {result}=hook();const spy=vi.spyOn(localStorage,'setItem').mockImplementation(()=>{throw new Error('quota');});
        expect(await call(()=>result.current.addFavorite('actions','a1'))).toMatchObject({ok:false,error:'sticker_storage_failed'});
        expect(result.current.isFavorite('actions','a1')).toBe(false);expect(read()).toEqual(original());spy.mockRestore();
    });
    it('projects safely from malformed historical arrays and preserves their bytes until intentional valid edits',()=>{
        const data={favorites:[null,{packId:'emotions',stickerId:'e1'},{packId:'emotions',stickerId:'e1'}],recentlyUsed:{opaque:'old'},retained:1};
        localStorage.setItem(key,JSON.stringify(data));const {result}=hook();
        expect(result.current.getFavorites()).toHaveLength(1);
        expect(result.current.getRecentlyUsed()).toEqual([]);
        expect(read()).toEqual(data);
    });
    it('refuses to overwrite an unreadable root when asked to favorite a catalog item',async()=>{
        localStorage.setItem(key,'not valid json');const {result}=hook();
        expect(await call(()=>result.current.addFavorite('actions','a1'))).toMatchObject({ok:false,error:'sticker_read_failed'});
        expect(localStorage.getItem(key)).toBe('not valid json');
    });
    it('refreshes after actual local v1 import without silently recreating old favorites',async()=>{
        const {result}=hook(),replacement={favorites:[],recentlyUsed:[ai],retained:2};
        await call(()=>importData(new File([JSON.stringify({_meta:{app:'Chat Buddy',version:1},[key]:replacement})],'stickers.json')));
        expect(result.current.getFavorites()).toEqual([]);
        expect(result.current.getRecentlyUsed()[0]).toMatchObject(ai);
        expect(read()).toEqual(replacement);
    });
    it('a partial browser clear still clears available raw sticker data and the old visible view',async()=>{
        const {result}=hook();
        await call(()=>expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete'));
        expect(localStorage.getItem(key)).toBeNull();
        expect(result.current.getFavorites()).toEqual([]);
        expect(result.current.getRecentlyUsed()).toEqual([]);
    });
    it('recovers only the provable missing id on explicit reuse, keeps opaque rows and the original extension fields',async()=>{
        const missing={packId:'emotions',emoji:'😊',legacy:'missing-id'};
        const ambiguous={packId:'ai',emoji:'💙',legacy:'ambiguous'};
        const unknown={packId:'actions',stickerId:'old-unknown',emoji:'👋',legacy:3};
        localStorage.setItem(key,JSON.stringify({...original(),recentlyUsed:[missing,ambiguous,unknown]}));
        const {result}=hook();
        expect((await call(()=>result.current.addRecentlyUsed('emotions','e1','wrong'))).ok).toBe(true);
        expect(read().recentlyUsed).toEqual([{...missing,stickerId:'e1'},ambiguous,unknown]);
        expect(result.current.hasRetainedIssues).toBe(true);
        expect((await call(()=>result.current.addFavorite('ai','missing'))).ok).toBe(false);
        expect(read().favorites).toEqual(original().favorites);
    });
    it('keeps common and AI identities distinct even for visually identical emoji',()=>{
        const keys=[...STICKER_PACKS.flatMap(pack=>getPackStickers(pack.id)),...getPackStickers('ai')];
        expect(keys).toHaveLength(STICKER_PACKS.reduce((n,p)=>n+p.stickers.length,0)+Object.values(AI_STICKERS).flat().length);
        expect(new Set(keys.map(row=>JSON.stringify([row.packId,row.stickerId]))).size).toBe(keys.length);
        expect(findSticker('ai','miku_heart').emoji).toBe(findSticker('ai','rem_heart').emoji);
        expect(findSticker('ai','miku_heart').stickerId).not.toBe(findSticker('ai','rem_heart').stickerId);
    });
    it('retains unavailable rows while enforcing original selectable favorite and recents capacity',async()=>{
        const entries=[...STICKER_PACKS.flatMap(pack=>getPackStickers(pack.id)),...getPackStickers('ai')];
        const row=item=>({packId:item.packId,stickerId:item.stickerId,emoji:item.emoji});
        const opaque={packId:'legacy',stickerId:'future',bytes:'retain'};
        const old={favorites:[opaque,...entries.slice(0,50).map(row)],recentlyUsed:[...entries.slice(0,20).map(row),opaque]};
        localStorage.setItem(key,JSON.stringify(old));const {result}=hook();
        const next=entries[50];
        await call(()=>result.current.addFavorite(next.packId,next.stickerId));
        await call(()=>result.current.addRecentlyUsed(next.packId,next.stickerId,next.emoji));
        expect(result.current.getFavorites()).toHaveLength(50);expect(result.current.getRecentlyUsed()).toHaveLength(20);
        expect(read().favorites[0]).toEqual(opaque);expect(read().recentlyUsed.at(-1)).toEqual(opaque);
        expect(result.current.getFavorites().at(-1)).toMatchObject(row(next));expect(result.current.getRecentlyUsed()[0]).toMatchObject(row(next));
        expect(result.current.isFavorite(entries[0].packId,entries[0].stickerId)).toBe(false);
    });
    it('promotes an over-cap retained favorite when explicitly selected rather than returning an invisible success',async()=>{
        const entries=[...STICKER_PACKS.flatMap(pack=>getPackStickers(pack.id)),...getPackStickers('ai')].slice(0,51);
        const favorites=entries.map((item,index)=>({packId:item.packId,stickerId:item.stickerId,keep:index}));
        localStorage.setItem(key,JSON.stringify({favorites,recentlyUsed:[]}));
        const {result}=hook(),first=favorites[0];
        expect(result.current.isFavorite(first.packId,first.stickerId)).toBe(false);
        expect((await call(()=>result.current.addFavorite(first.packId,first.stickerId))).ok).toBe(true);
        expect(result.current.isFavorite(first.packId,first.stickerId)).toBe(true);
        expect(read().favorites.at(-1)).toEqual(first);expect(read().favorites).toHaveLength(50);
    });
    it('unreadable personalization never blocks a static sticker send or overwrites the damaged record',async()=>{
        localStorage.setItem(key,'retained invalid bytes');
        const onSelect=vi.fn(()=>({success:true})),onClose=vi.fn(),onNotice=vi.fn();
        picker({onSelect,onClose,onNotice});
        fireEvent.click(screen.getByRole('button',{name:'Emotions',exact:true}));
        fireEvent.click(glyph('😊'));await waitFor(()=>expect(onClose).toHaveBeenCalledTimes(1));
        expect(onSelect).toHaveBeenCalledWith('😊');expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Sticker queued'));
        expect(localStorage.getItem(key)).toBe('retained invalid bytes');
    });
    it('does not replace a malformed touched list or another unknown root/record when favoriting',async()=>{
        const data={favorites:{old:'opaque'},recentlyUsed:[emotion],retained:{x:1}};
        localStorage.setItem(key,JSON.stringify(data));const {result}=hook();
        expect(await call(()=>result.current.addFavorite('actions','a1'))).toMatchObject({ok:false,error:'sticker_invalid_record'});
        expect(read()).toEqual(data);
        expect((await call(()=>result.current.addRecentlyUsed('ai','miku_sing','🎤'))).ok).toBe(true);
        expect(read()).toEqual({...data,recentlyUsed:[ai,emotion]});
    });
    it('fences same-byte archive replacement and old queued preference edits after clear',async()=>{
        const {result}=hook(),opened=result.current.stickerSnapshot;
        await call(()=>importData(new File([JSON.stringify({_meta:{app:'Chat Buddy',version:1},[key]:original()})],'same.json')));
        expect(await call(()=>result.current.addFavorite('actions','a1',opened))).toMatchObject({ok:false,error:'sticker_conflict'});
        expect(read()).toEqual(original());
        const beforeClear=result.current.stickerSnapshot;
        await call(()=>expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete'));
        expect(await call(()=>result.current.addRecentlyUsed('ai','miku_sing','🎤',beforeClear))).toMatchObject({ok:false,error:'sticker_conflict'});
        expect(localStorage.getItem(key)).toBeNull();
    });
    it('clears the known sticker key even when storage enumeration fails independently',async()=>{
        const {result}=hook();
        const descriptor=Object.getOwnPropertyDescriptor(localStorage,'length');
        Object.defineProperty(localStorage,'length',{configurable:true,get(){throw new Error('enumeration failed');}});
        try {await call(()=>expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete'));}
        finally {Object.defineProperty(localStorage,'length',descriptor);}
        expect(localStorage.getItem(key)).toBeNull();expect(result.current.getFavorites()).toEqual([]);
    });
    it('explicit star and the retained context menu change favorites without invoking send',async()=>{
        const onSelect=vi.fn();picker({onSelect});
        fireEvent.click(screen.getByRole('button',{name:'Favorites',exact:true}));
        expect(glyph('🎤')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button',{name:/Remove from favorites 🎤/}));
        await waitFor(()=>expect(read().favorites).toEqual([]));
        fireEvent.click(screen.getByRole('button',{name:'AI Special',exact:true}));
        fireEvent.contextMenu(glyph('🎤'));
        fireEvent.click(screen.getByRole('group',{name:'Sticker favorite action'}).querySelector('button'));
        await waitFor(()=>expect(read().favorites).toEqual([{packId:'ai',stickerId:'miku_sing'}]));
        expect(onSelect).not.toHaveBeenCalled();
        expect(screen.getByRole('button',{name:/Remove from favorites 🎤/})).toHaveAttribute('aria-pressed','true');
    });
    it('unknown send has a visible check-chat warning, never records recents and does not allow an automatic repeat',async()=>{
        const onSelect=vi.fn(()=>{throw new Error('lost receipt');}),onClose=vi.fn();picker({onSelect,onClose});
        fireEvent.click(glyph('😊'));
        await screen.findByRole('alert');expect(screen.getByRole('alert')).toHaveTextContent('Could not confirm the sticker send');
        expect(glyph('😊')).toBeDisabled();fireEvent.click(glyph('😊'));
        expect(onSelect).toHaveBeenCalledTimes(1);expect(read()).toEqual(original());expect(onClose).not.toHaveBeenCalled();
    });
    it('a confirmed send with a failed optional recent write is not falsely marked unsent or retried',async()=>{
        const onSelect=vi.fn(()=>({success:true})),onClose=vi.fn(),onNotice=vi.fn();
        localStorage.setItem(key,JSON.stringify({...original(),recentlyUsed:[ai,emotion]}));const before=read();
        picker({onSelect,onClose,onNotice});
        const spy=vi.spyOn(localStorage,'setItem').mockImplementation(()=>{throw new Error('quota');});
        fireEvent.click(glyph('😊'));await waitFor(()=>expect(onClose).toHaveBeenCalledTimes(1));
        expect(onSelect).toHaveBeenCalledTimes(1);expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Sticker queued'));
        expect(read()).toEqual(before);spy.mockRestore();
    });
    it('does not start another send or publish late preference results from a closed picker',async()=>{
        let resolve;const onSelect=vi.fn(()=>new Promise(ok=>{resolve=ok;})),onClose=vi.fn();
        const view=picker({onSelect,onClose});
        fireEvent.click(glyph('😊'));fireEvent.click(glyph('😊'));
        expect(onSelect).toHaveBeenCalledOnce();view.unmount();
        await act(async()=>resolve({success:true}));
        expect(read()).toEqual(original());expect(onClose).not.toHaveBeenCalled();
    });
    it('keeps the exact old marker payload on successful picker selection',async()=>{
        const onSelect=vi.fn(()=>({success:true}));picker({onSelect});
        fireEvent.click(glyph('😊'));await waitFor(()=>expect(onSelect).toHaveBeenCalledTimes(1));
        expect(onSelect).toHaveBeenCalledWith('😊');
    });
});
