import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ recall: vi.fn() }));
vi.mock('./MemoryStore', () => ({ memoryStore: { getRelevantFacts: mocks.recall } }));
import { requestMemory } from './MemoryExchange';
import { setMemoryConsent, setMemorySharingConsent } from './memoryConsent';
const requester = { id: 'ai-1', name: 'One', memory: { enabled: true, longTermEnabled: true } };
const target = { id: 'ai-2', name: 'Two' };
beforeEach(async () => {
    localStorage.clear(); mocks.recall.mockReset().mockResolvedValue([{ fact: 'Synthetic private fact' }]);
});
it('R28 no implicit cross-character sharing, even with existing requester capability and local capture consent', async () => {
    await setMemoryConsent(requester.id, true);
    await setMemoryConsent(target.id, true);
    expect(await requestMemory(requester.id, target.name, 'topic', [requester, target])).toContain('consent is not enabled');
    expect(mocks.recall).not.toHaveBeenCalled();
});
it('R28 existing capability and both explicit consents only read the named target library', async () => {
    await setMemoryConsent(requester.id, true);
    await setMemoryConsent(target.id, true);
    await setMemorySharingConsent(target.id, true);
    expect(await requestMemory(requester.id, target.name, 'topic', [requester, target])).toContain('Synthetic private fact');
    expect(mocks.recall).toHaveBeenCalledWith(target.id, 8);
    mocks.recall.mockClear();
    expect(await requestMemory(requester.id, target.name, 'topic', [requester, target, { ...target, id: 'ambiguous' }])).toContain('unavailable');
    expect(mocks.recall).not.toHaveBeenCalled();
});
it('R28 a late memory exchange response is withdrawn when the target disables sharing', async () => {
    await setMemoryConsent(requester.id, true);
    await setMemoryConsent(target.id, true);
    await setMemorySharingConsent(target.id, true);
    let release; mocks.recall.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = requestMemory(requester.id, target.name, 'topic', [requester, target]);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await setMemorySharingConsent(target.id, false);
    release([{ fact: 'Former shared fact' }]);
    expect(await pending).not.toContain('Former shared fact');
});
