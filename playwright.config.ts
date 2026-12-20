import { defineConfig, devices } from '@playwright/test';

import { a11yPort } from './scripts/lib/a11y-port.mjs';

const PORT = a11yPort();
const FOCUS_SPECS = ['focus-ring-contrast.spec.ts'];
const GROUP = process.env.A11Y_GUARD_GROUP;
const FOCUS_MATCH = FOCUS_SPECS.map((file) => `**/${file}`);
const GROUP_SCOPE =
  GROUP === 'focus' ? { testMatch: FOCUS_MATCH } : GROUP === 'rest' ? { testIgnore: FOCUS_MATCH } : {};

export default defineConfig({
  testDir: './tests/a11y',
  ...GROUP_SCOPE,
  globalSetup: './tests/a11y/global-setup.ts',
  snapshotPathTemplate: '{testDir}/__snapshots__/{arg}{ext}',
  fullyParallel: true,
  workers: process.env.CI ? undefined : 6,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 900 },
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(process.env.CHROME_PATH ? { launchOptions: { executablePath: process.env.CHROME_PATH } } : {}),
      },
    },
  ],
  webServer: {
    command: `node scripts/serve-built-site.mjs --port ${PORT}`,
    url: `http://localhost:${PORT}`,
    env: { AGENT_TRAFFIC_FIXTURE: '1', AUDIT_REPORT_FIXTURE: '1' },
    reuseExistingServer: !process.env.CI || process.env.A11Y_REUSE_SERVER === '1',
    timeout: 60_000,
  },
});
