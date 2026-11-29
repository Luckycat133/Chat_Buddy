import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const SEEDED_MOMENTS = {
  posts: [{
    id: 'e2e-seed-post',
    authorId: 'ai-1',
    content: 'A quiet moment to test the feed.',
    images: [],
    likes: [],
    comments: [],
    reactions: {},
    createdAt: '2026-08-12T00:00:00.000Z',
  }],
  lastAIPostTime: {},
  imageApiKey: '',
  imageApiUrl: '',
  draft: null,
  lastStoryEventDate: new Date().toDateString(),
};

async function seedApp(page, language = 'en', mode = 'light') {
  await page.addInitScript(({ moments, lang, themeMode }) => {
    localStorage.setItem('chat-buddy-onboarding-done', JSON.stringify(true));
    localStorage.setItem('chat-buddy-lang', JSON.stringify(lang));
    localStorage.setItem('chat-buddy-theme', JSON.stringify({
      mode: themeMode,
      oledEnabled: false,
      chatBackground: 'default',
      customBackground: null,
      accentColor: null,
      animationIntensity: 'standard',
      bubbleStyle: 'rounded',
    }));
    localStorage.setItem('chat-buddy-moments', JSON.stringify(moments));
    // Keep AI-backed acceptance tests independent from a developer's .env and
    // from CI secrets. The request is intercepted below before any network I/O.
    localStorage.setItem('chat-buddy:api-config', JSON.stringify({
      baseUrl: 'https://chat-buddy-e2e.invalid/v1',
      model: 'chat-buddy-e2e-model',
      maxRetries: 0,
    }));
    sessionStorage.setItem('chat-buddy:session-api-key', 'chat-buddy-e2e-key');
  }, { moments: SEEDED_MOMENTS, lang: language, themeMode: mode });
}

async function openReady(page, path = '/') {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('main')).toBeVisible();
}

test.describe('Chat Buddy UX acceptance', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await seedApp(page, 'en', testInfo.title.includes('dark mode') ? 'dark' : 'light');
  });

  test('has no serious automated accessibility violations on primary pages', async ({ page }) => {
    for (const route of ['/', '/agents', '/friends', '/moments', '/settings', '/help']) {
      await openReady(page, route);
      await page.waitForTimeout(800);
      const result = await new AxeBuilder({ page }).analyze();
      const serious = result.violations.filter(({ impact }) => impact === 'critical' || impact === 'serious');
      expect(serious, `${route}: ${serious.map(item => item.id).join(', ')}`).toEqual([]);
    }
  });

  test('has no serious automated accessibility violations in dark mode', async ({ page }) => {
    for (const route of ['/', '/agents', '/friends', '/moments', '/settings', '/help']) {
      await openReady(page, route);
      await page.waitForTimeout(800);
      const result = await new AxeBuilder({ page }).analyze();
      const serious = result.violations.filter(({ impact }) => impact === 'critical' || impact === 'serious');
      expect(serious, `${route}: ${serious.map(item => item.id).join(', ')}`).toEqual([]);
    }
  });

  test('stays within the viewport at phone, tablet, laptop and desktop widths', async ({ page }, testInfo) => {
    for (const viewport of [
      { width: 375, height: 812 },
      { width: 768, height: 1024 },
      { width: 1024, height: 768 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(viewport);
      await openReady(page, '/settings');
      const dimensions = await page.evaluate(() => ({
        viewport: window.innerWidth,
        page: document.documentElement.scrollWidth,
        mainCount: document.querySelectorAll('main').length,
      }));
      expect(dimensions.page).toBeLessThanOrEqual(dimensions.viewport + 1);
      expect(dimensions.mainCount).toBe(1);

      if (viewport.width === 375 || viewport.width === 1440) {
        await page.screenshot({ path: testInfo.outputPath(`settings-${viewport.width}.png`), fullPage: true });
      }
    }
  });

  test('uses 44px targets for visible buttons on touch layouts', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    for (const route of ['/create', '/agents', '/settings', '/moments']) {
      await openReady(page, route);
      const undersized = await page.locator('button:visible').evaluateAll(buttons => buttons
        .map(button => {
          const rect = button.getBoundingClientRect();
          return {
            name: button.getAttribute('aria-label') || button.textContent?.trim().slice(0, 40),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        })
        .filter(({ width, height }) => width < 44 || height < 44));
      expect(undersized, `${route}: ${JSON.stringify(undersized)}`).toEqual([]);
    }
  });

  test('model dialog traps focus, closes with Escape, and restores the opener', async ({ page }) => {
    await openReady(page, '/settings');
    const opener = page.getByRole('button', { name: /Model Switcher/i });
    await opener.click();

    const dialog = page.getByRole('dialog', { name: /Model Switcher/i });
    await expect(dialog).toBeVisible();
    await expect.poll(() => dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);

    for (let index = 0; index < 20; index += 1) await page.keyboard.press('Tab');
    expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(opener).toBeFocused();
  });

  test('updates language metadata and honors reduced-motion preferences', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openReady(page, '/settings');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    await page.getByRole('button', { name: /Interface Language/i }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');

    const motion = await page.getByRole('button', { name: /界面语言/ }).evaluate(element => {
      const style = getComputedStyle(element);
      return { duration: style.transitionDuration, animation: style.animationDuration };
    });
    const durationMs = value => value.split(',').map(item => item.trim().endsWith('ms')
      ? Number.parseFloat(item)
      : Number.parseFloat(item) * 1000);
    expect(Math.max(...durationMs(motion.duration))).toBeLessThanOrEqual(0.01);
    expect(Math.max(...durationMs(motion.animation))).toBeLessThanOrEqual(0.01);
  });

  test('creates a chat with the keyboard and sends a message through the real UI', async ({ page }) => {
    const chatRequests = [];
    const memoryRequests = [];
    await page.route('**/chat/completions', async route => {
      const body = route.request().postDataJSON();
      if (body.stream) {
        chatRequests.push(body);
        await route.fulfill({
          contentType: 'text/event-stream',
          body: 'data: {"choices":[{"delta":{"content":"Use items[0]."}}]}\n\ndata: [DONE]\n\n',
        });
      } else {
        memoryRequests.push(body);
        await route.fulfill({
          json: { choices: [{ message: { role: 'assistant', content: '{"facts":[]}' } }] },
        });
      }
    });

    await openReady(page, '/create');
    const luna = page.getByRole('button', { name: 'Select Luna' });
    await luna.focus();
    await page.keyboard.press('Enter');
    await expect(luna).toHaveAttribute('aria-pressed', 'true');

    await page.getByRole('button', { name: 'Done(1)' }).click();
    await expect(page).toHaveURL(/\/chat\//);

    const composer = page.getByRole('textbox', { name: 'Type a message...' });
    await composer.fill('UX acceptance message: items[1]');
    await page.getByRole('button', { name: 'Emoji', exact: true }).click();
    await page.getByRole('button', { name: '😀', exact: true }).click();
    await expect(composer).toHaveValue('UX acceptance message: items[1]😀');
    await composer.press('Enter');
    await expect(page.getByText('UX acceptance message: items[1]😀', { exact: true })).toBeVisible();
    await expect(page.getByText('Use items[0].', { exact: true })).toBeVisible({ timeout: 10_000 });
    expect(chatRequests).toHaveLength(1);
    expect(chatRequests[0].model).toBe('chat-buddy-e2e-model');
    expect(memoryRequests).toHaveLength(1);
    expect(memoryRequests[0].messages[0].content).toContain('extract durable');
  });

  test('shows a model-directed tool call and uses one synthesis follow-up', async ({ page }) => {
    const requestBodies = [];
    await page.route('**/chat/completions', async route => {
      const body = route.request().postDataJSON();
      requestBodies.push(body);

      const isToolSelection = requestBodies.length === 1;
      const responseBody = isToolSelection
        ? {
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call_e2e_math',
                  type: 'function',
                  function: {
                    name: 'execute_math',
                    arguments: JSON.stringify({ expression: '1200 / 7' }),
                  },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          }
        : [
            'data: {"choices":[{"delta":{"content":"The verified quotient is 171.42857142857142 per person."}}]}',
            'data: {"choices":[{"delta":{"content":" For whole cents, six people pay 171.43 and one pays 171.42."}}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
            'data: [DONE]',
            '',
          ].join('\n\n');

      await route.fulfill({
        status: 200,
        contentType: isToolSelection ? 'application/json' : 'text/event-stream',
        body: isToolSelection ? JSON.stringify(responseBody) : responseBody,
      });
    });

    await openReady(page, '/agents');
    await page.getByRole('button', { name: 'Start chatting with Sensei' }).click();
    await expect(page).toHaveURL(/\/agents\/agent-sensei$/);
    await page.getByRole('button', { name: 'New Topic' }).click();

    const composer = page.getByRole('textbox', { name: 'Type a message...' });
    await composer.fill('I am planning an event budget. Please calculate how 1200 should be split among 7 people, then advise what to do with the remainder.');
    await composer.press('Enter');

    await expect(page.getByRole('status', { name: /Math: Completed/ })).toBeVisible();
    await expect(page.getByText(
      'The verified quotient is 171.42857142857142 per person. For whole cents, six people pay 171.43 and one pays 171.42.',
      { exact: true },
    ).last()).toBeVisible();
    await page.waitForTimeout(500);

    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[0].tools?.map(tool => tool.function.name)).toEqual(['execute_math']);
    expect(requestBodies[0].tool_choice).toBe('auto');
    expect(requestBodies[1].tools).toBeUndefined();
    expect(requestBodies[1].stream).toBe(true);
    expect(requestBodies[1].messages.some(message => message.content?.includes('[TOOL_RESULT for execute_math]'))).toBe(true);
  });

  test('keeps exact local tool facts when provider synthesis is unusable', async ({ page }) => {
    const requestBodies = [];
    await page.route('**/chat/completions', async route => {
      requestBodies.push(route.request().postDataJSON());
      const isToolSelection = requestBodies.length === 1;
      const responseBody = isToolSelection
        ? {
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call_e2e_circle',
                  type: 'function',
                  function: {
                    name: 'execute_math',
                    arguments: JSON.stringify({ expression: 'pi * 7.75^2' }),
                  },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          }
        : [
            'data: {"choices":[{"delta":{"content":"Z"}}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
            'data: [DONE]',
            '',
          ].join('\n\n');

      await route.fulfill({
        status: 200,
        contentType: isToolSelection ? 'application/json' : 'text/event-stream',
        body: isToolSelection ? JSON.stringify(responseBody) : responseBody,
      });
    });

    await openReady(page, '/agents');
    await page.getByRole('button', { name: 'Start chatting with Sensei' }).click();
    await page.getByRole('button', { name: 'New Topic' }).click();

    const composer = page.getByRole('textbox', { name: 'Type a message...' });
    await composer.fill('Calculate pi times seven point seven five squared for the area of a circle with radius 7.75. Use the math tool and keep the full result.');
    await composer.press('Enter');

    await expect(page.getByRole('status', { name: /Math: Completed/ })).toBeVisible();
    await expect(page.locator('main')).toContainText('188.69190875623696');
    await expect(page.locator('main')).toContainText('60.0625 * pi');
    await expect(page.locator('main')).toContainText('area of a circle with radius 7.75');
    await expect(page.locator('main')).toContainText('no hidden retry was made');
    await expect(page.getByText('Z', { exact: true })).toHaveCount(0);
    expect(requestBodies).toHaveLength(2);
  });

  test('unknown URLs recover to the application instead of showing a blank page', async ({ page }) => {
    await openReady(page, '/this-route-does-not-exist');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('main')).toBeVisible();
    await expect(page.getByRole('heading').first()).toBeVisible();
  });
});
