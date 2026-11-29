import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let MermaidElk;

const workers = vi.hoisted(() => []);
vi.mock('elkjs/lib/elk-worker.min.js?worker', () => ({
    default: class {
        constructor() {
            this.messages = [];
            this.listeners = {};
            this.terminate = vi.fn();
            workers.push(this);
        }
        postMessage(message) { this.messages.push(message); }
        addEventListener(name, listener) { this.listeners[name] = listener; }
        reply(message, value) { this.onmessage({ data: { id: message.id, ...value } }); }
    },
}));

describe('Mermaid ELK worker lifecycle', () => {
    beforeEach(async () => {
        workers.length = 0;
        vi.useFakeTimers();
        vi.resetModules();
        ({ default: MermaidElk } = await import('./mermaidElk'));
    });
    afterEach(async () => { await vi.advanceTimersByTimeAsync(5_000); vi.useRealTimers(); });

    it('passes JSON graph/options through the official API and retires an idle worker', async () => {
        const elk = new MermaidElk();
        const input = { id: 'graph', children: [{ id: 'a', width: 40, height: 20, intersect: () => {} }] };
        const jsonInput = { id: 'graph', children: [{ id: 'a', width: 40, height: 20 }] };
        const output = { ...jsonInput, width: 64, height: 44 };
        const options = { layoutOptions: { 'elk.algorithm': 'layered' } };
        const result = elk.layout(input, options);
        await vi.advanceTimersByTimeAsync(0);
        const worker = workers[0];
        expect(worker.messages[1]).toMatchObject({ cmd: 'layout', graph: jsonInput, layoutOptions: options.layoutOptions });
        worker.reply(worker.messages[0], { data: null });
        worker.reply(worker.messages[1], { data: output });
        await vi.advanceTimersByTimeAsync(0);
        await expect(result).resolves.toEqual(output);
        expect(input.children[0].intersect).toBeTypeOf('function');
        expect(worker.terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('terminates a failed layout and retains the original layout error', async () => {
        const result = new MermaidElk().layout({ id: 'invalid' });
        const rejection = expect(result).rejects.toMatchObject({ message: 'Unsupported graph' });
        await vi.advanceTimersByTimeAsync(0);
        const worker = workers[0];
        worker.reply(worker.messages[1], { error: { message: 'Unsupported graph' } });
        await vi.advanceTimersByTimeAsync(0);
        await rejection;
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('terminates a worker that does not answer before the deadline', async () => {
        const result = new MermaidElk().layout({ id: 'stalled' });
        const rejection = expect(result).rejects.toThrow('Diagram layout timed out');
        await vi.advanceTimersByTimeAsync(5_000);
        await rejection;
        expect(workers[0].terminate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('terminates when a worker cannot load or crashes', async () => {
        const result = new MermaidElk().layout({ id: 'worker-error' });
        const rejection = expect(result).rejects.toThrow('Diagram layout worker failed');
        await vi.advanceTimersByTimeAsync(0);
        workers[0].listeners.error();
        await rejection;
        expect(workers[0].terminate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('serializes concurrent diagrams on one worker and keeps their results separate', async () => {
        const first = new MermaidElk().layout({ id: 'first' });
        const second = new MermaidElk().layout({ id: 'second' });
        await vi.advanceTimersByTimeAsync(0);
        expect(workers).toHaveLength(1);
        const worker = workers[0];
        expect(worker.messages.map(m => m.cmd)).toEqual(['register', 'layout']);
        worker.reply(worker.messages[1], { data: { id: 'first', width: 10 } });
        await vi.advanceTimersByTimeAsync(0);
        await expect(first).resolves.toEqual({ id: 'first', width: 10 });
        expect(workers).toHaveLength(1);
        expect(worker.messages[2].graph.id).toBe('second');
        worker.reply(worker.messages[2], { data: { id: 'second', width: 20 } });
        await vi.advanceTimersByTimeAsync(0);
        await expect(second).resolves.toEqual({ id: 'second', width: 20 });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('replaces a timed-out worker before accepting the next queued diagram', async () => {
        const first = new MermaidElk().layout({ id: 'stalled' });
        const rejection = expect(first).rejects.toThrow('Diagram layout timed out');
        const second = new MermaidElk().layout({ id: 'recovery' });
        await vi.advanceTimersByTimeAsync(5_000);
        await rejection;
        expect(workers).toHaveLength(2);
        expect(workers[0].terminate).toHaveBeenCalledTimes(1);
        const worker = workers[1];
        worker.reply(worker.messages[1], { data: { id: 'recovery', width: 30 } });
        await vi.advanceTimersByTimeAsync(0);
        await expect(second).resolves.toEqual({ id: 'recovery', width: 30 });
    });
});
