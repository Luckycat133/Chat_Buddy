import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CloudMessageTimeline from './CloudMessageTimeline';

vi.mock('../../../../context/LanguageContext', () => ({
  useLanguage: () => ({ language: 'en', t: key => key }),
}));
vi.mock('../TTSButton', () => ({ default: () => null }));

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

});
