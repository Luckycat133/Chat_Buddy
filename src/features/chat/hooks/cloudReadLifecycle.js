/** Cancel and settle the view request even if a transport/refresh ignores the
 * AbortSignal or a response body never finishes. Late work is still fenced
 * by the lifetime's request identity. */
export function boundedCloudRead(controller, timeoutMs, work, expire) {
    let settle;
    const abandoned = new Promise(resolve => { settle = resolve; });
    const onAbort = () => settle();
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const deadline = setTimeout(expire, timeoutMs);
    return Promise.race([work(), abandoned]).finally(() => {
        clearTimeout(deadline);
        controller.signal.removeEventListener('abort', onAbort);
    });
}

