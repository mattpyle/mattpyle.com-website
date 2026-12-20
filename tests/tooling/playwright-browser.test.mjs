import assert from 'node:assert/strict';
import test from 'node:test';

import { devices } from '@playwright/test';

async function browserOptions(chromePath) {
  const before = process.env.CHROME_PATH;
  if (chromePath === undefined) delete process.env.CHROME_PATH;
  else process.env.CHROME_PATH = chromePath;
  try {
    const config = await import(`../../playwright.config.ts?chrome=${encodeURIComponent(chromePath ?? '')}`);
    return config.default.projects[0].use;
  } finally {
    if (before === undefined) delete process.env.CHROME_PATH;
    else process.env.CHROME_PATH = before;
  }
}

test('with CHROME_PATH unset the a11y suite uses the Desktop Chrome preset and nothing more', async () => {
  assert.deepEqual(await browserOptions(undefined), devices['Desktop Chrome']);
});

test('with CHROME_PATH set the a11y suite launches that browser', async () => {
  assert.deepEqual(await browserOptions('/usr/bin/chromium'), {
    ...devices['Desktop Chrome'],
    launchOptions: { executablePath: '/usr/bin/chromium' },
  });
});
