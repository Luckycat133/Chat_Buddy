import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CloudChatComposer from './CloudChatComposer';

vi.mock('../../../../context/LanguageContext', () => ({
  useLanguage: () => ({ t: key => key, language: 'en' }),
}));

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
const input = () => screen.getByRole('textbox');
const type = value => fireEvent.change(input(), { target: { value } });
const enter = () => fireEvent.keyDown(input(), { key: 'Enter', code: 'Enter' });
const drafts = () => JSON.parse(localStorage.getItem('chat-buddy:message-drafts') || '{}');
const backend = 'http://localhost:8080';
const account = 'account-a';
const actor = 'actor-a';
const draftKey = (conversationId, accountId = account, actorId = actor, baseUrl = backend) =>
  'cloud:v1:' + JSON.stringify([baseUrl, accountId, actorId, conversationId]);
function owner(accountId = account, actorId = actor, baseUrl = backend) {
  vi.stubEnv('VITE_CLOUD_BASE_URL', baseUrl);
  sessionStorage.setItem('cb.account_id', accountId);
  sessionStorage.setItem('cb.actor_id', actorId);
  sessionStorage.setItem('cb.access_token', 'synthetic-access');
  sessionStorage.setItem('cb.refresh_token', 'synthetic-refresh');
  sessionStorage.setItem('cb.session_base_url', baseUrl);
  act(() => globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed')));
}
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  owner();
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe('cloud composer draft and send lifetime', () => {
  it('never clears new typing while a previous send awaits its receipt', async () => {
    const first = deferred();
    const onSend = vi.fn(() => first.promise);
    render(<CloudChatComposer conversationId="a" onSend={onSend} sendStatus="idle" />);
    type('first message');
    enter();
    type('next unsent message');
    await act(async () => first.resolve({ success: true }));
    expect(input()).toHaveValue('next unsent message');
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(drafts()[draftKey('a')]).toMatchObject({ content: 'next unsent message' });
  });

  it('coalesces repeat submission of the same draft while keeping independently typed messages sendable', async () => {
    const first = deferred();
    const second = deferred();
    const onSend = vi.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    render(<CloudChatComposer conversationId="a" onSend={onSend} sendStatus="sending" />);
    type('one'); enter(); enter();
    expect.soft(onSend).toHaveBeenCalledTimes(1);
    type('two'); enter();
    expect.soft(onSend.mock.calls.map(([value]) => value)).toEqual(['one', 'two']);
    await act(async () => second.resolve({ success: true }));
    type('three');
    await act(async () => first.resolve({ success: true }));
    expect(input()).toHaveValue('three');
  });

  it('keeps a newer same-conversation draft after an earlier component unmounts and its send finishes', async () => {
    const pending = deferred();
    const first = render(<CloudChatComposer conversationId="a" onSend={() => pending.promise} />);
    type('old'); enter();
    first.unmount();
    render(<CloudChatComposer conversationId="a" onSend={vi.fn()} />);
    type('new draft');
    act(() => window.dispatchEvent(new Event('pagehide')));
    await act(async () => pending.resolve({ success: true }));
    expect(input()).toHaveValue('new draft');
    expect(drafts()[draftKey('a')]).toMatchObject({ content: 'new draft' });
  });

  it('retains a refused send draft and switches immediately to the right conversation', async () => {
    const onSend = vi.fn().mockResolvedValue({ success: false });
    const view = render(<CloudChatComposer conversationId="a" onSend={onSend} />);
    type('unsent A'); enter();
    await act(async () => {});
    expect(input()).toHaveValue('unsent A');
    view.rerender(<CloudChatComposer conversationId="b" onSend={onSend} />);
    expect.soft(input()).toHaveValue('');
    type('unsent B');
    view.rerender(<CloudChatComposer conversationId="a" onSend={onSend} />);
    expect.soft(input()).toHaveValue('unsent A');
    expect(drafts()[draftKey('b')]).toMatchObject({ content: 'unsent B' });
  });

  it('clears an accepted, unedited draft even if its owning editor was closed before receipt', async () => {
    const pending = deferred();
    const view = render(<CloudChatComposer conversationId="a" onSend={() => pending.promise} />);
    type('sent while leaving'); enter();
    view.unmount();
    expect(drafts()[draftKey('a')]).toMatchObject({ content: 'sent while leaving' });
    await act(async () => pending.resolve({ success: true }));
    expect(drafts()[draftKey('a')]).toBeUndefined();
    render(<CloudChatComposer conversationId="a" onSend={vi.fn()} />);
    expect(input()).toHaveValue('');
  });

  it('shares only the unchanged pending revision after reopening, so Enter cannot repeat the same send', async () => {
    const pending = deferred();
    const onSend = vi.fn(() => pending.promise);
    const first = render(<React.StrictMode><CloudChatComposer conversationId="a" onSend={onSend} /></React.StrictMode>);
    type('pending across route'); enter();
    first.unmount();
    render(<React.StrictMode><CloudChatComposer conversationId="a" onSend={onSend} /></React.StrictMode>);
    expect(input()).toHaveValue('pending across route');
    enter();
    expect.soft(onSend).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ success: true }));
    expect(input()).toHaveValue('');
    expect(drafts()[draftKey('a')]).toBeUndefined();
  });


  it('does not clear imported or independently replaced storage while detached', async () => {
    const pending = deferred();
    const view = render(<CloudChatComposer conversationId="a" onSend={() => pending.promise} />);
    type('original'); enter(); view.unmount();
    localStorage.setItem('chat-buddy:message-drafts', JSON.stringify({
      [draftKey('a')]: { content: 'replacement', quotedMessageId: null, savedAt: new Date().toISOString() },
    }));
    await act(async () => pending.resolve({ success: true }));
    expect(drafts()[draftKey('a')]).toMatchObject({ content: 'replacement' });
    render(<CloudChatComposer conversationId="a" onSend={vi.fn()} />);
    expect(input()).toHaveValue('replacement');
  });


  it('never restores another account or unowned legacy draft in the same cloud conversation', () => {
    localStorage.setItem('chat-buddy:message-drafts', JSON.stringify({
      a: { content: 'unowned historical draft', quotedMessageId: null, savedAt: new Date().toISOString() },
    }));
    render(<CloudChatComposer conversationId="a" onSend={vi.fn()} />);
    expect.soft(input()).toHaveValue('');
    type('A private draft');
    owner('account-b', 'actor-b');
    expect.soft(input()).toHaveValue('');
    type('B private draft');
    owner();
    expect(input()).toHaveValue('A private draft');
    owner('account-b', 'actor-b');
    expect(input()).toHaveValue('B private draft');
  });


  it('isolates the same account and conversation across backends without reusing pending receipts', async () => {
    const pending = deferred();
    const onSend = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValue({ success: true });
    render(<CloudChatComposer conversationId="a" onSend={onSend} />);
    type('send on first backend'); enter();
    const alternate = 'https://alternate.example.invalid';
    owner(account, actor, alternate);
    expect(input()).toHaveValue('');
    type('send on alternate'); enter();
    await act(async () => {});
    expect(onSend.mock.calls.map(([content]) => content)).toEqual(['send on first backend', 'send on alternate']);
    type('alternate unsent');
    act(() => window.dispatchEvent(new Event('pagehide')));
    await act(async () => pending.resolve({ success: true }));
    expect(input()).toHaveValue('alternate unsent');
    expect(drafts()[draftKey('a')]).toBeUndefined();
    expect(drafts()[draftKey('a', account, actor, alternate)]).toMatchObject({ content: 'alternate unsent' });
  });

  it('does not expose an account-owned draft on sign-out or reuse an old receipt under a new actor', async () => {
    const pending = deferred();
    const onSend = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValue({ success: true });
    render(<CloudChatComposer conversationId="a" onSend={onSend} />);
    type('first owner sent'); enter();
    sessionStorage.clear();
    act(() => globalThis.dispatchEvent(new Event('chat-buddy:cloud-account-changed')));
    expect(input()).toHaveValue('');
    expect(input()).toBeDisabled();
    owner(account, 'actor-b');
    expect(input()).toHaveValue('');
    type('new actor unsent');
    await act(async () => pending.resolve({ success: true }));
    expect(input()).toHaveValue('new actor unsent');
    expect(drafts()[draftKey('a')]).toBeUndefined();
  });


  it('retains the draft instead of claiming success for an absent or throwing send receipt', async () => {
    const onSend = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('synthetic'));
    render(<CloudChatComposer conversationId="a" onSend={onSend} />);
    type('unconfirmed'); enter();
    await act(async () => {});
    expect(input()).toHaveValue('unconfirmed');
    expect(screen.getByRole('alert')).toHaveTextContent('message_send_unconfirmed');
    enter(); await act(async () => {});
    expect(input()).toHaveValue('unconfirmed');
    expect(screen.getByRole('alert')).toHaveTextContent('message_send_unconfirmed');
  });

});
