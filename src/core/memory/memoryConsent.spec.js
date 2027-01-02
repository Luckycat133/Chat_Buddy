import { beforeEach, expect, it, vi } from 'vitest';
import { getMemoryConsent, isMemoryConsentKey, memoryEpochMatches, rotateAllMemoryConsents, setMemoryConsent, setMemorySharingConsent, supportsLocalMemory } from './memoryConsent';
import { MEMORY_CONSENT_PREFIX } from './memoryAuthority';
import { buildWebV2Backup, importData } from '../../config/backupStorage';

beforeEach(() => localStorage.clear());

it('R28 the device has no implied consent; role flags are capability rather than approval', async () => {
    expect(getMemoryConsent('actor-a')).toBeNull();
    expect(supportsLocalMemory({ id: 'actor-a', agentType: 'task-specialist', memory: { enabled: true, longTermEnabled: true } })).toBe(true);
    expect(getMemoryConsent('actor-a')).toBeNull();
    expect(supportsLocalMemory({ id: 'actor-a', agentType: 'task-specialist' })).toBe(false);
    expect(supportsLocalMemory({ id: 'actor-a', memory: { enabled: false } })).toBe(false);
    const record = await setMemoryConsent('actor-a', true);
    expect(record.share).toBe(false);
    expect(getMemoryConsent('actor-b')).toBeNull();
    const share = await setMemorySharingConsent('actor-a', true);
    expect(share.share).toBe(true);
    expect(memoryEpochMatches('actor-a', record.epoch)).toBe(false);
    await setMemoryConsent('actor-a', false);
    expect(getMemoryConsent('actor-a')).toBeNull();
});
it('R28 rotation retains an explicit current choice but revokes every prior device epoch', async () => {
    const before = await setMemoryConsent('actor-a', true);
    await setMemorySharingConsent('actor-a', true);
    const other = await setMemoryConsent('actor-b', true);
    rotateAllMemoryConsents();
    expect(getMemoryConsent('actor-a')).toMatchObject({ enabledAt: before.enabledAt, share: true });
    expect(memoryEpochMatches('actor-b', other.epoch)).toBe(false);
    expect(getMemoryConsent('actor-c')).toBeNull();
    rotateAllMemoryConsents({ disable: true });
    expect(getMemoryConsent('actor-a')).toBeNull();
    expect(getMemoryConsent('actor-b')).toBeNull();
});
it('R28 local storage failure cannot acknowledge an uncommitted consent choice', async () => {
    await setMemoryConsent('actor-b', true);
    const original = window.localStorage.setItem;
    const spy = vi.spyOn(window.localStorage, 'setItem').mockImplementation(function (key, value) {
        if (isMemoryConsentKey(key) && key.endsWith('actor-a')) throw new Error('synthetic quota');
        return original.call(this, key, value);
    });
    try {
        await expect(setMemoryConsent('actor-a', true)).rejects.toThrow('synthetic quota');
        expect(getMemoryConsent('actor-a')).toBeNull();
        expect(getMemoryConsent('actor-b')).not.toBeNull();
    } finally { spy.mockRestore(); }
});
it('R28 backups neither export device consent nor silently activate an opted-in policy from an archive', async () => {
    const existing = await setMemoryConsent('actor-a', true);
    const exported = await buildWebV2Backup({ requireComplete: false });
    expect(Object.keys(exported.localStorage).filter(isMemoryConsentKey)).toEqual([]);
    const forgedPortableConsent = { ...existing, share: true };
    const file = new File([JSON.stringify({ _meta: { app: 'Chat Buddy', version: 2 }, localStorage: {
        [MEMORY_CONSENT_PREFIX + 'actor-b']: forgedPortableConsent, 'chat-buddy-lang': 'en',
    }, indexedDB: {} })], 'synthetic.json', { type: 'application/json' });
    await importData(file);
    expect(getMemoryConsent('actor-b')).toBeNull();
    expect(getMemoryConsent('actor-a')).toEqual(existing);
    expect(localStorage.getItem('chat-buddy-lang')).toBe('"en"');
});

it('R28 an unchanged explicitly chosen local role keeps consent while a same-ID replacement does not inherit it', async () => {
    const beforeA = { id: 'custom-social-a', name: 'Original', personality: 'Old identity', isCustom: true };
    const beforeB = { id: 'custom-social-b', name: 'Unchanged', personality: 'Current identity', isCustom: true };
    localStorage.setItem('chat-buddy-custom-personas', JSON.stringify([beforeA, beforeB]));
    await setMemoryConsent(beforeA.id, true);
    const consentB = await setMemoryConsent(beforeB.id, true);
    const file = new File([JSON.stringify({ _meta: { app: 'Chat Buddy', version: 2 }, localStorage: {
        'chat-buddy-custom-personas': [{ ...beforeA, name: 'Replacement', personality: 'Different identity' }, beforeB],
    }, indexedDB: {} })], 'synthetic.json', { type: 'application/json' });
    await importData(file);
    expect(getMemoryConsent(beforeA.id)).toBeNull();
    expect(getMemoryConsent(beforeB.id)).toEqual(consentB);
});

it('R28 an explicit consent withdrawal cannot report success while an earlier cooperating memory mutation is outstanding', async () => {
    const { withLocalDataMutation } = await import('../../config/localBackupStore');
    const original = await setMemoryConsent('actor-a', true);
    let release, entered;
    const ready = new Promise(resolve => { entered = resolve; });
    const pending = withLocalDataMutation(async () => { entered(); await new Promise(resolve => { release = resolve; }); });
    await ready;
    try {
        await expect(setMemoryConsent('actor-a', false)).rejects.toThrow('local_data_busy');
        expect(getMemoryConsent('actor-a')).toEqual(original);
    } finally { release(); await pending; }
    await setMemoryConsent('actor-a', false);
    expect(getMemoryConsent('actor-a')).toBeNull();
});
