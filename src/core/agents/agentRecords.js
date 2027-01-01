/** The existing browser-local task assistant record is authoritative only
 * inside its old IndexedDB store. Projection never rewrites historical rows. */
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const safeId = value => nonempty(value) && value.length <= 512 && ![...value].some(char => char.charCodeAt(0) < 32) &&
    value !== 'user-me' && !Object.hasOwn(Object.prototype, value) && value !== 'prototype';
export const isCustomAgentId = id => typeof id === 'string' && id.startsWith('custom-agent-');
const strings = value => Array.isArray(value) ? [...new Set(value.filter(nonempty))] : [];
const text = (value, fallback = '') => typeof value === 'string' ? value : fallback;
const defaultColor = 'from-blue-500 to-cyan-400';
const defaultResponse = { min: 2000, max: 4000 };
const defaultRead = { min: 1000, max: 2000 };
function delay(value, fallback) {
    return object(value) && Number.isFinite(value.min) && Number.isFinite(value.max) && value.min >= 0 && value.max >= value.min
        ? value : fallback;
}

/** Compare the original structured-cloned record, not just a timestamp or
 * displayed fields. A newer import may reuse both an ID and an updatedAt. */
export function sameAgentRecord(a, b, seen = new WeakMap()) {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
    if (a instanceof ArrayBuffer || b instanceof ArrayBuffer || ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
        if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
        const bytes = v => v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
        const aa = bytes(a), bb = bytes(b);
        return aa.every((value, index) => value === bb[index]);
    }
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a) && a.length !== b.length) return false;
    if (!Array.isArray(a) && (![Object.prototype, null].includes(Object.getPrototypeOf(a)) || ![Object.prototype, null].includes(Object.getPrototypeOf(b)))) return false;
    if (seen.has(a)) return seen.get(a) === b;
    seen.set(a, b);
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameAgentRecord(a[key], b[key], seen));
}

export function isLocalTaskAgentRecord(row) {
    if (!object(row) || !safeId(row.id) || !nonempty(row.name) || row.isCustom === false ||
        (row.agentType != null && row.agentType !== 'task-specialist')) return false;
    // Historical generated IDs are recognizable even when a legacy export
    // omitted the defaults. Older explicitly marked imported task IDs remain
    // usable without granting any built-in identity to a stored row.
    return isCustomAgentId(row.id) || (row.isCustom === true && row.agentType === 'task-specialist');
}

export function projectAgentCatalog(rows, basePersonas = []) {
    const reserved = new Set(basePersonas.map(persona => persona?.id));
    const entries = [];
    let rejected = 0, adjusted = 0;
    for (const raw of rows) {
        if (!isLocalTaskAgentRecord(raw) || reserved.has(raw.id)) { rejected++; continue; }
        reserved.add(raw.id);
        // The editor owns the original receipt, not a nested object that a
        // running persona might mutate. IDB values are structured-cloneable.
        let source;
        try { source = structuredClone(raw); } catch { rejected++; continue; }
        const skills = strings(source.skills);
        const tools = Array.isArray(source.tools) ? source.tools.filter(tool => object(tool) && nonempty(tool.name)) : [];
        const agent = {
            ...source,
            name: raw.name,
            name_zh: nonempty(raw.name_zh) ? raw.name_zh : raw.name,
            personality: text(raw.personality),
            personality_zh: text(raw.personality_zh),
            style: text(raw.style),
            systemPrompt: text(raw.systemPrompt),
            avatar: typeof raw.avatar === 'string' ? raw.avatar : null,
            color: nonempty(raw.color) ? raw.color : defaultColor,
            skills,
            interests: strings(raw.interests),
            interests_zh: strings(raw.interests_zh),
            agentType: 'task-specialist', category: 'custom', isCustom: true,
            responseDelay: delay(source.responseDelay, { ...defaultResponse }), readDelay: delay(source.readDelay, { ...defaultRead }),
            typingSpeed: text(raw.typingSpeed, 'normal'),
            // No tool or memory authority is inferred for a previously absent
            // flag. Preserve explicit valid old settings; never add a tool.
            tools, toolsEnabled: raw.toolsEnabled === true,
            memory: object(source.memory) ? { ...source.memory, enabled: source.memory.enabled === true, longTermEnabled: source.memory.longTermEnabled === true } : undefined,
            schedule: object(source.schedule) ? source.schedule : undefined,
        };
        if ((raw.skills != null && (!Array.isArray(raw.skills) || skills.length !== raw.skills.length)) ||
            (raw.personality != null && typeof raw.personality !== 'string') ||
            (raw.systemPrompt != null && typeof raw.systemPrompt !== 'string') ||
            (raw.color != null && typeof raw.color !== 'string')) adjusted++;
        entries.push({ agent, raw });
    }
    return { entries, rejected, adjusted };
}

/** Only the existing editor fields are writable; imported metadata, avatar,
 * original ID and creation timestamp survive a subsequent legitimate edit. */
export function agentRecordFromDraft(draft, id, previous = null, now = Date.now()) {
    if (!nonempty(draft?.name)) throw new Error('agent_name_required');
    if (!nonempty(draft?.systemPrompt)) throw new Error('agent_prompt_required');
    const name = draft.name.trim();
    return {
        ...(previous || { agentType: 'task-specialist', category: 'custom', responseDelay: { ...defaultResponse }, readDelay: { ...defaultRead },
            typingSpeed: 'normal', toolsEnabled: false, tools: [], skills: [] }),
        id,
        name,
        name_zh: text(draft.name_zh).trim() || name,
        personality: text(draft.personality).trim(),
        systemPrompt: draft.systemPrompt.trim(),
        skills: strings(draft.skills),
        color: nonempty(draft.color) ? draft.color : defaultColor,
        isCustom: true,
        createdAt: previous?.createdAt ?? now,
        updatedAt: Number.isSafeInteger(previous?.updatedAt) && previous.updatedAt < Number.MAX_SAFE_INTEGER
            ? Math.max(now, previous.updatedAt + 1) : now,
    };
}
