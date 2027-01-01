import { cloudAccountChangedEvent } from '../../api/cloud-session';
import { readCloudAccountScope } from '../chat/hooks/useCloudConversationScope';
import { boundedCloudRead } from '../chat/hooks/cloudReadLifecycle';
import { readCloudContacts, resolveContactOperation } from './cloudContactsService';

const DEADLINE_MS = 30_000;
const unavailable = () => ({ success: false, error: 'Cloud contacts unavailable' });

/** In-memory, account/backend-bound projection and one authoritative mutation
 * at a time. Reads never bootstrap a session or persist a local contact cache. */
export function createCloudContactsSession(scope, viewerId) {
    const listeners = new Set();
    let active = false, generation = 0, reading = null, writing = null;
    const initial = () => ({ generation, status: scope ? 'loading' : 'signedOut', snapshot: null,
        error: null, notice: null, uncertain: false, busy: false });
    let state = initial();

    function publish(update) {
        state = { ...state, ...update, generation, busy: Boolean(reading || writing) };
        for (const listener of listeners) listener();
    }
    function current(expected = generation) {
        return active && Boolean(scope && viewerId) && expected === generation && readCloudAccountScope() === scope;
    }
    function invalidate() {
        ++generation;
        reading?.controller.abort();
        writing?.controller.abort();
        reading = null;
        writing = null;
        publish(initial());
    }
    function replacement() {
        invalidate();
        if (current()) void refresh();
    }
    function refresh() {
        if (!current() || writing) return Promise.resolve(false);
        if (reading) return reading.promise;
        const expected = generation, controller = new AbortController();
        const job = { controller, promise: null };
        reading = job;
        const valid = () => current(expected) && reading === job && !controller.signal.aborted;
        publish({ status: 'loading', snapshot: null, error: null });
        const fail = error => {
            if (!valid()) return false;
            reading = null;
            publish({ status: 'error', snapshot: null, error: error?.message || 'Could not load cloud contacts' });
            controller.abort(); // stop sibling directory/relationship/request reads
            return false;
        };
        job.promise = boundedCloudRead(controller, DEADLINE_MS, async () => {
            try {
                const snapshot = await readCloudContacts(viewerId, controller.signal);
                if (!valid()) return false;
                reading = null;
                publish({ status: 'ready', snapshot, error: null, uncertain: false });
                return true;
            } catch (error) { return fail(error); }
        }, () => { fail(new Error('Cloud contacts request timed out')); controller.abort(); }).then(result => result === true);
        return job.promise;
    }
    function mutate(expected, intent) {
        if (!current(expected) || reading || state.status !== 'ready') return Promise.resolve(unavailable());
        const operation = resolveContactOperation(state.snapshot, intent);
        if (!operation) return Promise.resolve(unavailable());
        if (writing) return writing.signature === operation.signature ? writing.promise : Promise.resolve(unavailable());
        const controller = new AbortController();
        const job = { controller, signature: operation.signature, promise: null, outcome: null };
        writing = job;
        const valid = () => current(expected) && writing === job && !controller.signal.aborted;
        publish({ error: null, notice: null, uncertain: false });
        const fail = error => {
            if (!valid()) return unavailable();
            writing = null;
            const uncertain = !error?.status || error.status >= 500;
            const message = error?.message || 'Cloud contact action failed';
            // No optimistic relationship or synthetic success. Require a
            // fresh snapshot before another action, even for a conflict or
            // ambiguous response. Never automatically retry a write.
            job.outcome = { success: false, uncertain, error: message };
            publish({ status: 'error', snapshot: null, error: message, uncertain });
            return job.outcome;
        };
        job.promise = boundedCloudRead(controller, DEADLINE_MS, async () => {
            try {
                const receipt = await operation.execute(controller.signal);
                if (!valid()) return unavailable();
                writing = null;
                // Receipt alone is not a complete relationship/request
                // projection. Reconcile all three existing server lists.
                publish({ status: 'loading', snapshot: null, notice: receipt });
                return { success: true, receipt };
            } catch (error) { return fail(error); }
        }, () => { fail(new Error('Cloud contact action timed out')); controller.abort(); }).then(async result => {
            if (!result?.success) return result ?? job.outcome ?? unavailable();
            if (!current(expected)) return unavailable();
            // Independent read deadline: an acknowledged write must not be
            // mistaken for an unconfirmed write if its refresh is slow.
            const refreshed = await refresh();
            return current(expected) ? { ...result, refreshed } : unavailable();
        });
        return job.promise;
    }
    return {
        getSnapshot: () => state,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        connect() { active = true; globalThis.addEventListener(cloudAccountChangedEvent, replacement); },
        disconnect() { active = false; globalThis.removeEventListener(cloudAccountChangedEvent, replacement); invalidate(); },
        refresh, mutate,
    };
}
