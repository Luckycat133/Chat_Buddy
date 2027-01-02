import React,{useLayoutEffect} from 'react';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {MomentsProvider,useMoments} from './MomentsContext';
import PostComposer from '../components/PostComposer';
import CommentsSheet from '../components/CommentsSheet';
import {notifyMomentsChanged,readMomentsSnapshot,targetGuard} from '../services/localMomentsStore';
const KEY='chat-buddy-moments';
vi.mock('../../../context/LanguageContext',()=>({useLanguage:()=>({language:'en',resolvedAiLanguage:'en',t:k=>k})}));
vi.mock('../../../context/UserContext',()=>({useUser:()=>({userProfile:{avatar:null},getDisplayName:()=> 'You'})}));
vi.mock('../../../context/FriendContext',()=>({useFriend:()=>({getDisplayName:p=>p?.name||'Local'})}));
vi.mock('../services/momentsService',async original=>({...await original(),getTodayEvents:()=>({birthdays:[],holiday:null}),getRandomLocation:()=> 'Park'}));
const row=(over={})=>({id:'old',authorId:'ai-1',content:'Retained source',images:[],video:null,createdAt:'2026-01-01T00:00:00.000Z',visibility:'public',likes:[],comments:[],reactions:{},shareCount:0,shares:[],...over});
const initial=(over={})=>({posts:[row()],draft:null,lastAIPostTime:{},lastStoryEventDate:null,...over});
let latest;
function Probe(){const state=useMoments();useLayoutEffect(()=>{latest=state;},[state]);return <output data-testid="feed">{state.posts.map(p=>p.content).join('|')}</output>;}
function mount(child=null){return render(<MomentsProvider><Probe/>{child}</MomentsProvider>);}
const raw=()=>JSON.parse(localStorage.getItem(KEY));
const replace=(next)=>{const oldValue=localStorage.getItem(KEY);const newValue=next===null?null:JSON.stringify(next);if(newValue===null)localStorage.removeItem(KEY);else localStorage.setItem(KEY,newValue);window.dispatchEvent(new StorageEvent('storage',{key:KEY,oldValue,newValue}));};
async function invoke(name,...args){let result;await act(async()=>{result=await latest[name](...args);});return result;}
const deny=()=>{const set=localStorage.setItem;return vi.spyOn(localStorage,'setItem').mockImplementation(function(key,value){if(key===KEY)throw new DOMException('full','QuotaExceededError');return set.call(this,key,value);});};
describe('local Moments confirmed lifecycle',()=>{
 beforeEach(()=>{localStorage.clear();localStorage.setItem(KEY,JSON.stringify(initial()));latest=null;});
 afterEach(()=>{vi.restoreAllMocks();});
 it('post refusal returns an explicit failure and preserves the exact opened draft',async()=>{
   localStorage.setItem(KEY,JSON.stringify(initial({draft:{content:'saved draft',images:[],location:'',visibility:'public'}})));
   mount();const before=localStorage.getItem(KEY);const fault=deny();
   const receipt=await invoke('createPost','not saved');
   expect(receipt).toMatchObject({success:false});expect(localStorage.getItem(KEY)).toBe(before);fault.mockRestore();
 });
 it('a successful post receipt identifies the actually committed row',async()=>{
   mount();const receipt=await invoke('createPost','Confirmed body');
   expect(receipt).toMatchObject({success:true,id:expect.any(String)});expect(raw().posts.find(p=>p.id===receipt.id)?.content).toBe('Confirmed body');
 });
 it('mounted feed follows a second document and never resurrects a removed snapshot',async()=>{
   mount();act(()=>replace(initial({posts:[row({id:'new',content:'Replacement'})]})));
   expect(screen.getByTestId('feed')).toHaveTextContent('Replacement');expect(screen.getByTestId('feed')).not.toHaveTextContent('Retained source');
   await invoke('createPost','New body');expect(raw().posts.map(p=>p.id)).toContain('new');expect(raw().posts.map(p=>p.id)).not.toContain('old');
 });
 it('two routine actions merge against the admitted current record',async()=>{
   mount();await act(async()=>{await Promise.all([latest.toggleLike('old'),latest.addComment('old','one comment')]);});
   expect(raw().posts[0]).toMatchObject({likes:['user-me'],comments:[{content:'one comment'}]});
 });
 it('unavailable records never turn into an empty writable feed',async()=>{
   localStorage.setItem(KEY,'{broken retained');mount();await invoke('createPost','No replacement');expect(localStorage.getItem(KEY)).toBe('{broken retained');
 });
 it('empty legacy draft is not rebased over a second-tab draft',async()=>{
   mount();const oldSave=latest.saveDraft;act(()=>replace(initial({draft:{content:'other tab',images:[],location:'',visibility:'public'}})));
   await act(async()=>{await oldSave({content:'stale writer',images:[],location:'',visibility:'public'});});
   expect(raw().draft.content).toBe('other tab');
 });
 it('deleted source is not reported as successfully commented or reposted',async()=>{
   mount();const staleComment=latest.addComment,staleRepost=latest.repostPost;act(()=>replace(initial({posts:[row({id:'new'})]})));
   let comment,repost;await act(async()=>{comment=await staleComment('old','late comment');repost=await staleRepost('old','late repost');});
   expect(comment).toMatchObject({success:false});expect(repost).toMatchObject({success:false});expect(raw().posts.map(p=>p.id)).toEqual(['new']);
 });
 it('keeps an unsuccessful composer open instead of discarding the text',async()=>{
   const close=vi.fn();mount(<PostComposer isOpen onClose={close} initialPrompt="Unsaved composer"/>);const fault=deny();
   fireEvent.click(screen.getByRole('button',{name:'post',exact:true}));
   await waitFor(()=>expect(screen.getByRole('alert')).toBeInTheDocument());
   expect(close).not.toHaveBeenCalled();expect(screen.getByDisplayValue('Unsaved composer')).toBeInTheDocument();fault.mockRestore();
 });
 it('immediate explicit close saves the draft without requiring debounce to expire',async()=>{
   const close=vi.fn();mount(<PostComposer isOpen onClose={close} initialPrompt="Immediate draft"/>);
   fireEvent.click(screen.getByRole('button',{name:'close',exact:true}));
   await waitFor(()=>expect(close).toHaveBeenCalledOnce());expect(raw().draft?.content).toBe('Immediate draft');
 });
 it('a refused comment keeps the text and does not claim an AI reply',async()=>{
   mount(<CommentsSheet post={row()} onClose={()=>{}}/>);const fault=deny();
   const input=screen.getByRole('textbox');fireEvent.change(input,{target:{value:'Unsaved comment'}});fireEvent.submit(input.closest('form'));
   await waitFor(()=>expect(screen.getByRole('alert')).toBeInTheDocument());expect(input).toHaveValue('Unsaved comment');expect(raw().posts[0].comments).toEqual([]);fault.mockRestore();
 });
 it('private local posts are not automatically included in a character projection',async()=>{
   localStorage.setItem(KEY,JSON.stringify(initial({posts:[row({id:'private',authorId:'user-me',visibility:'private',content:'Retained private wording'})]})));
   mount();expect(latest.getAIAccessibleContent('ai-1').userPosts).toEqual([]);
 });
 it('does not replay historical posts as newly created local engagement',async()=>{
   vi.useFakeTimers();try{
     vi.spyOn(Math,'random').mockReturnValue(.99);
     const archived=initial({posts:[row({authorId:'user-me'})]});localStorage.setItem(KEY,JSON.stringify(archived));mount();
     await act(async()=>vi.advanceTimersByTimeAsync(65000));expect(raw()).toEqual(archived);
   }finally{vi.useRealTimers();}
 });
 it('a committed public post receives local template interactions once, without a render-triggered replay',async()=>{
   vi.useFakeTimers();try{
     vi.spyOn(Math,'random').mockReturnValue(.99);mount();
     const receipt=await invoke('createPost','Fresh public receipt');
     expect(receipt.success).toBe(true);
     await act(async()=>vi.advanceTimersByTimeAsync(65000));
     const saved=raw().posts.find(p=>p.id===receipt.id);expect(saved.likes.length).toBeGreaterThan(0);expect(saved.comments.length).toBeGreaterThan(0);expect(saved.aiFeedback.authorId).toBeTruthy();
     expect(new Set(saved.likes).size).toBe(saved.likes.length);
     await act(async()=>vi.advanceTimersByTimeAsync(65000));expect(raw().posts.find(p=>p.id===receipt.id)).toEqual(saved);
   }finally{vi.useRealTimers();}
 });
 it('identical-byte maintenance invalidation cancels an already-committed post’s delayed simulation and stale draft writer',async()=>{
   vi.useFakeTimers();try{
     vi.spyOn(Math,'random').mockReturnValue(.99);mount();
     const receipt=await invoke('createPost','Before restore');expect(receipt.success).toBe(true);
     const oldSave=latest.saveDraft,before=localStorage.getItem(KEY);
     act(()=>notifyMomentsChanged(true));
     await act(async()=>{expect(await oldSave({content:'Stale draft'})).toMatchObject({success:false});await vi.advanceTimersByTimeAsync(65000);});
     expect(localStorage.getItem(KEY)).toBe(before);
   }finally{vi.useRealTimers();}
 });
 it('a retired comment cannot receive a late template reply after its source comment was deleted',async()=>{
   vi.useFakeTimers();try{
     mount();const result=await invoke('addComment','old','Will remove');expect(result.success).toBe(true);
     expect(await invoke('deleteComment','old',result.comment.id)).toMatchObject({success:true});
     await act(async()=>vi.advanceTimersByTimeAsync(10000));expect(raw().posts[0].comments).toEqual([]);
   }finally{vi.useRealTimers();}
 });
 it('the local scenery event date and generated rows commit together, and refusal does not consume the day',async()=>{
   mount();const today=new Date().toDateString(),generation=latest.localGeneration,candidates=[{id:'ai-2',type:'birthday'},{id:'ai-3',type:'holiday',name:'Fixture'}];
   const before=localStorage.getItem(KEY),fault=deny();
   expect(await invoke('generateStoryPosts',candidates,today,generation)).toMatchObject({success:false});expect(localStorage.getItem(KEY)).toBe(before);fault.mockRestore();
   await act(async()=>{await Promise.all([latest.generateStoryPosts(candidates,today,generation),latest.generateStoryPosts(candidates,today,generation)]);});
   const saved=raw();expect(saved.lastStoryEventDate).toBe(today);expect(saved.posts).toHaveLength(3);
   expect(saved.posts.filter(p=>p.authorId==='ai-2')).toHaveLength(1);expect(saved.posts.filter(p=>p.authorId==='ai-3')).toHaveLength(1);
 });
 it('a chat share uses the live source, changes no counters on busy/unknown and separates a confirmed append from quota failure',async()=>{
   mount();const guard=targetGuard(readMomentsSnapshot(),'old'),append=vi.fn(()=> 'busy'),before=localStorage.getItem(KEY);
   expect(await invoke('shareToChat','old','chat',append,guard)).toMatchObject({success:false,error:'local_moments_chat_busy'});expect(localStorage.getItem(KEY)).toBe(before);
   append.mockReturnValueOnce('unknown');expect(await invoke('shareToChat','old','chat',append,guard)).toMatchObject({success:false,error:'local_moments_chat_unknown'});expect(localStorage.getItem(KEY)).toBe(before);
   append.mockReturnValueOnce('queued');const fault=deny();
   expect(await invoke('shareToChat','old','chat',append,guard)).toMatchObject({success:false,queued:true,error:'local_moments_save_failed'});
   expect(append).toHaveBeenCalledTimes(3);expect(append.mock.calls[2][0].content).toBe('Retained source');expect(localStorage.getItem(KEY)).toBe(before);fault.mockRestore();
 });
});
