import { test, expect, type Page } from '@playwright/test';
import { publishedWritingPaths } from './helpers/pages';
import { chatGptUrl, claudeUrl } from '../../src/lib/article-actions.mjs';

const POSTS = publishedWritingPaths();

function rail(page: Page) {
  return page.getByRole('complementary', { name: 'About this post' });
}

async function canonicalUrl(page: Page): Promise<string> {
  const href = await page.locator('link[rel="canonical"]').getAttribute('href');
  if (!href) throw new Error('the post has no canonical link');
  return href;
}

test('the post list is not empty', () => {
  expect(POSTS.length, 'publishedWritingPaths() found no published post').toBeGreaterThan(0);
});

test('the post list is the set of posts the /writing/ index publishes', async ({ page }) => {
  await page.goto('/writing/');
  const hrefs = await page
    .getByRole('main')
    .locator('a[href^="/writing/"]')
    .evaluateAll(links => links.map(link => link.getAttribute('href') ?? ''));
  const indexed = [...new Set(hrefs.filter(href => /^\/writing\/[^/]+\/$/.test(href)).map(href => href.slice(0, -1)))].sort();
  expect(indexed).toEqual(POSTS);
});

for (const path of POSTS) {
  const slug = path.slice('/writing/'.length);

  test.describe(`article rail on ${path}`, () => {
    test('the rail is a complementary landmark headed "About this post"', async ({ page }) => {
      await page.goto(`${path}/`);
      await expect(rail(page)).toHaveCount(1);
      await expect(rail(page).getByRole('heading', { level: 2, name: 'About this post' })).toHaveCount(1);
    });

    test('view markdown links to the markdown twin', async ({ page }) => {
      await page.goto(`${path}/`);
      await expect(rail(page).getByRole('link', { name: 'view markdown' })).toHaveAttribute('href', `/writing/${slug}.md`);
    });

    test('ask chatgpt and ask claude open the canonical URL in a new tab, safely', async ({ page }) => {
      await page.goto(`${path}/`);
      const canonical = await canonicalUrl(page);
      expect(canonical).toMatch(new RegExp(`/writing/${slug}/$`));

      const handoffs = [
        { name: 'ask chatgpt (opens in a new tab)', href: chatGptUrl(canonical) },
        { name: 'ask claude (opens in a new tab)', href: claudeUrl(canonical) },
      ];
      for (const { name, href } of handoffs) {
        const link = rail(page).getByRole('link', { name, exact: true });
        await expect(link).toHaveAttribute('href', href);
        await expect(link).toHaveAttribute('target', '_blank');
        const rel = ((await link.getAttribute('rel')) ?? '').split(/\s+/);
        expect(rel, `${name} rel`).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
      }
      await expect(rail(page).locator('a[target="_blank"]'), 'exactly two new-tab links').toHaveCount(2);
    });

    test('rss feed links to the writing feed, with the rail-action class src/styles/retro.css styles', async ({ page }) => {
      await page.goto(`${path}/`);
      const rss = rail(page).getByRole('link', { name: 'rss feed' });
      await expect(rss).toHaveAttribute('href', '/rss.xml');
      await expect(rss).toHaveClass(/(^|\s)rail-action(\s|$)/);
    });

    test('the copy status is a polite live region', async ({ page }) => {
      await page.goto(`${path}/`);
      const status = rail(page).getByRole('status');
      await expect(status).toHaveCount(1);
      await expect(status).toHaveAttribute('aria-live', 'polite');
    });

    test('copy markdown is enabled once the PostRail copy script finds it by data-rail-copy, with the rail-action class src/styles/retro.css styles', async ({ page }) => {
      await page.goto(`${path}/`);
      const copy = rail(page).getByRole('button', { name: 'copy markdown' });
      await expect(copy).toBeEnabled();
      await expect(copy).toHaveClass(/(^|\s)rail-action(\s|$)/);
    });

    test.describe('without JavaScript', () => {
      test.use({ javaScriptEnabled: false });

      test('copy markdown is disabled, since only the copy script can copy', async ({ page }) => {
        await page.goto(`${path}/`);
        await expect(rail(page).getByRole('button', { name: 'copy markdown' })).toBeDisabled();
      });
    });
  });
}
