import { expect } from '@playwright/test';

export const MAINTENANCE_LOCK = 'chat-buddy:local-backup-maintenance';

/** Ordinary Settings backups must be submitted after the real startup
 * activity releases its native maintenance permit. Observe both held and
 * pending requests. This is not a sleep, operation retry, or a longer
 * assertion deadline; the separate contention scenarios bypass this gate
 * and still verify the app truthfully rejects a conflicting command. */
export async function expectLocalDataReady(page) {
    await expect(page.locator('input[type=file][accept=".json"]')).toBeEnabled();
    await expect.poll(() => page.evaluate(async name => {
        const count = async () => {
            const snapshot = await navigator.locks.query();
            return snapshot.held.concat(snapshot.pending).filter(lock => lock.name === name).length;
        };
        const first = await count();
        if (first) return first;
        // Re-read after a task boundary so the assertion cannot pass in the
        // synchronous gap between an initial read and its queued lock call.
        await new Promise(resolve => setTimeout(resolve, 0));
        return count();
    }, MAINTENANCE_LOCK)).toBe(0);
}
