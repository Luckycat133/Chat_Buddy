import { useCallback, useLayoutEffect, useRef, useState } from 'react';

/** A dialog owns its pending write, not a successor dialog or route. Pending
 * Web Lock acquisition is cancelled when the caller discards the draft. */
export function useFriendDataMutation() {
    const owner = useRef(null);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState(null);
    const cancel = useCallback(() => {
        owner.current?.abort();
        owner.current = null;
        setPending(false);
        setError(null);
    }, []);
    useLayoutEffect(() => () => {
        owner.current?.abort();
        owner.current = null;
    }, []);
    const run = useCallback(async (action, onSuccess) => {
        if (owner.current) return;
        const controller = new AbortController();
        owner.current = controller;
        setPending(true);
        setError(null);
        try {
            const result = await action(controller.signal);
            if (owner.current !== controller) return;
            if (result?.ok) onSuccess?.(result);
            else setError(result?.error || 'friend_data_storage_failed');
        } catch {
            if (owner.current === controller) setError('friend_data_storage_failed');
        } finally {
            if (owner.current === controller) {
                owner.current = null;
                setPending(false);
            }
        }
    }, []);
    return { pending, error, run, cancel };
}
