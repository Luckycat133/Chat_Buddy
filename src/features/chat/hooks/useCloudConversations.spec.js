/**
 * The actual cloud landing catalog stays idle in legacy local mode, maps
 * valid authorized responses, and surfaces real gateway/network errors.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCloudConversations } from './useCloudConversations';

const cloudMocks = vi.hoisted(() => ({
  cloudEnabled: vi.fn(() => true),
  openCloudSession: vi.fn(),
}));
vi.mock('../../../api/cloud-adapter', () => cloudMocks);

function cloudResponse(body, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}
function session(fetch) {
  const value = { fetch, assertCurrent: vi.fn() };
  cloudMocks.openCloudSession.mockResolvedValue(value);
  return value;
}

describe('useCloudConversations', () => {
  beforeEach(() => {
    cloudMocks.cloudEnabled.mockReturnValue(true);
    cloudMocks.openCloudSession.mockReset();
    sessionStorage.clear();
    sessionStorage.setItem('cb.account_id', 'synthetic-owner');
    sessionStorage.setItem('cb.actor_id', 'synthetic-actor');
    sessionStorage.setItem('cb.access_token', 'synthetic-access');
  });

  it('test_when_cloud_disabled_should_stay_idle_without_calling_the_adapter', () => {
    cloudMocks.cloudEnabled.mockReturnValue(false);
    const { result } = renderHook(() => useCloudConversations());
    expect(result.current).toMatchObject({ enabled: false, status: 'idle', items: [], error: null });
    expect(cloudMocks.openCloudSession).not.toHaveBeenCalled();
  });

  it('test_when_the_server_returns_conversations_should_expose_them_as_ready', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const fetch = vi.fn().mockResolvedValue(cloudResponse({
      items: [{ id, type: 'direct', publicName: '米拉', memberStatus: 'active',
        avatarAssetId: null, lastReadSequence: 0, createdAt: '2026-09-24T00:00:00.000Z',
        activityAt: '2026-09-24T00:00:00.000Z', latest: null }],
      catalog: { firstContact: null, onboarding: 'unavailable', nextCursor: null },
    }));
    session(fetch);
    const { result } = renderHook(() => useCloudConversations());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]).toMatchObject({ id, publicName: '米拉' });
    expect(result.current.error).toBeNull();
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/v1/conversations?catalog=1&limit=100',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }));
  });

  it('test_when_the_gateway_fails_should_surface_a_truthful_error_state', async () => {
    session(vi.fn().mockResolvedValue(cloudResponse({ error: { code: 'INTERNAL', message: 'HTTP 503' } }, false, 503)));
    const { result } = renderHook(() => useCloudConversations());
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.error).toBe('HTTP 503');
    expect(result.current.items).toEqual([]);
  });

  it('test_when_the_network_is_down_should_surface_the_network_error', async () => {
    session(vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const { result } = renderHook(() => useCloudConversations());
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.error).toBe('Failed to fetch');
    expect(result.current.items).toEqual([]);
  });
});
