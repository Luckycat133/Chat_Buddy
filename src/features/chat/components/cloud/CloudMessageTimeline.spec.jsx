import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CloudMessageTimeline from './CloudMessageTimeline';

vi.mock('../../../../context/LanguageContext', () => ({
  useLanguage: () => ({ language: 'en', t: key => key }),
}));
vi.mock('../TTSButton', () => ({ default: ({ mode, text }) => <button data-testid="tts-control" data-mode={mode}>{text}</button> }));

const actorMap = new Map();
const item = (id, conversationId = 'a', content = 'message ' + id) => ({
  id, conversationId, clientIdempotencyKey: 'key-' + id, senderActorId: 'me',
  kind: 'text', content, status: 'accepted', createdAt: '2026-12-31T00:00:00Z', deletedAt: null,
});

let resize, disconnect;
beforeEach(() => {
  disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { resize = callback; }
    observe() {}
    disconnect = disconnect;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('cloud timeline viewport', () => {
  it('follows new bubbles and late layout only when at the tail and disconnects on switch', () => {
    const args = { conversationId: 'a', actorMap, currentActorId: 'me' };
    const messages = [item('first')];
    const view = render(<CloudMessageTimeline {...args} messages={messages} />);
    const viewport = screen.getByTestId('cloud-message-timeline');
    let height = 1000;
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => 300 },
    });
    viewport.scrollTop = 120; fireEvent.scroll(viewport);
    height = 1250;
    view.rerender(<CloudMessageTimeline {...args} messages={[...messages, item('second')]} />);
    resize();
    expect(viewport.scrollTop).toBe(120);
    viewport.scrollTop = 945; fireEvent.scroll(viewport);
    height = 1600;
    resize();
    expect(viewport.scrollTop).toBeGreaterThanOrEqual(1300);
    view.rerender(<CloudMessageTimeline {...args} conversationId="b" messages={[item('third', 'b')]} />);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('cloud-message-timeline')).not.toBe(viewport);
    expect(screen.getByText('message third')).toBeInTheDocument();
  });

  it('keeps the same rendered bubble identity when the server acknowledges an optimistic row', () => {
    const args = { conversationId: 'a', actorMap, currentActorId: 'me' };
    const optimistic = { ...item('local'), clientIdempotencyKey: 'fixed-operation', status: 'pending', sequence: -1 };
    const view = render(<CloudMessageTimeline {...args} messages={[optimistic]} />);
    const node = screen.getByTestId('cloud-message-bubble');
    view.rerender(<CloudMessageTimeline {...args} messages={[{ ...optimistic, id: 'committed', status: 'accepted', sequence: 4 }]} />);
    expect(screen.getByTestId('cloud-message-bubble')).toBe(node);
    expect(node).toHaveAttribute('data-message-id', 'committed');
  });

  it('does not present an executable retry action on a read-only authoritative failed row', () => {
    render(<CloudMessageTimeline conversationId="a" actorMap={actorMap} currentActorId="me"
      messages={[{ ...item('server-failed'), status: 'failed' }]} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'retry' })).not.toBeInTheDocument();
  });

  it('preserves the visible bubble offset when the height of earlier history changes, rather than only the numeric scrollTop', () => {
    const args = { conversationId: 'a', actorMap, currentActorId: 'me' };
    const first = item('first'), second = item('second'), third = item('third');
    const view = render(<CloudMessageTimeline {...args} messages={[first, second, third]} />);
    const viewport = screen.getByTestId('cloud-message-timeline');
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, get: () => 1500 },
      clientHeight: { configurable: true, get: () => 300 },
    });
    viewport.getBoundingClientRect = () => ({ top: 0, bottom: 300 });
    let offset = 0;
    const nodes = screen.getAllByTestId('cloud-message-bubble');
    nodes.forEach((node, index) => {
      node.getBoundingClientRect = () => {
        const top = index * 150 + (index === 0 ? 0 : offset) - viewport.scrollTop;
        return { top, bottom: top + 100 };
      };
    });
    viewport.scrollTop = 140;
    fireEvent.scroll(viewport);
    offset = 80;
    view.rerender(<CloudMessageTimeline {...args} messages={[{ ...first, content: 'longer earlier text' }, second, third]} />);
    expect(viewport.scrollTop).toBe(220);
    offset = 120;
    resize();
    expect(viewport.scrollTop).toBe(260);
  });

  it('finds a visible anchor in a full page without measuring every bubble on each scroll event', () => {
    const messages = Array.from({ length: 100 }, (_, index) => item('row-' + index));
    render(<CloudMessageTimeline conversationId="a" actorMap={actorMap} currentActorId="me" messages={messages} />);
    const viewport = screen.getByTestId('cloud-message-timeline');
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, get: () => 5000 },
      clientHeight: { configurable: true, get: () => 300 },
    });
    viewport.getBoundingClientRect = () => ({ top: 0, bottom: 300 });
    let measured = 0;
    screen.getAllByTestId('cloud-message-bubble').forEach((node, index) => {
      node.getBoundingClientRect = () => {
        measured++;
        const top = index * 50 - viewport.scrollTop;
        return { top, bottom: top + 40 };
      };
    });
    viewport.scrollTop = 2500;
    fireEvent.scroll(viewport);
    expect(measured).toBeGreaterThan(0);
    expect(measured).toBeLessThanOrEqual(12);
  });


  it('focuses and anchors an authorized same-page original without asking for a new history window', () => {
    const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
    const original = { ...item(uuid(1), 'a', 'Original'), sequence: 1 };
    const reply = { ...item(uuid(2), 'a', 'Reply'), sequence: 2, replyToMessageId: original.id };
    const jump = vi.fn(), follow = vi.fn();
    render(<CloudMessageTimeline conversationId="a" actorMap={actorMap} currentActorId="me"
      messages={[original, reply]} onJumpReply={jump} onFollowChange={follow} />);
    const viewport = screen.getByTestId('cloud-message-timeline');
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, get: () => 800 },
      clientHeight: { configurable: true, get: () => 300 },
    });
    viewport.getBoundingClientRect = () => ({ top: 0, bottom: 300 });
    const nodes = screen.getAllByTestId('cloud-message-bubble');
    nodes[0].getBoundingClientRect = () => ({ top: 150 - viewport.scrollTop, bottom: 250 - viewport.scrollTop });
    nodes[1].getBoundingClientRect = () => ({ top: 650 - viewport.scrollTop, bottom: 750 - viewport.scrollTop });
    viewport.scrollTop = 500;
    fireEvent.click(screen.getByRole('button', { name: 'cloud_quote_open' }));
    expect(viewport.scrollTop).toBe(110);
    expect(document.activeElement).toBe(nodes[0]);
    expect(follow).toHaveBeenLastCalledWith(false);
    expect(jump).not.toHaveBeenCalled();
  });

  it('shows a generic nontext quote label rather than rendering binary data or an unknown identifier', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const reply = { ...item('reply', 'a', 'An image reply'), sequence: 2, replyToMessageId: id };
    const previews = new Map([[id, { id, sequence: 1, kind: 'image', preview: null }]]);
    const view = render(<CloudMessageTimeline conversationId="a" actorMap={actorMap} currentActorId="me"
      messages={[reply]} replyPreviews={previews} />);
    expect(screen.getByTestId('cloud-message-timeline')).toHaveTextContent('cloud_quote_kind_image');
    expect(screen.getByTestId('cloud-message-timeline')).not.toHaveTextContent(id);
    view.rerender(<CloudMessageTimeline conversationId="a" actorMap={actorMap} currentActorId="me"
      messages={[reply]} replyPreviews={new Map()} />);
    expect(screen.getByTestId('cloud-message-timeline')).toHaveTextContent('cloud_quote_unavailable');
    expect(screen.getByTestId('cloud-message-timeline')).not.toHaveTextContent('cloud_quote_kind_image');
    expect(screen.queryByRole('button', { name: 'cloud_quote_open' })).not.toBeInTheDocument();
  });

  it('opens each restored reader page at the beginning and never switches to tail-follow on late image layout', () => {
    const args = { conversationId: 'a', actorMap, currentActorId: 'me' };
    const view = render(<CloudMessageTimeline {...args} restoredCursor={1} messages={[item('first'), item('last')]} />);
    const viewport = screen.getByTestId('cloud-message-timeline');
    let height = 300;
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => 300 },
    });
    viewport.scrollTop = 0;
    fireEvent.scroll(viewport); // short initial content, then a lazy image grows
    height = 1700;
    resize();
    expect(viewport.scrollTop).toBe(0);
    view.rerender(<CloudMessageTimeline {...args} restoredCursor={102} messages={[item('next')]} />);
    expect(screen.getByTestId('cloud-message-timeline')).not.toBe(viewport);
    expect(screen.getByTestId('cloud-message-timeline').scrollTop).toBe(0);
  });

  it('keeps embedded images lazy and replaces a browser decoding failure with an honest attachment placeholder', () => {
    const attachment = { id: 'bad-image', name: 'Damaged.png', mimeType: 'image/png', byteLength: 6, contentBase64: 'YWJjZGVm' };
    const message = { ...item('media'), structuredPayload: { attachments: [attachment] } };
    render(<CloudMessageTimeline conversationId="a" actorMap={actorMap} currentActorId="me" messages={[message]} />);
    const image = screen.getByRole('img', { name: 'Damaged.png' });
    expect(image).toHaveAttribute('loading', 'lazy');
    fireEvent.error(image);
    expect(screen.queryByRole('img', { name: 'Damaged.png' })).not.toBeInTheDocument();
    expect(screen.getByText(/Damaged.png.*cloud_attachment_placeholder/)).toBeInTheDocument();
  });

  it('does not print encoded bytes in an authoritative failed image bubble', () => {
    const content = 'data:image/png;base64,YWJjZA==';
    const message = { ...item('failed-image', 'a', content), kind: 'image', status: 'failed' };
    render(<CloudMessageTimeline conversationId="a" actorMap={actorMap} currentActorId="me" messages={[message]} />);
    const failed = screen.getByRole('alert');
    expect(failed).not.toHaveTextContent(content);
    expect(screen.getByRole('img', { name: 'inline-image' })).toHaveAttribute('src', content);
    expect(screen.queryByRole('button', { name: 'retry' })).not.toBeInTheDocument();
  });
});

it('presents read aloud only for a settled visible message from another actor in the live timeline', () => {
  const messages = [
    { ...item('settled'), senderActorId: 'peer' },
    { ...item('queued'), senderActorId: 'peer', status: 'queued' },
    { ...item('failed'), senderActorId: 'peer', status: 'failed' },
    { ...item('deleted'), senderActorId: 'peer', deletedAt: '2027-01-01' },
    { ...item('mine') },
  ];
  const args = { conversationId: 'a', actorMap, currentActorId: 'me', messages };
  const view = render(<CloudMessageTimeline {...args} />);
  expect(screen.getAllByTestId('tts-control')).toHaveLength(1);
  expect(screen.getByTestId('tts-control')).toHaveTextContent('message settled');
  expect(screen.getByTestId('tts-control')).toHaveAttribute('data-mode', 'cloud');
  view.rerender(<CloudMessageTimeline {...args} restoredCursor={0} />);
  expect(screen.queryByTestId('tts-control')).not.toBeInTheDocument();
});
