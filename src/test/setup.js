import { expect, afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import * as matchers from '@testing-library/jest-dom/matchers';
import './networkSetup.js';

// 扩展expect匹配器
expect.extend(matchers);

afterEach(() => {
  cleanup();
});

// Mock localStorage (spec-compliant W3C Storage interface: getItem/setItem/removeItem/clear/key/length)
const localStorageMock = (() => {
  let store = Object.create(null);

  return {
    get length() {
      return Object.keys(store).length;
    },
    key: (index) => {
      const keys = Object.keys(store);
      return Number.isInteger(index) && index >= 0 && index < keys.length ? keys[index] : null;
    },
    getItem: (key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null),
    setItem: (key, value) => {
      store[String(key)] = String(value);
    },
    removeItem: (key) => {
      delete store[String(key)];
    },
    clear: () => {
      store = Object.create(null);
    }
  };
})();

// jsdom 30 exposes localStorage as a getter-only property, so a plain
// assignment throws. defineProperty keeps this working on both jsdom 29 and 30.
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  writable: true,
  value: localStorageMock
});

// JSDOM does not implement layout/scroll APIs used by the message timeline.
Object.defineProperty(globalThis.HTMLElement.prototype, 'scrollIntoView', {
  configurable: true,
  writable: true,
  value: vi.fn()
});

// Mock环境变量
vi.stubEnv('VITE_AI_API_URL', 'https://api.test.com');
vi.stubEnv('VITE_AI_API_KEY', 'test-key-123');
vi.stubEnv('VITE_AI_MODEL', 'test-model');
