/** Existing local MEMORY_REQUEST capability. Distinct character libraries
 * are private by default; the caller's old capability alone is not consent
 * to share another character's remembered facts. */
import { memoryStore } from './MemoryStore';
import { captureMemoryScope } from './memoryAuthority';
import { getMemoryConsent, memoryEpochMatches, supportsLocalMemory } from './memoryConsent';

export async function requestMemory(requesterId, targetName, topic, personas) {
    try {
        const requester = personas.find(p => p.id === requesterId);
        const matches = typeof targetName === 'string' ? personas.filter(p => typeof p.name === 'string' && p.name.toLowerCase() === targetName.toLowerCase()) : [];
        if (matches.length !== 1) return `[Memory exchange failed: Character "${targetName}" was not found or is unavailable.]`;
        const target = matches[0];
        if (target.id === requesterId) return '[Memory exchange ignored: Cannot request memory from yourself.]';
        const requesterConsent = getMemoryConsent(requesterId), targetConsent = getMemoryConsent(target.id);
        if (!supportsLocalMemory(requester) || requester?.memory?.enabled !== true || requester.memory.longTermEnabled !== true ||
            !supportsLocalMemory(target) || !requesterConsent || !targetConsent?.share) {
            return '[Local memory exchange unavailable: the required character consent is not enabled.]';
        }
        const epochs = new Map([[requesterId, requesterConsent.epoch], [target.id, targetConsent.epoch]]);
        const capture = captureMemoryScope(epochs.keys(), undefined, id => memoryEpochMatches(id, epochs.get(id)));
        try {
            const facts = await memoryStore.getRelevantFacts(target.id, 8);
            if (!capture.isCurrent(requesterId) || !capture.isCurrent(target.id)) {
                return '[Local memory exchange unavailable: the required character consent is not enabled.]';
            }
            const valid = facts.filter(fact => typeof fact?.fact === 'string').slice(0, 6);
            if (!valid.length) return `[${target.name} has no saved user memories relevant to "${topic}" yet.]`;
            const memoryLines = valid.map(fact => `• ${fact.fact.slice(0, 160)}`).join('\n');
            return `[Local memories shared by ${target.name} with ${requester.name}]\n${memoryLines}`;
        } finally { capture.release(); }
    } catch (err) {
        console.warn('[MemoryExchange] requestMemory failed silently:', err);
        return '[Memory exchange encountered an error and could not complete.]';
    }
}
