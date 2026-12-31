/**
 * Cloud bridge — opt-in React context provider that exposes the typed
 * `CloudClient` to the existing UI without a full migration.
 *
 * Existing contexts (FriendContext, SocialContext, etc.) can call
 * `useCloud()` to access the live cloud backend; when
 * `VITE_USE_CLOUD !== 'true'` they keep their current local-only paths.
 *
 * The bridge:
 *   - Signs in via the dev convenience endpoint on first mount.
 *   - Persists tokens in sessionStorage via `cloud-adapter.ts`.
 *   - Exposes `{ client, tokens, actorId, accountId, ready, error }`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { type CloudClient, CloudRequestError } from './client.js';
import {
  cloudEnabled,
  buildSessionCloudClient,
  cloudTokensChangedEvent,
  loadTokensForBase,
  openCloudSession,
  clearTokens,
} from './cloud-adapter.js';

interface CloudBridgeValue {
  ready: boolean;
  error: string | null;
  client: CloudClient;
  tokens: ReturnType<typeof loadTokensForBase>;
  actorId: string | null;
  accountId: string | null;
  signOut: () => void;
}

const Ctx = createContext<CloudBridgeValue | null>(null);

interface ProviderProps {
  children: ReactNode;
  baseUrl?: string;
  displayName?: string;
}

export function CloudBridgeProvider({
  children,
  baseUrl,
  displayName,
}: ProviderProps) {
  const client = useMemo(() => buildSessionCloudClient(baseUrl), [baseUrl]);
  const [tokens, setTokens] = useState(() => loadTokensForBase(client.baseUrl));
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const enabled = cloudEnabled();
  const name =
    displayName ??
    (import.meta.env.VITE_DEMO_DISPLAY_NAME as string | undefined) ??
    'Demo User';

  useEffect(() => {
    const update = () => setTokens(loadTokensForBase(client.baseUrl));
    globalThis.addEventListener(cloudTokensChangedEvent, update);
    return () => globalThis.removeEventListener(cloudTokensChangedEvent, update);
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    async function bootstrap(): Promise<void> {
      if (!enabled) {
        setReady(true);
        return;
      }
      try {
        const session = await openCloudSession(client.baseUrl, { displayName: name });
        session.assertCurrent();
        if (!cancelled) {
          setTokens(loadTokensForBase(client.baseUrl));
          setError(null);
          setReady(true);
        }
      } catch (err) {
        const message = err instanceof CloudRequestError
          ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err);
        if (!cancelled) {
          setError(message);
          setReady(true);
        }
      }
    }
    void bootstrap();
    return () => { cancelled = true; };
  }, [enabled, name, client]);

  // Local tab sign-out; do not invoke the separate all-devices logout action.
  const signOut = useCallback(() => {
    clearTokens();
  }, []);

  const value = useMemo<CloudBridgeValue>(
    () => ({
      ready,
      error,
      client,
      tokens,
      actorId: tokens.actorId,
      accountId: tokens.accountId,
      signOut,
    }),
    [ready, error, client, tokens, signOut],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useCloud(): CloudBridgeValue {
  const v = useContext(Ctx);
  if (!v) {
    throw new Error('useCloud must be used inside CloudBridgeProvider');
  }
  return v;
}