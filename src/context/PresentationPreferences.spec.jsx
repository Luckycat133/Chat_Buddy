import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { LanguageProvider, useLanguage } from './LanguageContext';
import { ThemeProvider, useTheme } from './ThemeContext';
import { importData, clearAllAppData } from '../config/backupStorage';
import { withLocalBackupOperation } from '../config/localBackupStore';
import { buildPortablePreferences } from '../config/portablePreferences';
import golden from '../../docs/fixtures/portable-preferences-v1.json';
import AccentColorPicker from '../components/AccentColorPicker';

const THEME='chat-buddy-theme',UI='chat-buddy-lang',AI='chat-buddy-ai-lang';
const initial=()=>({mode:'light',oledEnabled:false,accentColor:'#123456',bubbleStyle:'tail',animationIntensity:'standard',legacy:{keep:1}});
const stored=()=>JSON.parse(localStorage.getItem(THEME));
const set=(key,value)=>localStorage.setItem(key,JSON.stringify(value));
const file=value=>new File([JSON.stringify(value)],'preferences.json',{type:'application/json'});
const wrap=({children})=><LanguageProvider><ThemeProvider>{children}</ThemeProvider></LanguageProvider>;
const hook=()=>renderHook(()=>({lang:useLanguage(),theme:useTheme()}),{wrapper:wrap});
const call=async fn=>{let value;await act(async()=>{value=await fn();});return value;};
let browserLanguage,scheme,mediaQuery;
beforeEach(()=>{
    localStorage.clear();set(THEME,initial());set(UI,'en');set(AI,'auto');
    browserLanguage='en-US';scheme=false;
    vi.spyOn(navigator,'language','get').mockImplementation(()=>browserLanguage);
    mediaQuery={get matches(){return scheme;},addEventListener:vi.fn(),removeEventListener:vi.fn()};
    Object.defineProperty(window,'matchMedia',{configurable:true,value:vi.fn(query=>query.includes('reduced-motion')?{matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()}:mediaQuery)});
    Object.defineProperty(document,'startViewTransition',{configurable:true,writable:true,value:undefined});
});
afterEach(()=>{vi.restoreAllMocks();localStorage.clear();document.documentElement.className='';document.documentElement.removeAttribute('style');document.documentElement.lang='en';});

describe('R34 local UI preferences and portable transfer',()=>{
    it('renders a partial historical theme with existing defaults without rewriting its raw bytes',()=>{
        const raw='{"bubbleStyle":"square","historical":42}';localStorage.setItem(THEME,raw);
        const {result}=hook();
        expect(result.current.theme.themeMode).toBe('system');
        expect(result.current.theme.resolvedMode).toBe('light');
        expect(result.current.theme.bubbleStyle).toBe('square');
        expect(result.current.theme.animationIntensity).toBe('standard');
        expect(localStorage.getItem(THEME)).toBe(raw);
    });
    it('does not crash or apply invalid CSS values when historical known fields are malformed',()=>{
        const raw=JSON.stringify({mode:42,oledEnabled:'true',accentColor:{bad:true},animationIntensity:'bad token',bubbleStyle:{old:1},legacy:8});
        localStorage.setItem(THEME,raw);const {result}=hook();
        expect(result.current.theme.themeMode).toBe('system');expect(result.current.theme.oledEnabled).toBe(false);
        expect(result.current.theme.theme.accentColor).toBeNull();
        expect(result.current.theme.bubbleStyle).toBe('rounded');
        expect(document.documentElement.classList.contains('anim-standard')).toBe(true);
        expect(document.documentElement.style.getPropertyValue('--color-primary')).toBe('');
        expect(localStorage.getItem(THEME)).toBe(raw);
    });
    it('uses safe projected defaults but never overwrites an unreadable entire theme as an incidental edit',async()=>{
        localStorage.setItem(THEME,'null');const {result}=hook();
        expect(result.current.theme.themeMode).toBe('system');
        expect(await call(()=>result.current.theme.setAccentColor('#112233'))).toMatchObject({ok:false,error:'preferences_read_failed'});
        expect(localStorage.getItem(THEME)).toBe('null');
    });
    it('understands supported legacy raw locale strings without rewriting them on mount or exporting the wrong language',()=>{
        localStorage.setItem(UI,'zh');localStorage.setItem(AI,'en');
        const {result}=hook();
        expect(result.current.lang.language).toBe('zh');expect(result.current.lang.resolvedAiLanguage).toBe('en');
        expect(buildPortablePreferences()).toMatchObject({uiLanguage:'zh',aiLanguage:'en'});
        expect(localStorage.getItem(UI)).toBe('zh');expect(localStorage.getItem(AI)).toBe('en');
    });
    it('invalid locale values are not exposed as UI or AI language and do not erase retained data',()=>{
        set(UI,{unknown:true});set(AI,'retired-locale');const {result}=hook();
        expect(result.current.lang.language).toBe('en');expect(result.current.lang.aiLanguage).toBe('auto');
        expect(result.current.lang.resolvedAiLanguage).toBe('en');
        expect(document.documentElement.lang).toBe('en');expect(localStorage.getItem(AI)).toBe('"retired-locale"');
    });
    it('system language follows browser changes without converting the portable system choice into explicit consent',()=>{
        localStorage.removeItem(UI);const {result}=hook();
        expect(result.current.lang.language).toBe('en');
        browserLanguage='zh-Hans';act(()=>window.dispatchEvent(new Event('languagechange')));
        expect(result.current.lang.language).toBe('zh');expect(result.current.lang.resolvedAiLanguage).toBe('zh');
        expect(document.documentElement.lang).toBe('zh-CN');expect(buildPortablePreferences().uiLanguage).toBe('system');
        expect(localStorage.getItem(UI)).toBeNull();
    });
    it('real portable import refreshes both mounted providers and all DOM presentation tokens without losing local-only fields',async()=>{
        const {result}=hook();
        await call(()=>importData(file(golden)));
        expect(result.current.lang.language).toBe('zh');expect(result.current.lang.resolvedAiLanguage).toBe('en');
        expect(result.current.theme.themeMode).toBe('dark');expect(result.current.theme.oledEnabled).toBe(true);
        expect(document.documentElement.lang).toBe('zh-CN');
        expect(document.documentElement.classList.contains('dark')).toBe(true);expect(document.documentElement.classList.contains('oled')).toBe(true);
        expect(document.documentElement.classList.contains('anim-subtle')).toBe(true);
        expect(stored()).toEqual({...initial(),mode:'dark',oledEnabled:true,animationIntensity:'subtle'});
        expect(buildPortablePreferences()).toEqual(golden);
    });
    it('two mounted providers merge disjoint explicit preferences instead of persisting an old cached theme',async()=>{
        const a=hook(),b=hook();
        await call(()=>a.result.current.theme.setAccentColor('#ABCDEF'));
        await call(()=>b.result.current.theme.setAnimationIntensity('none'));
        expect(stored()).toEqual({...initial(),accentColor:'#ABCDEF',animationIntensity:'none'});
        expect(a.result.current.theme.animationIntensity).toBe('none');expect(b.result.current.theme.theme.accentColor).toBe('#ABCDEF');
    });
    it('honest write receipt rejects backup maintenance contention, preserving current DOM and record',async()=>{
        let release;const hold=withLocalBackupOperation(()=>new Promise(ok=>{release=ok;}));const {result}=hook();
        try{
            expect(await call(()=>result.current.theme.setThemeMode('dark'))).toMatchObject({ok:false,error:'local_data_busy'});
            expect(stored()).toEqual(initial());expect(result.current.theme.themeMode).toBe('light');
        }finally{release();await hold;}
        expect(await call(()=>result.current.theme.setThemeMode('dark'))).toMatchObject({ok:true});
        expect(stored().mode).toBe('dark');
    });
    it('reports a quota error and leaves the projected choice and storage unchanged',async()=>{
        const {result}=hook();const spy=vi.spyOn(localStorage,'setItem').mockImplementation(()=>{throw new Error('quota');});
        expect(await call(()=>result.current.lang.setLanguage('zh'))).toMatchObject({ok:false,error:'preferences_storage_failed'});
        expect(localStorage.getItem(UI)).toBe('"en"');expect(result.current.lang.language).toBe('en');spy.mockRestore();
    });
    it('native storage event refreshes the committed latest view and the next edit preserves other fields',async()=>{
        const {result}=hook();const newer={...initial(),mode:'dark',bubbleStyle:'minimal',legacy:{newer:42}};
        set(THEME,newer);act(()=>window.dispatchEvent(new StorageEvent('storage',{key:THEME})));
        expect(result.current.theme.themeMode).toBe('dark');expect(result.current.theme.bubbleStyle).toBe('minimal');
        await call(()=>result.current.theme.setOLEDMode(true));expect(stored()).toEqual({...newer,oledEnabled:true});
    });
    it('late ViewTransition callbacks cannot restore an older effective theme after a newer selection',async()=>{
        const callbacks=[];document.startViewTransition=vi.fn(fn=>{callbacks.push(fn);return{skipTransition:vi.fn(),ready:Promise.resolve(),finished:Promise.resolve(),updateCallbackDone:Promise.resolve()};});
        const {result}=hook();
        await call(()=>result.current.theme.setThemeMode('dark'));await call(()=>result.current.theme.setThemeMode('light'));
        expect(callbacks.length).toBe(2);
        act(()=>{callbacks[1]();callbacks[0]();});
        expect(result.current.theme.themeMode).toBe('light');
        expect(document.documentElement.classList.contains('dark')).toBe(false);
    });
    it('clear removes available preference keys and mounted state returns to system defaults without recreating them',async()=>{
        const {result}=hook();await call(()=>expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete'));
        expect(result.current.theme.themeMode).toBe('system');expect(result.current.theme.theme.accentColor).toBeNull();
        expect(result.current.lang.aiLanguage).toBe('auto');
        expect(localStorage.getItem(THEME)).toBeNull();expect(localStorage.getItem(UI)).toBeNull();expect(localStorage.getItem(AI)).toBeNull();
    });
    it('matches system color changes only in system mode and never persists the OS choice',async()=>{
        set(THEME,{...initial(),mode:'system'});const {result}=hook();const old=stored();
        scheme=true;act(()=>mediaQuery.addEventListener.mock.calls.find(([type])=>type==='change')[1]({matches:true}));
        expect(result.current.theme.resolvedMode).toBe('dark');expect(stored()).toEqual(old);
        await call(()=>result.current.theme.setThemeMode('light'));
        scheme=false;act(()=>mediaQuery.addEventListener.mock.calls.find(([type])=>type==='change')[1]({matches:false}));
        scheme=true;act(()=>mediaQuery.addEventListener.mock.calls.find(([type])=>type==='change')[1]({matches:true}));
        expect(result.current.theme.resolvedMode).toBe('light');expect(stored().mode).toBe('light');
    });
    it('animation none updates the committed DOM without opening a ViewTransition',async()=>{
        set(THEME,{...initial(),animationIntensity:'none'});document.startViewTransition=vi.fn();
        const {result}=hook();await call(()=>result.current.theme.setThemeMode('dark'));
        expect(document.startViewTransition).not.toHaveBeenCalled();expect(document.documentElement.classList.contains('dark')).toBe(true);
    });
    it('an unavailable native transition still applies mode and an unmounted callback cannot reapply it',async()=>{
        document.startViewTransition=vi.fn(()=>{throw new Error('not available');});const view=hook();
        await call(()=>view.result.current.theme.setThemeMode('dark'));expect(document.documentElement.classList.contains('dark')).toBe(true);
        let deferred;document.startViewTransition=vi.fn(fn=>{deferred=fn;return{skipTransition:vi.fn()};});
        await call(()=>view.result.current.theme.setThemeMode('light'));view.unmount();
        document.documentElement.classList.add('dark');act(()=>deferred());
        expect(document.documentElement.classList.contains('dark')).toBe(true);
    });
    it('valid explicit theme changes patch a malformed field while retaining unrelated malformed and unknown bytes',async()=>{
        const data={mode:'retired',accentColor:{bad:1},animationIntensity:'bad token',bubbleStyle:'tail',legacy:{keep:42}};
        set(THEME,data);const {result}=hook();
        expect((await call(()=>result.current.theme.setAccentColor('#ABCDEF'))).ok).toBe(true);
        expect(stored()).toEqual({...data,accentColor:'#ABCDEF'});
        expect(result.current.theme.themeMode).toBe('system');expect(result.current.theme.animationIntensity).toBe('standard');
        expect(result.current.theme.themeRetainedIssues).toBe(true);
        expect(await call(()=>result.current.theme.setAnimationIntensity('unsupported'))).toMatchObject({ok:false,error:'preferences_invalid_value'});
        expect(stored()).toEqual({...data,accentColor:'#ABCDEF'});
    });
    it('rejects a native color picker old field receipt after cross-provider edit or same-byte archive replacement',async()=>{
        const a=hook(),b=hook(),opened=a.result.current.theme.themeSnapshot;
        await call(()=>b.result.current.theme.setAccentColor('#ABCDEF'));
        expect(await call(()=>a.result.current.theme.setAccentColor('#001122',opened,{accentColor:'#123456'}))).toMatchObject({ok:false,error:'preferences_conflict'});
        expect(stored().accentColor).toBe('#ABCDEF');
        const latest=a.result.current.theme.themeSnapshot;
        await call(()=>importData(file(buildPortablePreferences())));
        expect(await call(()=>a.result.current.theme.setAccentColor('#112233',latest,{accentColor:'#ABCDEF'}))).toMatchObject({ok:false,error:'preferences_conflict'});
        expect(stored().accentColor).toBe('#ABCDEF');
    });
    it('explicit system and AI choices stay distinct across a browser language change and export',async()=>{
        const {result}=hook();await call(()=>result.current.lang.setLanguage('system'));await call(()=>result.current.lang.setAiLanguage('en'));
        expect(localStorage.getItem(UI)).toBe('"__not_set__"');expect(buildPortablePreferences()).toMatchObject({uiLanguage:'system',aiLanguage:'en'});
        browserLanguage='zh-Hans';act(()=>window.dispatchEvent(new Event('languagechange')));
        expect(result.current.lang.language).toBe('zh');expect(result.current.lang.resolvedAiLanguage).toBe('en');
        expect(localStorage.getItem(UI)).toBe('"__not_set__"');
    });
    it('full Web v1 import live-refreshes string-backed locale and partial theme without rewriting extra keys',async()=>{
        const {result}=hook(),theme={mode:'dark',bubbleStyle:'square',legacy:7};
        await call(()=>importData(file({_meta:{app:'Chat Buddy',version:1},[THEME]:theme,[UI]:'zh',[AI]:'en'})));
        expect(result.current.lang.language).toBe('zh');expect(result.current.lang.resolvedAiLanguage).toBe('en');
        expect(result.current.theme.themeMode).toBe('dark');expect(result.current.theme.theme.accentColor).toBeNull();
        expect(document.documentElement.style.getPropertyValue('--color-primary')).toBe('');
        expect(stored()).toEqual(theme);expect(localStorage.getItem(UI)).toBe('"zh"');
    });
    it('clears known preference keys even when storage enumeration independently fails',async()=>{
        const {result}=hook(),descriptor=Object.getOwnPropertyDescriptor(localStorage,'length');
        Object.defineProperty(localStorage,'length',{configurable:true,get(){throw new Error('enumeration denied');}});
        try{await call(()=>expect(clearAllAppData()).rejects.toThrow('clear_app_data_incomplete'));}
        finally{Object.defineProperty(localStorage,'length',descriptor);}
        expect(localStorage.getItem(THEME)).toBeNull();expect(localStorage.getItem(UI)).toBeNull();expect(localStorage.getItem(AI)).toBeNull();
        expect(result.current.theme.themeMode).toBe('system');
    });
    it('portable export refuses an unreadable key rather than manufacturing a portable choice',()=>{
        const read=localStorage.getItem;
        vi.spyOn(localStorage,'getItem').mockImplementation(key=>{if(key===AI)throw new Error('denied');return read(key);});
        expect(()=>buildPortablePreferences()).toThrow('preferences_read_failed');
    });
    it('queues successive custom color inputs and retains the final acknowledged selection',async()=>{
        render(<LanguageProvider><ThemeProvider><AccentColorPicker/></ThemeProvider></LanguageProvider>);
        const input=screen.getByLabelText('Custom Color',{selector:'input'}); // actual locale label
        fireEvent.change(input,{target:{value:'#aabbcc'}});fireEvent.change(input,{target:{value:'#ddeeff'}});
        await waitFor(()=>expect(stored().accentColor).toBe('#ddeeff'));
        expect(stored().legacy).toEqual(initial().legacy);
    });
    it('does not clobber an independent new value during portable compensation',async()=>{
        const originalSet=localStorage.setItem;
        vi.spyOn(localStorage,'setItem').mockImplementation((key,value)=>{
            if(key===THEME){originalSet(UI,'"__not_set__"');throw new Error('denied');}
            return originalSet(key,value);
        });
        await call(()=>expect(importData(file(golden))).rejects.toThrow('backup_rollback_incomplete'));
        expect(localStorage.getItem(UI)).toBe('"__not_set__"');expect(localStorage.getItem(AI)).toBe('"auto"');expect(stored()).toEqual(initial());
    });
    it('compensates successful portable writes on ordinary failure and keeps unrelated local theme fields',async()=>{
        const {result}=hook();const originalSet=localStorage.setItem;
        const spy=vi.spyOn(localStorage,'setItem').mockImplementation((key,value)=>{if(key===THEME)throw new Error('quota');return originalSet(key,value);});
        await call(()=>expect(importData(file(golden))).rejects.toThrow('quota'));
        expect(stored()).toEqual(initial());expect(localStorage.getItem(UI)).toBe('"en"');expect(localStorage.getItem(AI)).toBe('"auto"');
        expect(result.current.theme.themeMode).toBe('light');spy.mockRestore();
    });
    it('continues independent compensation after one rollback write is denied and reports incomplete restore',async()=>{
        const originalSet=localStorage.setItem;
        const spy=vi.spyOn(localStorage,'setItem').mockImplementation((key,value)=>{
            if(key===THEME||key===AI&&value==='"auto"')throw new Error('denied');
            return originalSet(key,value);
        });
        await call(()=>expect(importData(file(golden))).rejects.toThrow('backup_rollback_incomplete'));
        expect(localStorage.getItem(UI)).toBe('"en"');expect(localStorage.getItem(AI)).toBe('"en"');expect(stored()).toEqual(initial());spy.mockRestore();
    });
});
