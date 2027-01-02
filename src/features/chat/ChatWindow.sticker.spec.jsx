import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../../context/LanguageContext';
import ChatWindow from './ChatWindow';

const fixture=vi.hoisted(()=>({
    chat:{id:'local-sticker-chat',participants:['user-me','ai-miku'],name:'Synthetic stickers',messages:[]},
    queue:vi.fn(),send:vi.fn(),progress:vi.fn(),outcome:vi.fn(),mark:vi.fn(),
}));
vi.mock('./context/ChatContext',()=>({useChat:()=>({chats:[fixture.chat],personas:[],currentUser:{id:'user-me'},
    sendMessage:fixture.send,queueLocalMessage:fixture.queue,markMessagesAsRead:fixture.mark})}));
vi.mock('../../context/DocumentContext',()=>({useDocuments:()=>({})}));
vi.mock('../../context/SocialContext',()=>({useSocial:()=>({updateTaskProgress:fixture.progress})}));
vi.mock('../background/BackgroundLayer',()=>({default:()=>null}));
vi.mock('./components/window/ChatHeader',()=>({default:()=>null}));
vi.mock('./components/window/MessageTimeline',()=>({default:()=>null}));
vi.mock('./components/window/ChatComposer',()=>({default:({onSendSticker})=>
    <button onClick={()=>fixture.outcome(onSendSticker('🎤'))}>Select sticker fixture</button>}));
function send() {
    render(<MemoryRouter><LanguageProvider><ChatWindow chatId={fixture.chat.id}/></LanguageProvider></MemoryRouter>);
    fireEvent.click(screen.getByRole('button',{name:'Select sticker fixture'}));
}
beforeEach(()=>{localStorage.clear();localStorage.setItem('chat-buddy-lang','"en"');
    fixture.queue.mockReset();fixture.send.mockReset();fixture.progress.mockReset();fixture.outcome.mockReset();
});
it('uses the existing local append receipt and retains the exact marker format',()=>{
    fixture.queue.mockReturnValue('queued');send();
    expect(fixture.queue).toHaveBeenCalledOnce();expect(fixture.queue).toHaveBeenCalledWith(fixture.chat.id,'[STICKER:🎤]');
    expect(fixture.send).not.toHaveBeenCalled();expect(fixture.progress).toHaveBeenCalledWith('task_sticker',1);
    expect(fixture.outcome).toHaveBeenCalledWith({success:true});
});
it('a busy local queue returns a real rejection without progress or duplicate sends',()=>{
    fixture.queue.mockReturnValue('busy');send();
    expect(fixture.queue).toHaveBeenCalledOnce();expect(fixture.progress).not.toHaveBeenCalled();
    expect(fixture.outcome).toHaveBeenCalledWith({success:false,error:'ai_busy'});
});
it('an unconfirmed local queue stays unknown and does not manufacture progress',()=>{
    fixture.queue.mockReturnValue('unknown');send();
    expect(fixture.queue).toHaveBeenCalledOnce();expect(fixture.progress).not.toHaveBeenCalled();
    expect(fixture.outcome).toHaveBeenCalledWith({success:false,error:'unconfirmed'});
});
it('an optional progress observer failure after a queued sticker cannot invalidate its receipt',()=>{
    fixture.queue.mockReturnValue('queued');fixture.progress.mockImplementation(()=>{throw new Error('progress observer');});send();
    expect(fixture.queue).toHaveBeenCalledOnce();expect(fixture.outcome).toHaveBeenCalledWith({success:true});
});
