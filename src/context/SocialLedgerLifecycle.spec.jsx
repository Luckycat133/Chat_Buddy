import React, { StrictMode } from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { SocialProvider,useSocial } from './SocialContext';
import { LanguageProvider } from './LanguageContext';
import CheckInPanel from '../components/CheckInPanel';
import { withLocalBackupOperation } from '../config/localBackupStore';

const key='chat-buddy-social';
const now=new Date('2026-12-16T12:00:00.000Z');
const today='2026-12-16';
const seed=(extra={})=>({points:80,streakDays:6,lastCheckIn:'2026-12-15',checkIns:[{date:'2026-12-15',points:22}],gifts:[],achievements:[],intimacy:{person:17},dailyTasks:{date:today,completed:[],progress:{task_messages:3}},retained:{unknown:['原样']},...extra});
const read=()=>JSON.parse(localStorage.getItem(key));
const wrap=({children})=><StrictMode><LanguageProvider><SocialProvider>{children}</SocialProvider></LanguageProvider></StrictMode>;
const store=()=>renderHook(useSocial,{wrapper:wrap});
const write=value=>localStorage.setItem(key,JSON.stringify(value));
const notifyStorage=()=>window.dispatchEvent(new StorageEvent('storage',{key,newValue:localStorage.getItem(key)}));
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};

beforeEach(()=>{
    vi.useFakeTimers();vi.setSystemTime(now);const values=new Map();
    vi.stubGlobal('localStorage',{getItem:name=>values.get(name)??null,setItem:(name,value)=>values.set(name,String(value)),removeItem:name=>values.delete(name)});
    localStorage.setItem('chat-buddy-lang','"en"');
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.useRealTimers();vi.unstubAllGlobals();});

it('refreshes a mounted account after an actual storage-notified replacement, then commits one explicit check-in on that record',async()=>{
    write(seed());const mounted=store();
    const replacement=seed({points:98,retained:{from:'archive'}});write(replacement);
    await act(async()=>notifyStorage());expect(mounted.result.current.points).toBe(98);
    let receipt;await act(async()=>{receipt=await mounted.result.current.checkIn();});
    expect(receipt).toEqual({success:true,points:24,streak:7});expect(read().points).toBe(222);expect(read().retained).toEqual(replacement.retained);
});

it('maintains one same-document ledger between independently mounted providers; accepted increments do not drop the second writer',async()=>{
    write(seed());const a=store(),b=store();
    await act(async()=>{await Promise.all([a.result.current.addPoints(7),b.result.current.updateTaskProgress('task_messages',2)]);});
    expect(read().points).toBe(107);expect(read().dailyTasks.completed).toContain('task_messages');
    expect(a.result.current.points).toBe(107);expect(b.result.current.points).toBe(107);
});

it('does not charge or award while an admitted backup maintenance operation owns the data',async()=>{
    write(seed());const mounted=store();const old=localStorage.getItem(key),release=deferred();
    const maintenance=withLocalBackupOperation(()=>release.promise);
    try{
        let check,gift;await act(async()=>{check=await mounted.result.current.checkIn();gift=await mounted.result.current.sendGift('person','flower');await mounted.result.current.addPoints(50);});
        expect(check.success).toBe(false);expect(gift.success).toBe(false);expect(localStorage.getItem(key)).toBe(old);
    }finally{release.resolve();await maintenance;}
    let result;await act(async()=>{result=await mounted.result.current.checkIn();});expect(result.success).toBe(true);expect(read().points).toBe(204);
});

it('never revives a cleared ledger through a stale mounted command; a fresh explicit action may start a new record',async()=>{
    write(seed());const mounted=store();const stale=mounted.result.current;
    localStorage.removeItem(key);
    let receipt;await act(async()=>{receipt=await stale.sendGift('person','flower');});
    expect(receipt.success).toBe(false);expect(localStorage.getItem(key)).toBeNull();
    await act(async()=>notifyStorage());expect(mounted.result.current.points).toBe(0);
    await act(async()=>{receipt=await mounted.result.current.checkIn();});expect(receipt.success).toBe(true);expect(read().points).toBe(12);
});

it('projects incomplete historical records without crashing or fabricating an available ledger',async()=>{
    const raw='{"points":31,"retained":{"keep":true}}';localStorage.setItem(key,raw);const mounted=store();
    expect(()=>mounted.result.current.getDailyTasks()).not.toThrow();expect(()=>mounted.result.current.getAchievements()).not.toThrow();expect(()=>mounted.result.current.getGiftHistory()).not.toThrow();expect(()=>mounted.result.current.getIntimacy('person')).not.toThrow();
    let result;await act(async()=>{result=await mounted.result.current.checkIn();});expect(result.success).toBe(false);expect(localStorage.getItem(key)).toBe(raw);
});

it.each([
    {date:today,completed:[],progress:{task_messages:'3'}},
    {date:today,completed:[],progress:{task_messages:5}},
    {date:'2026-12-17',completed:[],progress:{}},
    {date:'invalid',completed:[],progress:{}},
])('refuses malformed or future task progression instead of silently resetting or earning again (%j)',async dailyTasks=>{
    write(seed({dailyTasks}));const old=localStorage.getItem(key),mounted=store();
    await act(async()=>{await mounted.result.current.updateTaskProgress('task_messages',2);});expect(localStorage.getItem(key)).toBe(old);
});

it('rejects nonrepresentable, negative, fractional and invalid award increments, retaining exact saved bytes',async()=>{
    write(seed());const mounted=store(),old=localStorage.getItem(key);
    await act(async()=>{await mounted.result.current.addPoints(Infinity);await mounted.result.current.addPoints(-1);await mounted.result.current.addPoints(0.25);await mounted.result.current.addIntimacy('person',Infinity);});
    expect(localStorage.getItem(key)).toBe(old);
});

it('calendar displays only actually confirmed days rather than marking all earlier weekdays as checked',()=>{
    write(seed());render(<CheckInPanel onClose={()=>{}}/>,{wrapper:wrap});
    expect(screen.getAllByText('✓',{exact:true})).toHaveLength(1);
});

it('refreshes UTC day status in a still-mounted view when midnight crosses',async()=>{
    vi.setSystemTime(new Date('2026-12-16T23:59:59.900Z'));
    write(seed({lastCheckIn:today,checkIns:[{date:today,points:22}],dailyTasks:{date:today,completed:['task_checkin'],progress:{task_checkin:1}}}));
    function Status(){const {getCheckInStatus,getDailyTaskProgress}=useSocial();return <span>{getCheckInStatus()}:{getDailyTaskProgress().completed}</span>;}
    render(<Status/>,{wrapper:wrap});expect(screen.getByText('complete:1')).toBeInTheDocument();
    await act(async()=>vi.advanceTimersByTimeAsync(150));expect(screen.getByText('pending:0')).toBeInTheDocument();
});

it('cancels a queued, explicitly dismissed command before acknowledging any changed ledger',async()=>{
    write(seed());const mounted=store(),old=localStorage.getItem(key),entered=deferred(),release=deferred();
    const lock={request:(_name,options,work)=>{
        if(options?.mode==='shared')return Promise.resolve(work({name:'backup'}));
        entered.resolve();return release.promise.then(()=>work({name:'ledger'}));
    }};
    Object.defineProperty(navigator,'locks',{configurable:true,value:lock});
    const controller=new AbortController();
    try{
        let pending;act(()=>{pending=mounted.result.current.checkIn({signal:controller.signal});});
        // The baseline has no lock at all, so do not hang the true red test.
        await act(async()=>{await Promise.resolve();});controller.abort();release.resolve();
        let receipt;await act(async()=>{receipt=await pending;});expect(receipt.success).toBe(false);expect(localStorage.getItem(key)).toBe(old);
    }finally{delete navigator.locks;release.resolve();}
});
