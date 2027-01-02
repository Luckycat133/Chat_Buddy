import React from 'react';
import {beforeEach,expect,it,vi} from 'vitest';
import {act,fireEvent,render,screen,waitFor} from '@testing-library/react';
const mocks=vi.hoisted(()=>{
    const queueLocalMessage=vi.fn(()=> 'queued');
    const shareToChat=vi.fn(async(_post,_chat,append)=>({success:append({content:'Synthetic'})==='queued',queued:true}));
    const repostPost=vi.fn(async()=>({success:true,id:'new'}));
    return {queueLocalMessage,shareToChat,repostPost,restartHook:vi.fn(()=>({chats:[],sendMessage:vi.fn()})),useChat:vi.fn(()=>({chats:[{id:'existing',name:'Existing topic'}],queueLocalMessage}))};
});
vi.mock('../../chat/hooks/useChatService',()=>({useChatService:mocks.restartHook}));
vi.mock('../../chat/context/ChatContext',()=>({useChat:mocks.useChat}));
vi.mock('../context/MomentsContext',()=>({useMoments:()=>({shareToChat:mocks.shareToChat,repostPost:mocks.repostPost})}));
vi.mock('../../../context/LanguageContext',()=>({useLanguage:()=>({language:'en',t:k=>k})}));
import RepostSheet from './RepostSheet';
const sheet=close=><RepostSheet post={{id:'post',content:'Synthetic'}} authorName="Local" onClose={close}/>;
beforeEach(()=>{vi.clearAllMocks();});
it('R27 opening the sharing sheet uses the existing provider without starting a second ChatEngine',()=>{
    render(sheet(()=>{}));expect(screen.getByText('Existing topic')).toBeInTheDocument();expect(mocks.restartHook).not.toHaveBeenCalled();
});
it('a retired sharing sheet timer does not close a later opening',async()=>{
    vi.useFakeTimers();
    try{
        const close=vi.fn(),first=render(sheet(close));
        await act(async()=>{fireEvent.click(screen.getByRole('button',{name:/Existing topic$/}));});first.unmount();
        const next=render(sheet(close));await act(async()=>vi.advanceTimersByTime(1300));expect(close).not.toHaveBeenCalled();
        await act(async()=>{fireEvent.click(screen.getByRole('button',{name:/Existing topic$/}));});
        await act(async()=>vi.advanceTimersByTime(1200));expect(close).toHaveBeenCalledOnce();next.unmount();
    }finally{vi.useRealTimers();}
});
it('keeps a refused repost open with its note and prevents a rapid duplicate pending submission',async()=>{
    let settle;mocks.repostPost.mockReturnValueOnce(new Promise(resolve=>{settle=resolve;}));
    const close=vi.fn();render(sheet(close));fireEvent.change(screen.getByRole('textbox'),{target:{value:'Keep my note'}});
    const button=screen.getByRole('button',{name:'Repost to Moments'});fireEvent.click(button);fireEvent.click(button);
    expect(mocks.repostPost).toHaveBeenCalledOnce();
    await act(async()=>settle({success:false,error:'local_moments_save_failed'}));
    expect(screen.getByRole('alert')).toHaveTextContent('not saved');expect(screen.getByRole('textbox')).toHaveValue('Keep my note');expect(close).not.toHaveBeenCalled();
});
it('separates an accepted chat append from its refused independent share counter, never retries it',async()=>{
    mocks.shareToChat.mockImplementationOnce(async(_id,_chat,append)=>{append({content:'Synthetic'});return {success:false,queued:true,error:'local_moments_save_failed'};});
    const close=vi.fn();render(sheet(close));const button=screen.getByRole('button',{name:/Existing topic/});
    fireEvent.click(button);await waitFor(()=>expect(screen.getByRole('alert')).toHaveTextContent('count could not be saved'));
    expect(button).toBeDisabled();fireEvent.click(button);expect(mocks.queueLocalMessage).toHaveBeenCalledOnce();expect(close).not.toHaveBeenCalled();
});
