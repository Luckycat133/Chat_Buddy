import { defineConfig, devices } from '@playwright/test';
import { existsSync } from 'node:fs';

const macChromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ciPreviewUrl = 'http://127.0.0.1:4173';
const chromiumLaunch = process.env.CI
  // The cloud acceptance job is a loopback-only synthetic fixture. Remote
  // fonts/assets must not introduce nondeterministic third-party traffic.
  ? { launchOptions: { args: [
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      '--proxy-server=http://127.0.0.1:9',
      '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
    ] } }
  : existsSync(macChromePath)
    ? { launchOptions: { executablePath: macChromePath } }
    : {};

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false, // Run sequentially to avoid port conflicts with single preview server
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: [
    ['html', { outputFolder: 'playwright-report' }],
    ['list'],
  ],
  use: {
    baseURL: process.env.CI ? ciPreviewUrl : 'http://localhost:5173',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], ...chromiumLaunch },
    },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'safari',
      use: { ...devices['Desktop Safari'] },
    },
    {
      name: 'mobile-chrome',
      use: { ...devices['Pixel 5'], ...chromiumLaunch },
    },
  ],
  webServer: process.env.CI
    ? {
        command: 'npm run preview -- --host 127.0.0.1',
        url: ciPreviewUrl,
        reuseExistingServer: false,
        timeout: 120 * 1000,
      }
    : {
        command: 'npm run dev -- --host 127.0.0.1',
        url: 'http://localhost:5173',
        reuseExistingServer: true,
        timeout: 120 * 1000,
      },
});
