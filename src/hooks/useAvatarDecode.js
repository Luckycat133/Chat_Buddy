import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { decodeAvatarFile } from '../utils/avatarImage';

/** Each selection has one abortable lifetime. Presets, replacement inputs,
 * close and unmount all invalidate old reader/decoder continuations. */
export function useAvatarDecode(limit) {
    const owner = useRef(null);
    const mounted = useRef(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const cancel = useCallback(() => {
        const old = owner.current;
        owner.current = null;
        old?.abort();
        if (mounted.current) { setBusy(false); setError(null); }
    }, []);
    useLayoutEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; cancel(); };
    }, [cancel]);
    const select = useCallback(async (file, publish) => {
        cancel();
        if (!file || !mounted.current) return;
        const controller = new AbortController();
        owner.current = controller;
        setBusy(true);
        const current = () => mounted.current && owner.current === controller && !controller.signal.aborted;
        try {
            const decoded = await decodeAvatarFile(file, limit, controller.signal);
            if (current()) publish(decoded);
        } catch (err) {
            if (current()) setError(err?.message || 'avatar_decode_failed');
        } finally {
            if (current()) { owner.current = null; setBusy(false); }
        }
    }, [cancel, limit]);
    return { busy, error, select, cancel };
}
