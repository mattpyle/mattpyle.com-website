import { test, expect, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

test.describe.configure({ mode: 'serial' });

const APPEARANCES = ['modern', 'retro'] as const;

const STEWARD_FAST_CURL = [
  'curl -sS https://www.mattpyle.com/mcp \\',
  "  -H 'Content-Type: application/json' \\",
  "  -H 'Accept: application/json, text/event-stream' \\",
  '  -d \'{"jsonrpc":"2.0","id":1,"method":"tools/call",',
  '       "params":{"name":"audit_site","arguments":{"url":"example.com"}}}\'',
].join('\n');

const STEWARD_REFUSAL = 'User-agent: steward-audit\nDisallow: /';

const AUDIT_ROBOTS_EVIDENCE = [
  'https://example.com/robots.txt',
  'status: 200',
  'content-type: text/plain; charset=utf-8',
  'User-agent: * Disallow: / Sitemap: https://example.com/sitemap.xml',
].join('\n');

const AUDIT_AGENTS_EVIDENCE = [
  'https://example.com/agents.md',
  'status: 200',
  'content-type: text/html; charset=utf-8',
  'link: <https://example.com/agents.md>;rel="alternate";type="text/markdown";title="agents-brief-machine-readable-alternate"',
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Agents</title>',
  'redirected via https://example.com/agents',
].join('\n');

async function openWithAppearance(
  page: Page,
  path: string,
  appearance: (typeof APPEARANCES)[number],
): Promise<void> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript((mode) => {
    try {
      localStorage.setItem('mattpyle:appearance', mode);
    } catch {
      return;
    }
  }, appearance);
  await gotoSettled(page, path);
  if (appearance === 'retro') {
    await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');
  } else {
    await expect(page.locator('html')).not.toHaveAttribute('data-appearance', 'retro');
  }
}

async function readClipboard(page: Page): Promise<string> {
  const raw = await page.evaluate(() => navigator.clipboard.readText());
  return raw.replace(/\r\n/g, '\n');
}

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

for (const appearance of APPEARANCES) {
  test(`/steward (${appearance}): copies by pointer and keyboard with exact text and status`, async ({ page }) => {
    await openWithAppearance(page, '/steward', appearance);

    await expect(page.locator('[data-copy-status]')).toHaveCount(1);

    const fastButton = page.getByRole('button', { name: 'Copy Fast audit curl command' });
    await expect(fastButton).toBeEnabled();
    const box = await fastButton.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);

    await fastButton.click();
    const fastCopied = page.getByRole('button', { name: 'Copied Fast audit curl command' });
    await expect(fastCopied).toHaveAttribute('data-state', 'copied');
    await expect(fastCopied.locator('[data-copy-label]')).toHaveText('Copied');
    await expect(page.locator('[data-copy-status]')).toHaveText(
      'Copied Fast audit curl command to clipboard.',
    );
    expect(await readClipboard(page)).toBe(STEWARD_FAST_CURL);

    const refusalButton = page.getByRole('button', { name: 'Copy robots.txt refusal rule' });
    await refusalButton.focus();
    await page.keyboard.press('Enter');
    const refusalCopied = page.getByRole('button', { name: 'Copied robots.txt refusal rule' });
    await expect(refusalCopied).toHaveAttribute('data-state', 'copied');
    await expect(page.locator('[data-copy-status]')).toHaveText(
      'Copied robots.txt refusal rule to clipboard.',
    );
    expect(await readClipboard(page)).toBe(STEWARD_REFUSAL);
  });

  test(`/webmcp (${appearance}): copies initial and live-rewritten snippet by pointer and keyboard`, async ({ page }) => {
    await openWithAppearance(page, '/webmcp', appearance);

    await expect(page.locator('[data-copy-status]')).toHaveCount(1);

    const describeButton = page.getByRole('button', { name: 'Copy describe_site snippet' });
    await expect(describeButton).toBeEnabled();
    await describeButton.click();
    await expect(
      page.getByRole('button', { name: 'Copied describe_site snippet' }),
    ).toHaveAttribute('data-state', 'copied');
    await expect(page.locator('[data-copy-status]')).toHaveText(
      'Copied describe_site snippet to clipboard.',
    );
    expect(await readClipboard(page)).toBe(
      "const tool = (await document.modelContext.getTools()).find(t => t.name === 'describe_site');\n" +
        'await document.modelContext.executeTool(tool, {});',
    );

    const queryInput = page.locator('#search_content-query');
    await queryInput.fill('temporal');
    const searchButton = page.getByRole('button', { name: 'Copy search_content snippet' });
    await searchButton.focus();
    await page.keyboard.press('Space');
    await expect(
      page.getByRole('button', { name: 'Copied search_content snippet' }),
    ).toHaveAttribute('data-state', 'copied');
    await expect(page.locator('[data-copy-status]')).toHaveText(
      'Copied search_content snippet to clipboard.',
    );
    expect(await readClipboard(page)).toBe(
      "const tool = (await document.modelContext.getTools()).find(t => t.name === 'search_content');\n" +
        'await document.modelContext.executeTool(tool, {"query":"temporal"});',
    );
  });

  test(`/audit (${appearance}): copies evidence panel by pointer and keyboard with no wrap breaks`, async ({ page }) => {
    await openWithAppearance(page, '/audit?url=https://example.com', appearance);

    await expect(page.locator('[data-copy-status]')).toHaveCount(1);

    const summaries = page.locator('.fix-evidence summary');
    await summaries.nth(0).click();
    const robotsButton = page.getByRole('button', {
      name: 'Copy robots.txt lets user-triggered AI agents read the site evidence',
    });
    await expect(robotsButton).toBeVisible();
    await expect(robotsButton).toBeEnabled();
    await robotsButton.click();
    await expect(
      page.getByRole('button', {
        name: 'Copied robots.txt lets user-triggered AI agents read the site evidence',
      }),
    ).toHaveAttribute('data-state', 'copied');
    await expect(page.locator('[data-copy-status]')).toHaveText(
      'Copied robots.txt lets user-triggered AI agents read the site evidence to clipboard.',
    );
    expect(await readClipboard(page)).toBe(AUDIT_ROBOTS_EVIDENCE);

    await summaries.nth(2).click();
    const agentsButton = page.getByRole('button', {
      name: 'Copy agents.md exists and is markdown evidence',
    });
    await expect(agentsButton).toBeVisible();
    await agentsButton.focus();
    await page.keyboard.press('Enter');
    await expect(
      page.getByRole('button', {
        name: 'Copied agents.md exists and is markdown evidence',
      }),
    ).toHaveAttribute('data-state', 'copied');
    expect(await readClipboard(page)).toBe(AUDIT_AGENTS_EVIDENCE);
  });
}

test('/steward: announces failure when clipboard write rejects', async ({ page }) => {
  await openWithAppearance(page, '/steward', 'modern');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () => Promise.reject(new Error('blocked')),
      },
    });
  });

  const fastButton = page.getByRole('button', { name: 'Copy Fast audit curl command' });
  await fastButton.click();
  const fastFailed = page.getByRole('button', { name: 'Copy failed Fast audit curl command' });
  await expect(fastFailed).toHaveAttribute('data-state', 'failed');
  await expect(fastFailed.locator('[data-copy-label]')).toHaveText('Copy failed');
  await expect(page.locator('[data-copy-status]')).toHaveText(
    'Could not copy. Select the text and copy it manually.',
  );
});
