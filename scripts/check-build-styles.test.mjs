import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import postcss from 'postcss';

// Inspect the styles actually emitted by npm run build. Vite can succeed
// while silently dropping a late @import, so source-file existence does
// not establish that the application received its design system.
const output = process.env.STYLE_BUILD_DIR || 'dist';
const html = await readFile(join(output, 'index.html'), 'utf8');
const files = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+\.css)"[^>]*>/g)]
  .map(([, href]) => href.replace(/^\//, ''));
assert.ok(files.length, 'built application must reference CSS assets');
const sheets = await Promise.all(files.map(async name =>
  postcss.parse(await readFile(join(output, name), 'utf8'))));

function declarationsOn(selector, property, predicate) {
  for (const sheet of sheets) {
    let found = false;
    sheet.walkRules(rule => {
      if (!rule.selectors.includes(selector)) return;
      rule.walkDecls(property, decl => {
        if (!predicate || predicate(decl)) found = true;
      });
    });
    if (found) return true;
  }
  return false;
}

function hasKeyframes(name) {
  return sheets.some(sheet => {
    let found = false;
    sheet.walkAtRules(/^(-webkit-)?keyframes$/, rule => {
      if (rule.params === name) found = true;
    });
    return found;
  });
}

test('production CSS contains design tokens, dark and OLED overrides', () => {
  const primary = declarationsOn(':root', '--color-primary') || declarationsOn(':host', '--color-primary');
  assert.ok(primary, 'light theme tokens missing');
  assert.ok(declarationsOn('.dark', '--color-primary'), 'dark primary token missing');
  assert.ok(declarationsOn('.dark.oled', '--color-bg-app'), 'OLED background override missing');
  assert.ok(declarationsOn('body', 'background-color'), 'app body background missing');
});

test('production CSS contains component, bubble, and animation rules', () => {
  for (const [selector, property] of [
    ['.btn-primary', 'background'],
    ['.settings-group', 'border-radius'],
    ['.typing-bubble', 'display'],
    ['.chat-header', 'display'],
    ['.card', 'border-radius'],
    ['.character-intro', 'animation'],
    ['.anim-none .typing-dot', 'animation'],
  ]) {
    assert.ok(declarationsOn(selector, property), `missing compiled rule: ${selector} / ${property}`);
  }
  // CSS minifiers may unquote attribute values and merge selectors.
  for (const variant of ['square', 'tail', 'minimal']) {
    const found = sheets.some(sheet => {
      let present = false;
      sheet.walkRules(rule => {
        const selector = new RegExp(`\\[data-bubble-style=(?:"${variant}"|'${variant}'|${variant})\\]\\s+\\.bubble-msg(?:$|,)`);
        if (selector.test(rule.selector)) present = true;
      });
      return present;
    });
    assert.ok(found, `missing ${variant} message bubble override`);
  }
  assert.ok(declarationsOn('.anim-none .typing-dot', 'animation', decl => decl.value === 'none' && decl.important),
    'animation intensity must be able to override the typing animation');
  assert.ok(declarationsOn('.typing-dot', 'animation', decl => decl.value.includes('beat')),
    'typing animation must still work at standard intensity');
  for (const name of ['characterIntro', 'introGlow', 'floatSoft', 'beat', 'bubbleIn']) {
    assert.ok(hasKeyframes(name), `missing keyframes: ${name}`);
  }
});

test('production CSS retains the Tailwind dark variant and typography plugin', () => {
  const selectors = [];
  for (const sheet of sheets) sheet.walkRules(rule => { selectors.push(rule.selector); });
  assert.ok(selectors.some(selector => selector.includes('.prose ') && selector.includes(':where(h2)')),
    'prose heading rules from the typography plugin missing');
  assert.ok(selectors.some(selector => selector.includes('.dark\\:bg-white\\/10') && selector.includes(':where(.dark')),
    'class-based dark variant missing');
});
