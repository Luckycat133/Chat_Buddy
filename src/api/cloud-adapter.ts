/**
 * Cloud adapter for the existing browser pipeline. Both typed and raw API
 * calls share one tab-scoped session transport; the feature flag remains off
 * unless explicitly enabled.
 */
import { CloudClient, CloudRequestError } from './client.js';
import { configuredCloudBaseUrl, loadTokensForBase, sessionCloudFetch } from './cloud-session.js';

export {
  clearTokens, cloudAccountChangedEvent, cloudTokensChangedEvent,
  devSignIn, loadTokens, loadTokensForBase, openCloudSession, saveTokens,
  type IssuedTokens,
} from './cloud-session.js';
export { CloudClient, CloudRequestError };

let cached: CloudClient | null = null;

export function buildSessionCloudClient(baseUrl = configuredCloudBaseUrl()): CloudClient {
  return new CloudClient({
    baseUrl,
    getAccessToken: () => loadTokensForBase(baseUrl).accessToken,
    authenticatedFetch: (path, init) => sessionCloudFetch(baseUrl, path, init),
  });
}

export function getCloud(): CloudClient {
  if (!cached) cached = buildSessionCloudClient();
  return cached;
}

export function cloudEnabled(): boolean {
  const flag = import.meta.env.VITE_USE_CLOUD;
  return flag === 'true' || flag === '1';
}

export function authedCloudFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return sessionCloudFetch(getCloud().baseUrl, path, init);
}

/** Backups can refresh an existing identity but never create a demo account. */
export function boundCloudFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return sessionCloudFetch(getCloud().baseUrl, path, init, true);
}
