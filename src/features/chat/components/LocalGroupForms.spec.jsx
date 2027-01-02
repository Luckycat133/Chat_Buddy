import React from 'react';
import {act,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,describe,expect,it,vi} from 'vitest';
import GroupPoll from './GroupPoll';
import GroupAnnouncement from './GroupAnnouncement';
import PollMessage from './PollMessage';
vi.mock('../../../context/LanguageContext',()=>({useLanguage:()=>({language:'en',t:key=>key})}));
vi.mock('../context/ChatContext',()=>({useChat:()=>({currentUser:{id:'user-me'}})}));
const ballot=(extra={})=>({id:'p',question:'Choice?',options:[{id:'a',text:'Option A',votes:['user-me']},{id:'b',text:'Option B',votes:[]}],isMultiChoice:false,...extra});
function fillPoll(){
 fireEvent.change(screen.getByPlaceholderText('poll_question_placeholder'),{target:{value:'Synthetic question'}});
 const options=screen.getAllByPlaceholderText('poll_option_n_placeholder');fireEvent.change(options[0],{target:{value:'First'}});fireEvent.change(options[1],{target:{value:'Second'}});
}
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
describe('local group action forms and ballot UI',()=>{
 it('a refused publish keeps the real poll form open and retains every choice',async()=>{
    const close=vi.fn(),submit=vi.fn(async()=>({success:false,error:'ai_busy'}));render(<GroupPoll chatId="target" onClose={close} onCreatePoll={submit}/>);
    fillPoll();fireEvent.click(screen.getByRole('button',{name:'poll_create_btn'}));
    await waitFor(()=>expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(close).not.toHaveBeenCalled();expect(screen.getByDisplayValue('Synthetic question')).toBeInTheDocument();expect(screen.getByDisplayValue('First')).toBeInTheDocument();expect(submit).toHaveBeenCalledOnce();
 });
 it('duplicates and invalid timer values do not create a ballot',()=>{
    const submit=vi.fn();render(<GroupPoll chatId="target" onClose={()=>{}} onCreatePoll={submit}/>);
    fillPoll();const options=screen.getAllByPlaceholderText('poll_option_n_placeholder');fireEvent.change(options[1],{target:{value:' First '}});
    expect(screen.getByRole('button',{name:'poll_create_btn'})).toBeDisabled();
    fireEvent.change(options[1],{target:{value:'Second'}});fireEvent.change(screen.getByRole('spinbutton'),{target:{value:'-1'}});
    expect(screen.getByRole('button',{name:'poll_create_btn'})).toBeDisabled();expect(submit).not.toHaveBeenCalled();
 });
 it('a failed announcement receipt does not hide the unsaved editor',async()=>{
    const save=vi.fn(async()=>({success:false,error:'chat_details_conflict'}));render(<GroupAnnouncement isAdmin onClose={()=>{}} onSave={save}/>);
    const input=screen.getByPlaceholderText('announcement_placeholder');fireEvent.change(input,{target:{value:'Keep this draft'}});fireEvent.click(screen.getByRole('button',{name:'announcement_publish'}));
    await waitFor(()=>expect(screen.getByRole('alert')).toBeInTheDocument());expect(input).toBeInTheDocument();expect(input).toHaveValue('Keep this draft');
 });
 it('single-choice ballot supports the existing switch action directly',async()=>{
    const vote=vi.fn(()=>({success:true}));render(<PollMessage poll={ballot()} onVote={vote}/>);
    const second=screen.getByRole('button',{name:/Option B/});expect(second).toBeEnabled();fireEvent.click(second);
    expect(vote).toHaveBeenCalledWith('p','b','switch',expect.anything());await waitFor(()=>expect(second).toBeEnabled());
 });
 it('expires at the actual deadline rather than after a whole extra minute',async()=>{
    vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    render(<PollMessage poll={ballot({expiresAt:new Date(Date.now()+500).toISOString()})} onVote={()=>({success:true})}/>);
    const first=screen.getByRole('button',{name:/Option A/});expect(first).toBeEnabled();
    await act(async()=>vi.advanceTimersByTimeAsync(500));expect(first).toBeDisabled();expect(screen.getByText('poll_ended_label')).toBeInTheDocument();
 });
});
