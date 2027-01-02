import React from 'react';
import {act,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {beforeEach,describe,expect,it,vi} from 'vitest';
import {MemoryRouter,Routes,Route,useNavigate} from 'react-router-dom';
import GroupDetails from './GroupDetails';
import {prepareLocalGroupCommand} from '../../core/chat/LocalGroupCommands';
const mock=vi.hoisted(()=>({state:null,updateChat:vi.fn(),sendMessage:vi.fn(),apply:vi.fn(),capture:vi.fn()}));
vi.mock('./context/ChatContext',()=>({useChat:()=>mock.state}));
vi.mock('../../context/LanguageContext',()=>({useLanguage:()=>({language:'en',t:k=>k})}));
const personas=[{id:'ai-1',name:'One',avatar:'/logo.png'},{id:'ai-2',name:'Two',avatar:'/logo.png'},{id:'ai-3',name:'Three',avatar:'/logo.png'}];
const chat=(id,name,extra={})=>({id,name,participants:['user-me','ai-1','ai-2'],messages:[],polls:[],permissions:{allowReactions:true,allowImages:false,unknown:'retain'},...extra});
function next(){
 return <MemoryRouter initialEntries={['/chat/a/details']}><Navigation/><Routes><Route path="/chat/:id/details" element={<GroupDetails/>}/></Routes></MemoryRouter>;
}
function Navigation(){const nav=useNavigate();return <button onClick={()=>nav('/chat/b/details')}>Go to B</button>;}
function replace(id,updates){mock.state={...mock.state,chats:mock.state.chats.map(c=>c.id===id?{...c,...updates}:c)};}
beforeEach(()=>{
 mock.updateChat.mockReset().mockImplementation(replace);mock.sendMessage.mockReset();
 mock.capture.mockReset().mockImplementation((id,opened)=>mock.state.chats.find(c=>c.id===id)===opened?{chatId:id}:null);
 mock.apply.mockReset().mockImplementation(async(receipt,command)=>{
   if(!receipt)return {success:false,error:'chat_details_unavailable'};
   const current=mock.state.chats.find(c=>c.id===receipt.chatId);
   const changed=prepareLocalGroupCommand(current,command,{personas});
   if(changed.result.success)replace(current.id,changed.chat);
   return changed.result;
 });
 mock.state={chats:[chat('a','Alpha'),chat('b','Beta')],chatsHydrated:true,personas,updateChat:mock.updateChat,sendMessage:mock.sendMessage,applyLocalChatCommand:mock.apply,captureLocalChatReceipt:mock.capture,localChatActionsAvailable:true};
});
describe('real local group details route and fields',()=>{
 it('does not carry the previous group name into the reused route',()=>{
   render(next());expect(screen.getByRole('textbox')).toHaveValue('Alpha');fireEvent.click(screen.getByRole('button',{name:'Go to B'}));expect(screen.getByRole('textbox')).toHaveValue('Beta');
 });
 it('mounts the actual name after startup history hydration',()=>{
   mock.state={...mock.state,chats:[],chatsHydrated:false};const view=render(next());
   mock.state={...mock.state,chats:[chat('a','Recovered group')],chatsHydrated:true};view.rerender(next());
   expect(screen.getByRole('textbox')).toHaveValue('Recovered group');
 });
 it('toggling one permission preserves a different field changed since opening',async()=>{
   const view=render(next());replace('a',{permissions:{allowReactions:true,allowImages:true,unknown:'retain'}});view.rerender(next());
   fireEvent.click(screen.getByText('allow_reactions').closest('div').querySelector('button'));
   await waitFor(()=>expect(mock.state.chats[0].permissions).toEqual({allowReactions:false,allowImages:true,unknown:'retain'}));
 });
 it('an older announcement form cannot overwrite a newer group announcement',async()=>{
   const old={content:'Original announcement',updatedAt:'2026-01-01T00:00:00Z',updatedBy:'user-me'};
   replace('a',{announcement:old});const view=render(next());
   fireEvent.click(screen.getByText('group_announcement').closest('button'));fireEvent.click(screen.getByRole('button',{name:'btn_edit'}));
   fireEvent.change(screen.getByPlaceholderText('announcement_placeholder'),{target:{value:'Unsaved old wording'}});
   const newer={...old,content:'Newer announcement'};
   act(()=>{replace('a',{announcement:newer});view.rerender(next());});
   fireEvent.click(screen.getByRole('button',{name:'announcement_publish'}));
   await waitFor(()=>expect(screen.getByRole('alert')).toBeInTheDocument());
   expect(mock.state.chats[0].announcement).toEqual(newer);expect(screen.getByPlaceholderText('announcement_placeholder')).toHaveValue('Unsaved old wording');
   expect(mock.sendMessage).not.toHaveBeenCalled();
 });
});
