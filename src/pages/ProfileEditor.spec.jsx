import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProfileEditor from './ProfileEditor';
import { UserProvider, useUser } from '../context/UserContext';
import { LanguageProvider } from '../context/LanguageContext';

const key = 'chat-buddy-user-profile';
const original = () => ({ id:'user-me', nickname:'Original', signature:'Original status',
    avatar:'/avatars/default_cat.png', createdAt:'2025-01-01T00:00:00.000Z', oldExtra:{ retained:true } });
const stored=()=>JSON.parse(localStorage.getItem(key));
const wrapper=({children})=><LanguageProvider><UserProvider>{children}</UserProvider></LanguageProvider>;
const mount=()=>render(<MemoryRouter initialEntries={['/profile','/profile/edit']} initialIndex={1}>
    <Routes><Route path="/profile" element={<ProfileReceipt/>}/><Route path="/profile/edit" element={<ProfileEditor/>}/></Routes>
</MemoryRouter>, {wrapper});
function ProfileReceipt(){const {userProfile}=useUser();return <div data-testid="receipt">{userProfile.nickname} {userProfile.signature} <img src={userProfile.avatar||''} alt="Saved avatar"/></div>;}
const editName=val=>fireEvent.change(screen.getByPlaceholderText('Enter your nickname'), {target:{value:val}});
const save=()=>fireEvent.click(screen.getByRole('button',{name:'Save',exact:true}));
const openAvatar=()=>fireEvent.click(screen.getByRole('button',{name:/Avatar/i}));
function external(next) {
    const oldValue=localStorage.getItem(key);
    if(next===null)localStorage.removeItem(key);
    else localStorage.setItem(key,JSON.stringify(next));
    const newValue=localStorage.getItem(key);
    act(()=>window.dispatchEvent(new StorageEvent('storage',{key,oldValue,newValue})));
}

beforeEach(()=>{localStorage.clear();localStorage.setItem('chat-buddy-lang',JSON.stringify('en'));localStorage.setItem(key,JSON.stringify(original()));});
afterEach(()=>{cleanup();vi.restoreAllMocks();});

describe('browser-local profile editing receipts',()=>{
    it('an avatar selection is part of the unsaved profile draft and Cancel never changes storage',async()=>{
        mount();openAvatar();
        fireEvent.click(screen.getByRole('button',{name:'Robot'}));
        fireEvent.click(screen.getByRole('button',{name:'Confirm',exact:true}));
        expect(stored()).toEqual(original());
        fireEvent.click(screen.getByRole('button',{name:'Cancel',exact:true}));
        await screen.findByTestId('receipt');
        expect(stored()).toEqual(original());
    });
    it('publishes the edited name, signature and selected avatar together, preserving unknown fields and identity',async()=>{
        mount();editName('New nickname');
        fireEvent.change(screen.getByPlaceholderText('Say something about yourself...'),{target:{value:'New status'}});
        openAvatar();fireEvent.click(screen.getByRole('button',{name:'Robot'}));
        fireEvent.click(screen.getByRole('button',{name:'Confirm',exact:true}));
        const writes=vi.spyOn(localStorage,'setItem');
        expect(stored()).toEqual(original());
        save();await screen.findByTestId('receipt');
        expect(stored()).toEqual({...original(),nickname:'New nickname',signature:'New status',avatar:'/avatars/default_robot.png'});
        expect(writes.mock.calls.filter(([k])=>k===key)).toHaveLength(1);
    });
    it('a denied profile write retains the selected avatar and fields for explicit retry',async()=>{
        mount();editName('New nickname');openAvatar();
        fireEvent.click(screen.getByRole('button',{name:'Robot'}));
        fireEvent.click(screen.getByRole('button',{name:'Confirm',exact:true}));
        const set=localStorage.setItem.bind(localStorage);
        const fail=vi.spyOn(localStorage,'setItem').mockImplementation((k,v)=>{if(k===key)throw new Error('quota');return set(k,v);});
        save();expect(await screen.findByRole('alert')).toBeVisible();
        expect(stored()).toEqual(original());
        expect(screen.getByPlaceholderText('Enter your nickname')).toHaveValue('New nickname');
        expect(screen.getByAltText('Avatar')).toHaveAttribute('src','/avatars/default_robot.png');
        fail.mockRestore();save();await screen.findByTestId('receipt');
        expect(stored()).toMatchObject({nickname:'New nickname',avatar:'/avatars/default_robot.png'});
    });
    it('does not overwrite a newer edit of the same field from another tab',async()=>{
        mount();editName('My stale edit');
        external({...original(),nickname:'Newer committed name'});save();
        expect(await screen.findByRole('alert')).toBeVisible();
        expect(stored().nickname).toBe('Newer committed name');
        expect(screen.getByPlaceholderText('Enter your nickname')).toHaveValue('My stale edit');
    });
    it('a separate committed field may merge without replacing other raw fields',async()=>{
        mount();editName('My edit');
        external({...original(),signature:'Newer status',oldExtra:{retained:true,added:'other tab'}});
        save();await screen.findByTestId('receipt');
        expect(stored()).toEqual({...original(),nickname:'My edit',signature:'Newer status',oldExtra:{retained:true,added:'other tab'}});
    });
    it('a stale editor never recreates a profile removed by an explicit clear in another tab',async()=>{
        mount();editName('Do not resurrect');external(null);save();
        expect(await screen.findByRole('alert')).toBeVisible();
        expect(localStorage.getItem(key)).toBeNull();
    });
    it('a readable profile refreshes from committed storage events without a page reload',()=>{
        const hook=renderHook(()=>useUser(),{wrapper});
        external({...original(),nickname:'Changed in other tab',avatar:'/avatars/default_robot.png'});
        expect(hook.result.current.userProfile).toMatchObject({nickname:'Changed in other tab',avatar:'/avatars/default_robot.png'});
        external(null);expect(hook.result.current.getDisplayName('en')).toBe('You');
    });
    it('a malformed field remains raw for migration but never becomes a nonstring display name',()=>{
        const row={...original(),nickname:{bad:true},signature:42,avatar:['invalid'],createdAt:'not-a-date'};
        localStorage.setItem(key,JSON.stringify(row));
        const hook=renderHook(()=>useUser(),{wrapper});
        expect(hook.result.current.getDisplayName('en')).toBe('You');
        expect(hook.result.current.userProfile).toMatchObject({signature:'',avatar:null});
        expect(stored()).toEqual(row);
    });
});
