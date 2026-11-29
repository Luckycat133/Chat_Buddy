import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { authedCloudFetch } from '../api/cloud-adapter.js';
import { DeviceSessionsPanel } from './SettingsP1Panels';

vi.mock('../api/cloud-adapter.js', () => ({ authedCloudFetch: vi.fn() }));
vi.mock('../context/LanguageContext', () => ({
  useLanguage: () => ({ language: 'en', t: key => key }),
}));

describe('settings panel refresh', () => {
  it('keeps the refreshed sessions when the initial request finishes last', async () => {
    let finishFirst;
    authedCloudFetch.mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }));
    const sessions = name => ({ ok: true, json: async () => ({ items: [{ id: '1', userAgent: name }] }) });
    authedCloudFetch.mockResolvedValueOnce(sessions('Fresh session'));

    render(<DeviceSessionsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'refresh_sessions' }));
    expect(await screen.findByText('Fresh session')).toBeInTheDocument();
    await act(async () => { finishFirst(sessions('Stale session')); });
    expect(screen.queryByText('Stale session')).not.toBeInTheDocument();
    expect(screen.getByText('Fresh session')).toBeInTheDocument();
  });
});
