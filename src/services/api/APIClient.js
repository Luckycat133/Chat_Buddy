/**
 * Infrastructure Layer: API Client
 * Centralized HTTP request handling with retry logic, timeouts, and error normalization.
 * Designed to replace ad-hoc fetch calls in ChatService and PerplexityService.
 */
class APIClient {
    /**
     * @param {Object} config
     * @param {string} config.baseURL - Base URL for all requests
     * @param {Object} config.headers - Default headers
     * @param {number} config.timeout - Timeout in ms (default 30000)
     * @param {number} config.maxRetries - Default retry count (default 0)
     */
    constructor(config = {}) {
        this.baseURL = config.baseURL || '';
        this.headers = config.headers || {
            'Content-Type': 'application/json'
        };
        this.timeout = config.timeout || 30000;
        this.maxRetries = config.maxRetries || 0;
    }

    /**
     * Set the Authorization header token
     * @param {string} token 
     */
    setAuthToken(token) {
        if (token) {
            this.headers['Authorization'] = `Bearer ${token}`;
        } else {
            delete this.headers['Authorization'];
        }
    }

    async get(endpoint, options = {}) {
        return this.request(endpoint, { ...options, method: 'GET' });
    }

    async post(endpoint, body, options = {}) {
        return this.request(endpoint, { ...options, method: 'POST', body: JSON.stringify(body) });
    }

    async put(endpoint, body, options = {}) {
        return this.request(endpoint, { ...options, method: 'PUT', body: JSON.stringify(body) });
    }

    async delete(endpoint, options = {}) {
        return this.request(endpoint, { ...options, method: 'DELETE' });
    }

    /**
     * Core request method
     */
    async request(endpoint, options = {}) {
        const url = this._buildUrl(endpoint);
        const config = {
            method: options.method || 'GET',
            headers: { ...this.headers, ...options.headers },
            body: options.body,
            signal: options.signal // Allow external abort controller
        };

        const retries = options.retries ?? this.maxRetries;

        return this._fetchWithRetry(url, config, retries);
    }

    _buildUrl(endpoint) {
        if (endpoint.startsWith('http')) return endpoint;

        const base = (this.baseURL || '').trim();
        if (!base) return endpoint;

        const normalizedBase = base.replace(/\/+$/, '');
        const normalizedEndpoint = endpoint
            ? `/${String(endpoint).replace(/^\/+/, '')}`
            : '';

        // If base URL already points to the completions endpoint,
        // avoid appending it twice.
        if (/\/chat\/completions$/i.test(normalizedBase) && normalizedEndpoint === '/chat/completions') {
            return normalizedBase;
        }

        return `${normalizedBase}${normalizedEndpoint}`;
    }

    async _fetchWithRetry(url, config, retries) {
        for (let attempt = 0; ; attempt++) {
            config.signal?.throwIfAborted();
            const controller = new AbortController();
            const abort = () => controller.abort(config.signal.reason);
            config.signal?.addEventListener('abort', abort, { once: true });
            const timeoutId = setTimeout(() => controller.abort(), this.timeout);
            let waitTime = 1000;
            let response;
            try {
                response = await fetch(url, { ...config, signal: controller.signal });
                if (attempt >= retries || (response.status !== 429 && response.status < 500)) {
                    return response;
                }
                if (response.status === 429) waitTime = 1000 * (attempt + 1) + Math.random() * 500;
            } catch (error) {
                if (controller.signal.aborted || error.name === 'AbortError' || attempt >= retries) throw error;
            } finally {
                clearTimeout(timeoutId);
                config.signal?.removeEventListener('abort', abort);
            }
            // Only intermediate responses are discarded; the final body belongs to the caller.
            // A broken error body must not replace the request's retry outcome.
            if (response?.body) void response.body.cancel().catch(() => {});
            await waitForRetry(waitTime, config.signal);
        }
    }
}

// A cancelled request must also stop while no fetch is active.
function waitForRetry(delay, signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const finish = () => {
            signal?.removeEventListener('abort', abort);
            resolve();
        };
        const timer = setTimeout(finish, delay);
        const abort = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            reject(signal.reason);
        };
        signal?.addEventListener('abort', abort, { once: true });
    });
}

export default APIClient;
