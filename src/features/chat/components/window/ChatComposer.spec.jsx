import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ChatComposer from './ChatComposer';

vi.mock('../../context/ChatContext', () => ({
  useChat: () => ({ personas: [{ id: 'ai-1', name: 'Luna', name_zh: '露娜' }] }),
}));

vi.mock('../../../../context/LanguageContext', () => ({
  useLanguage: () => ({
    language: 'zh',
    t: (key) => ({ type_message: '输入消息...', send: '发送', more: '更多' }[key] || key),
  }),
}));

vi.mock('../../../../components/EmojiPicker', () => ({ default: ({ onSelect }) => <button onClick={() => onSelect('🙂')}>Pick fixture emoji</button> }));
vi.mock('../../../../components/StickerPicker', () => ({ default: () => null }));
vi.mock('../../../../components/FileUploader', () => ({ default: () => null }));

const chat = {
  id: 'chat-1',
  name: 'Luna',
  participants: ['user-me', 'ai-1'],
};

describe('ChatComposer', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('test_when_a_draft_is_sent_should_not_restore_the_sent_text_on_the_next_frame', async () => {
    const onSendMessage = vi.fn(() => ({ success: true }));
    render(
      <ChatComposer
        chat={chat}
        onSendMessage={onSendMessage}
        onSendFile={vi.fn()}
        onSendSticker={vi.fn()}
      />
    );
    const input = screen.getByRole('textbox', { name: '输入消息...' });

    fireEvent.change(input, { target: { value: '刚刚写好的消息' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', shiftKey: false });
    await act(async () => {
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
    });

    expect(onSendMessage).toHaveBeenCalledWith('刚刚写好的消息', null);
    expect(input).toHaveValue('');
  });

  it('does not flash or send the previous conversation draft when rapidly switching', () => {
    const onSend = vi.fn(() => ({ success: true }));
    const other = { ...chat, id: 'chat-2', name: 'Other' };
    localStorage.setItem('chat-buddy:message-drafts', JSON.stringify({
      'chat-2': { content: 'saved for B', quotedMessageId: null, savedAt: new Date().toISOString() },
    }));
    const view = render(<ChatComposer chat={chat} onSendMessage={onSend} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'unfinished for A' } });
    view.rerender(<ChatComposer chat={other} onSendMessage={onSend} />);
    expect.soft(screen.getByRole('textbox')).toHaveValue('saved for B');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('saved for B', null);
    view.rerender(<ChatComposer chat={chat} onSendMessage={onSend} />);
    expect(screen.getByRole('textbox')).toHaveValue('unfinished for A');
  });

  it('saves emoji and mention insertions in the same draft and restores an existing quote', () => {
    const quote = { id: 'quote-a', senderId: 'ai-1', content: 'Quoted message' };
    const thread = { ...chat, messages: [quote] };
    const onSend = vi.fn(() => ({ success: true }));
    const first = render(<ChatComposer chat={thread} quotedMessage={quote} onSendMessage={onSend} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '@' } });
    fireEvent.click(screen.getByRole('button', { name: /露娜/ }));
    fireEvent.click(screen.getByRole('button', { name: 'emoji' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick fixture emoji' }));
    expect(screen.getByRole('textbox')).toHaveValue('@Luna 🙂');
    first.unmount();
    const saved = JSON.parse(localStorage.getItem('chat-buddy:message-drafts') || '{}');
    expect.soft(saved[chat.id]).toMatchObject({ content: '@Luna 🙂', quotedMessageId: quote.id });
    render(<ChatComposer chat={thread} onSendMessage={onSend} />);
    expect.soft(screen.getByRole('textbox')).toHaveValue('@Luna 🙂');
    expect(screen.getByText(/Quoted message/)).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('@Luna 🙂', quote.id);
  });

  it('persists a quote before text entry and cancels it without restoring it later', () => {
    const quote = { id: 'quote-a', senderId: 'ai-1', content: 'Quote only' };
    const thread = { ...chat, messages: [quote] };
    const first = render(<ChatComposer chat={thread} quotedMessage={quote} />);
    first.unmount();
    const reopened = render(<ChatComposer chat={thread} />);
    expect(screen.getByText(/Quote only/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }));
    expect(screen.queryByText(/Quote only/)).not.toBeInTheDocument();
    reopened.unmount();
    render(<ChatComposer chat={thread} />);
    expect(screen.queryByText(/Quote only/)).not.toBeInTheDocument();
  });


  it('retains the draft when an ordinary send returns no confirmed local receipt', () => {
    const onError = vi.fn();
    const onSendMessage = vi.fn(() => undefined);
    render(<ChatComposer chat={chat} onSendMessage={onSendMessage} onError={onError} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'keep this draft' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(screen.getByRole('textbox')).toHaveValue('keep this draft');
    expect(onError).toHaveBeenCalledWith('message_send_unconfirmed');
  });

});

it('a voice control truthfully reports missing recording support, retaining the text draft without any send', () => {
  const onError = vi.fn();
  const onSendMessage = vi.fn(() => ({ success: true }));
  render(<ChatComposer chat={chat} onError={onError} onSendMessage={onSendMessage} />);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep my actual draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'voice' }));
  expect(onError).toHaveBeenCalledWith('voice_recording_unavailable');
  expect(screen.getByRole('textbox')).toHaveValue('Keep my actual draft');
  expect(onSendMessage).not.toHaveBeenCalled();
});

it('the poll menu transfers focus to its persistent opener and cannot cover the new ballot',()=>{
  localStorage.clear();
  const onOpenPoll=vi.fn();
  render(<ChatComposer chat={chat} onOpenPoll={onOpenPoll}/>);
  const more=screen.getByRole('button',{name:'更多'});more.focus();fireEvent.click(more);
  const poll=screen.getByRole('button',{name:'poll'});poll.focus();fireEvent.click(poll);
  expect(onOpenPoll).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button',{name:'poll'})).not.toBeInTheDocument();
  expect(more).toHaveFocus();
});

it('retains the text and reports the archive rather than a fictional busy AI after local write authority is withdrawn',()=>{
  localStorage.clear();
  const send=vi.fn(),onError=vi.fn();
  render(<ChatComposer chat={chat} archiveBlocked onSendMessage={send} onError={onError}/>);
  const input=screen.getByRole('textbox');fireEvent.change(input,{target:{value:'Keep unsubmitted draft'}});
  expect(screen.getByRole('button',{name:'发送'})).toBeDisabled();
  fireEvent.keyDown(input,{key:'Enter',code:'Enter'});
  expect(send).not.toHaveBeenCalled();expect(input).toHaveValue('Keep unsubmitted draft');
  expect(onError).toHaveBeenCalledWith('本地聊天归档不可写，草稿仍保留。');
});
