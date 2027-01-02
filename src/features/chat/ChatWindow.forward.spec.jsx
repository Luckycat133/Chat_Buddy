import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LanguageProvider } from '../../context/LanguageContext';
import { chatEngine } from '../../core/chat/ChatEngine';
import { memoryStore } from '../../core/memory/MemoryStore';
import chatStorage from '../../services/storage/ChatStorageService';
import {storage} from '../../services/storage/StorageService';
import {LocalChatArchiveSession} from '../../core/chat/ChatPersistenceStore';
import {localChatArchiveEpoch} from '../../core/chat/localChatArchiveAuthority';
import { ChatProvider } from './context/ChatContext';
import ChatWindow from './ChatWindow';

vi.mock('../../context/SocialContext', () => ({ useSocial: () => ({ addChatIntimacy: vi.fn() }) }));
vi.mock('../../context/DocumentContext', () => ({ useDocuments: () => ({}) }));
vi.mock('../background/BackgroundLayer', () => ({ default: () => null }));
vi.mock('./components/window/ChatHeader', () => ({ default: () => null }));
vi.mock('./components/window/ChatComposer', () => ({ default: () => null }));
vi.mock('./components/window/MessageTimeline', () => ({
  default: ({ chat, onContextMenu }) => (
    <button onContextMenu={e => onContextMenu(e, chat.messages[0])}>Source message</button>
  ),
}));

const messages = id => chatEngine.chats.find(c => c.id === id).messages;
const target = name => within(screen.getByRole('dialog')).getByRole('button', { name: new RegExp(name) });
// Both the old and the revised dialog have the send action next to the heading.
const submit = () => fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button')[1]);

async function openForward(lang = 'en') {
  localStorage.setItem('chat-buddy-lang', JSON.stringify(lang));
  render(<MemoryRouter>
    <LanguageProvider>
      <ChatProvider><ChatWindow chatId="source" /></ChatProvider>
    </LanguageProvider>
  </MemoryRouter>);
  fireEvent.contextMenu(screen.getByText('Source message'));
  fireEvent.click(await screen.findByRole('button', { name: lang === 'en' ? 'Forward' : '转发' }));
  await screen.findByRole('dialog');
}

describe('Local forwarding through ChatWindow, ChatProvider and ChatEngine', () => {
  beforeEach(() => {
    localStorage.clear();
    chatEngine.chats = ['source', 'Alpha', 'Beta', 'Gamma'].map(id => ({
      id, name: id, participants: ['user-me', 'peer-' + id],
      messages: id === 'source' ? [{ id: 'm', content: 'Hello', senderId: 'user-me' }] : [],
    }));
    chatEngine.typingIndicators = {};
    chatEngine.editingIndicators = {};
    // Explicitly admit the synthetic in-memory fixture. Mocking init alone
    // must not reactivate a retired real archive session.
    const archive=new LocalChatArchiveSession({storage,chatStorage});
    archive.observePrimary(null);archive.setStatus('ready');
    chatEngine._archiveSession=archive;chatEngine._storageChain=null;
    chatEngine._localArchiveEpoch=localChatArchiveEpoch();chatEngine._localChatReady=true;chatEngine._runtimeRetired=false;
    vi.spyOn(chatEngine, 'init').mockResolvedValue(true);
    vi.spyOn(chatEngine, '_triggerAIResponse').mockImplementation(() => {});
    vi.spyOn(chatEngine, 'markMessagesAsRead').mockImplementation(() => {});
    vi.spyOn(memoryStore, 'applyDecay').mockResolvedValue();
    vi.spyOn(chatStorage,'saveChats').mockResolvedValue({status:'committed'});
  });

  afterEach(async()=>{
    cleanup();chatEngine.destroy();await chatEngine._storageChain;vi.restoreAllMocks();
  });

  it('retries only the busy chat, never the locally queued chat', async () => {
    chatEngine.typingIndicators.Beta = ['peer-Beta'];
    await openForward();
    fireEvent.click(target('Alpha'));
    fireEvent.click(target('Beta'));
    submit();
    expect(messages('Alpha')).toHaveLength(1);
    expect(messages('Beta')).toHaveLength(0);
    expect(screen.queryByText('Forwarded')).not.toBeInTheDocument();
    expect(target('Alpha')).toBeDisabled();
    expect(target('Beta')).toBeEnabled();
    expect(target('Beta')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(target('Alpha'));
    chatEngine.typingIndicators = {};
    submit();
    expect(messages('Alpha')).toHaveLength(1);
    expect(messages('Beta')).toHaveLength(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Queued locally')).toBeInTheDocument();
  });

  it('does not report success for an editing DM, including Chinese UI', async () => {
    chatEngine.editingIndicators.Alpha = ['peer-Alpha'];
    await openForward('zh');
    fireEvent.click(target('Alpha'));
    submit();
    expect(messages('Alpha')).toHaveLength(0);
    expect(screen.queryByText('已转发')).not.toBeInTheDocument();
    expect(target('Alpha')).toHaveTextContent('忙碌');
    chatEngine.editingIndicators = {};
    submit();
    expect(messages('Alpha')[0]).toMatchObject({ content: 'Hello', senderId: 'user-me' });
    expect(screen.getByText('已加入本地队列')).toBeInTheDocument();
  });

  it('keeps a queued receipt across a throwing post-save callback and continues the batch', async () => {
    await openForward();
    const detach = chatEngine.registerOnUserMessage(id => {
      if (id === 'Alpha') throw new Error('synthetic observer');
    });
    try {
      fireEvent.click(target('Alpha'));
      fireEvent.click(target('Beta'));
      submit();
      expect(messages('Alpha')).toHaveLength(1);
      expect(messages('Beta')).toHaveLength(1);
      expect(screen.getByText('Queued locally')).toBeInTheDocument();
    } finally {
      detach();
    }
  });

  it('locks an unconfirmed append even after search and a successful retry elsewhere', async () => {
    chatEngine.typingIndicators.Beta = ['peer-Beta'];
    await openForward();
    vi.spyOn(chatEngine, 'save').mockImplementationOnce(() => { throw new Error('before queue'); });
    for (const name of ['Alpha', 'Beta', 'Gamma']) fireEvent.click(target(name));
    submit();
    expect(messages('Alpha')).toHaveLength(1);
    expect(messages('Beta')).toHaveLength(0);
    expect(messages('Gamma')).toHaveLength(1);
    expect(target('Alpha')).toBeDisabled();
    expect(target('Alpha')).toHaveTextContent('Unconfirmed');
    expect(target('Gamma')).toBeDisabled();
    const search = within(screen.getByRole('dialog')).getByRole('textbox');
    fireEvent.change(search, { target: { value: 'Beta' } });
    chatEngine.typingIndicators = {};
    submit();
    expect(screen.queryByText('Queued locally', { selector: '.toast' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Check');
    fireEvent.change(search, { target: { value: '' } });
    expect(target('Alpha')).toBeDisabled();
    expect(target('Beta')).toBeDisabled();
    expect(messages('Alpha')).toHaveLength(1);
    expect(messages('Beta')).toHaveLength(1);
    expect(messages('Gamma')).toHaveLength(1);
  });

  it('does not blindly resend when the selected chat disappears', async () => {
    await openForward();
    fireEvent.click(target('Alpha'));
    const original = chatEngine.chats;
    act(() => chatEngine.deleteChat('Alpha'));
    submit();
    expect(screen.getByRole('status')).toHaveTextContent('Check');
    act(() => { chatEngine.chats = original; chatEngine._notify(); });
    expect(target('Alpha')).toBeDisabled();
    expect(messages('Alpha')).toHaveLength(0);
  });

  it('does not accept empty content or emit a false success toast', async () => {
    messages('source')[0].content = '   ';
    await openForward();
    fireEvent.click(target('Alpha'));
    submit();
    expect(messages('Alpha')).toHaveLength(0);
    expect(target('Alpha')).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Check');
  });

  it('retries only explicitly selected busy recipients when several are waiting', async () => {
    chatEngine.typingIndicators = { Alpha: ['peer-Alpha'], Gamma: ['peer-Gamma'] };
    await openForward();
    for (const name of ['Alpha', 'Beta', 'Gamma']) fireEvent.click(target(name));
    submit();
    expect(messages('Beta')).toHaveLength(1);
    fireEvent.click(target('Gamma'));
    chatEngine.typingIndicators = {};
    submit();
    expect(messages('Alpha')).toHaveLength(1);
    expect(messages('Beta')).toHaveLength(1);
    expect(messages('Gamma')).toHaveLength(0);
    expect(target('Gamma')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(target('Gamma'));
    submit();
    expect(messages('Gamma')).toHaveLength(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps just one local append if an observer re-enters the send button', async () => {
    await openForward();
    fireEvent.click(target('Alpha'));
    let reentered = false;
    const detach = chatEngine.registerOnUserMessage(() => {
      if (!reentered) {
        reentered = true;
        submit();
      }
    });
    try {
      submit();
      expect(reentered).toBe(true);
      expect(messages('Alpha')).toHaveLength(1);
    } finally {
      detach();
    }
  });

  it('records a local receipt at queue time, not as proof of durable delivery', async () => {
    await openForward();
    vi.mocked(chatStorage.saveChats).mockRejectedValue(new Error('synthetic primary abort'));
    fireEvent.click(target('Alpha'));
    submit();
    expect(screen.getByText('Queued locally')).toBeInTheDocument();
    expect(chatEngine._saveTimer).not.toBeNull();
    await vi.waitFor(() => expect(chatStorage.saveChats).toHaveBeenCalledTimes(1));
    await vi.waitFor(()=>expect(chatEngine.getState().localChatPersistenceStatus).toBe('unsaved'));
    expect(localStorage.getItem('chat-buddy-chats')).toBeNull();
    expect(messages('Alpha')).toHaveLength(1);
  });

  it('does not replace normal send receipts or the DM busy refusal', () => {
    chatEngine.typingIndicators.Beta = ['peer-Beta'];
    const result = chatEngine.sendMessage('Alpha', 'ordinary');
    expect(result).toEqual({ success: true, messageId: messages('Alpha')[0].id });
    expect(chatEngine.sendMessage('Beta', 'ordinary')).toEqual({ success: false, error: 'ai_busy' });
    expect(chatEngine.sendMessage('missing', 'ordinary')).toBeUndefined();
    expect(messages('Beta')).toHaveLength(0);
  });

  it('does not change the ordinary send contract for failures after queueing', () => {
    const detach = chatEngine.registerOnUserMessage(() => { throw new Error('observer'); });
    try {
      expect(() => chatEngine.sendMessage('Alpha', 'ordinary')).toThrow('observer');
      expect(messages('Alpha')).toHaveLength(1);
    } finally {
      detach();
    }
  });

  it('closes the old conversation action dialog on a mounted window switch', async () => {
    localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
    const View = ({ id }) => <MemoryRouter><LanguageProvider><ChatProvider><ChatWindow chatId={id} /></ChatProvider></LanguageProvider></MemoryRouter>;
    const view = render(<View id="source" />);
    fireEvent.contextMenu(screen.getByText('Source message'));
    fireEvent.click(await screen.findByRole('button', { name: 'Forward' }));
    await screen.findByRole('dialog');
    view.rerender(<View id="Alpha" />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(messages('Alpha')).toHaveLength(0);
  });

});
