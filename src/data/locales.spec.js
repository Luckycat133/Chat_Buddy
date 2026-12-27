import { describe, it, expect } from "vitest";
import { LOCALES } from "./locales.js";
import {
  BACKGROUND_THEMES,
  BACKGROUND_THEMES_ANIMATED,
  DEFAULT_BACKGROUND,
} from "../features/background/themes.js";

function flattenEntries(obj, prefix = "") {
  const entries = new Map();
  for (const [key, value] of Object.entries(obj || {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [nestedKey, nestedValue] of flattenEntries(value, path)) {
        entries.set(nestedKey, nestedValue);
      }
    } else {
      entries.set(path, value);
    }
  }
  return new Map([...entries.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function extractPlaceholders(value) {
  if (typeof value !== "string") return [];
  const matches = value.match(/\{\{?[a-zA-Z0-9_]+\}\}?/g) || [];
  return matches.map((token) => token.replace(/^\{\{?|\}\}?$/g, "")).sort();
}

describe("LOCALES en/zh parity", () => {
  it("has identical flattened key paths between en and zh", () => {
    const enEntries = flattenEntries(LOCALES.en);
    const zhEntries = flattenEntries(LOCALES.zh);
    expect([...zhEntries.keys()]).toEqual([...enEntries.keys()]);
  });

  it("has identical interpolation placeholders on every leaf string key", () => {
    const enEntries = flattenEntries(LOCALES.en);
    const zhEntries = flattenEntries(LOCALES.zh);
    const mismatches = [];

    for (const [key, enValue] of enEntries.entries()) {
      const zhValue = zhEntries.get(key);
      const enTokens = extractPlaceholders(enValue);
      const zhTokens = extractPlaceholders(zhValue);
      if (JSON.stringify(enTokens) !== JSON.stringify(zhTokens)) {
        mismatches.push({ key, enTokens, zhTokens });
      }
    }

    expect(mismatches).toEqual([]);
  });
});

describe("background themes metadata", () => {
  it("exports non-empty theme collections with valid unique ids", () => {
    const themeEntries = Object.entries(BACKGROUND_THEMES || {});
    expect(themeEntries.length).toBeGreaterThan(0);

    const animatedEntries = Array.isArray(BACKGROUND_THEMES_ANIMATED)
      ? BACKGROUND_THEMES_ANIMATED
      : Object.entries(BACKGROUND_THEMES_ANIMATED || {});
    expect(animatedEntries.length).toBeGreaterThan(0);

    expect(DEFAULT_BACKGROUND).toBeTruthy();

    const ids = new Set();
    for (const [key, theme] of themeEntries) {
      const id = theme && typeof theme === "object" ? theme.id || key : key;
      expect(typeof id).toBe("string");
      expect(id.length).toBeGreaterThan(0);
      expect(ids.has(id)).toBe(false);
      ids.add(id);
    }

    const animatedIds = new Set();
    for (const item of animatedEntries) {
      const id = Array.isArray(item)
        ? (item[1] && item[1].id) || item[0]
        : item && typeof item === "object"
          ? item.id
          : item;
      expect(typeof id).toBe("string");
      expect(id.length).toBeGreaterThan(0);
      expect(animatedIds.has(id)).toBe(false);
      animatedIds.add(id);
    }
  });
});
