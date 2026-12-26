import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLocalStorage } from './useLocalStorage';

const storageKey = 'chat-buddy-test-settings';

describe('useLocalStorage', () => {
    beforeEach(() => {
        localStorage.setItem(storageKey, JSON.stringify({ unread: 4 }));
    });
    afterEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    it('keeps the previous setting and can retry after a localStorage write failure', () => {
        const { result } = renderHook(() => useLocalStorage(storageKey, { unread: 0 }));
        const originalSetItem = window.localStorage.setItem;
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const setItem = vi.spyOn(window.localStorage, 'setItem').mockImplementation(function (key, value) {
            if (key === storageKey) throw new DOMException('Storage budget exceeded', 'QuotaExceededError');
            return originalSetItem.call(this, key, value);
        });

        expect(() => act(() => result.current[1]({ unread: 5 }))).not.toThrow();
        expect(result.current[0]).toEqual({ unread: 4 });
        expect(JSON.parse(localStorage.getItem(storageKey))).toEqual({ unread: 4 });

        setItem.mockRestore();
        act(() => {
            result.current[1](previous => ({ unread: previous.unread + 1 }));
            result.current[1](previous => ({ unread: previous.unread + 1 }));
        });
        expect(result.current[0]).toEqual({ unread: 6 });
        expect(JSON.parse(localStorage.getItem(storageKey))).toEqual({ unread: 6 });
    });
});
