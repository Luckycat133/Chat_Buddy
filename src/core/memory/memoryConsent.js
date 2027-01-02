/** Local, per-character consent. No legacy row or archive is evidence
 * that a user agreed to new durable capture. Device-local consent is not
 * portable data, and changing it never rewrites existing memory records. */
import { withLocalBackupOperation } from '../../config/localBackupStore.js';
import { MEMORY_CONSENT_PREFIX, memoryConsentId, notifyMemoryChanged } from './memoryAuthority.js';

let sequence = 0;
const keyFor = id => MEMORY_CONSENT_PREFIX + encodeURIComponent(id);
const validId = id => typeof id === 'string' && Boolean(id.trim());
const epoch = () => `${crypto.randomUUID()}-${Date.now().toString(36)}-${++sequence}`;
export const isMemoryConsentKey = key => typeof key === 'string' && key.startsWith(MEMORY_CONSENT_PREFIX);

export function getMemoryConsent(characterId) {
    if (!validId(characterId)) return null;
    try {
        const value = JSON.parse(localStorage.getItem(keyFor(characterId)));
        if (value?.version !== 1 || typeof value.epoch !== 'string' || !value.epoch ||
            !Number.isSafeInteger(value.enabledAt) || value.enabledAt <= 0 ||
            !Number.isSafeInteger(value.captureAfter) || value.captureAfter < value.enabledAt) return null;
        return { ...value, share: value.share === true };
    } catch { return null; }
}
/** Snapshot only explicit valid device decisions. An inaccessible or unknown
 * consent catalog never authorizes an optional startup scan. */
export function listMemoryConsentEpochs() {
    const result = new Map();
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const id = memoryConsentId(localStorage.key(i));
            const consent = id && getMemoryConsent(id);
            if (consent) result.set(id, consent.epoch);
        }
        return result;
    } catch { return new Map(); }
}
export function memoryEpochMatches(characterId, expected) {
    return Boolean(expected && getMemoryConsent(characterId)?.epoch === expected);
}
export function memoryEpochsCurrent(epochs) {
    return !epochs || [...epochs].every(([id, epochValue]) => memoryEpochMatches(id, epochValue));
}

/** Explicitly disabled persona capability cannot be overridden by consent.
 * Historical social companions have no flags and can be opted in by the
 * user. Task assistants still require their existing explicit capability. */
export function supportsLocalMemory(persona) {
    if (!validId(persona?.id) || persona.memory?.enabled === false || persona.memory?.longTermEnabled === false) return false;
    return persona.agentType !== 'task-specialist' || (persona.memory?.enabled === true && persona.memory?.longTermEnabled === true);
}

export function getCaptureEpoch(characterId, message) {
    const consent = getMemoryConsent(characterId);
    if (!consent || message?.senderId !== 'user-me' || message.recalled || typeof message.content !== 'string') return null;
    const stamp = typeof message.timestamp === 'number' ? message.timestamp :
        typeof message.timestamp === 'string' ? Date.parse(message.timestamp) : NaN;
    return Number.isFinite(stamp) && stamp >= consent.captureAfter ? consent.epoch : null;
}

function writeConsent(characterId, record) {
    localStorage.setItem(keyFor(characterId), JSON.stringify(record));
}
function removeConsent(characterId) {
    localStorage.removeItem(keyFor(characterId));
}
/** A successful explicit consent change is exclusive with short native
 * memory mutations. If a mutation owns the guard, report busy; never
 * acknowledge a withdrawal while an earlier write can still commit. */
export async function setMemoryConsent(characterId, enabled) {
    if (!validId(characterId)) throw new Error('memory_character_required');
    const consent = await withLocalBackupOperation(() => {
        const previous = getMemoryConsent(characterId);
        if (!enabled) { removeConsent(characterId); return null; }
        if (previous) return previous;
        const now = Date.now();
        const record = { version: 1, enabledAt: now, captureAfter: now, epoch: epoch(), share: false };
        writeConsent(characterId, record);
        return record;
    });
    notifyMemoryChanged(characterId, { invalidated: true });
    return consent;
}
export async function setMemorySharingConsent(characterId, share) {
    if (!validId(characterId)) throw new Error('memory_character_required');
    const consent = await withLocalBackupOperation(() => {
        const previous = getMemoryConsent(characterId);
        if (!previous) throw new Error('memory_consent_required');
        const next = { ...previous, share: share === true, epoch: epoch() };
        writeConsent(characterId, next);
        return next;
    });
    notifyMemoryChanged(characterId, { invalidated: true });
    return consent;
}

/** Called while the caller owns its existing database/maintenance guard,
 * before destructive writes. Rotate the current device's epoch so a
 * cooperating tab cannot refill deleted/restored data even if its
 * notification hasn't arrived yet. A failed rotation disables consent if
 * possible rather than leaving the former epoch authoritative. */
export function rotateMemoryConsent(characterId, { disable = false } = {}) {
    const previous = getMemoryConsent(characterId);
    if (!previous) return;
    if (disable) {
        try { removeConsent(characterId); }
        catch { writeConsent(characterId, { version: 1, enabledAt: 0 }); }
        return;
    }
    try {
        writeConsent(characterId, { ...previous, captureAfter: Math.max(previous.captureAfter, Date.now()), epoch: epoch() });
    } catch {
        removeConsent(characterId);
    }
}
export function rotateAllMemoryConsents(options = {}) {
    const ids = [];
    for (let i = 0; i < localStorage.length; i++) {
        const id = memoryConsentId(localStorage.key(i));
        if (id) ids.push(id);
    }
    for (const id of ids) rotateMemoryConsent(id, options);
}
