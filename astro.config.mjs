// @ts-check
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import { satteri } from '@astrojs/markdown-satteri';
import sitemap from '@astrojs/sitemap';
import vercel from '@astrojs/vercel';
import { readWritingMetadata } from './scripts/lib/writing-metadata.mjs';
import { readFixMetadata } from './scripts/lib/fix-metadata.mjs';
import { SITE_ORIGIN } from './src/data/site-origin.mjs';
import { ON_DEMAND_PAGES, resolveSitemapLastmod } from './src/data/sitemap-lastmod.mjs';
import { PRE_PAINT_APPEARANCE_SCRIPT } from './src/lib/pre-paint-appearance.mjs';
import { videoEmbedMdastPlugin } from './src/lib/video-embed.mjs';
import { focusableCodeBlocksHastPlugin, focusableScrollRegionsMdastPlugin } from './src/lib/focusable-scroll-regions.mjs';
import { stripEmptySrcset } from './scripts/lib/empty-srcset.mjs';

/** @type {`sha256-${string}`} */
const prePaintAppearanceHash = `sha256-${createHash('sha256')
  .update(PRE_PAINT_APPEARANCE_SCRIPT, 'utf8')
  .digest('base64')}`;

const stewardRoot = new URL('./agents/steward/', import.meta.url);
/** @type {{ exports: Record<string, { default: string }> }} */
const stewardPackage = JSON.parse(readFileSync(new URL('package.json', stewardRoot), 'utf8'));
const stewardEntries = Object.fromEntries(
  Object.entries(stewardPackage.exports).map(([entry, { default: file }]) => [
    `@mattpyle/steward${entry.slice(1)}`,
    fileURLToPath(new URL(file, stewardRoot)),
  ])
);

const writingDir = fileURLToPath(new URL('./src/content/writing/', import.meta.url));
const writingMetadata = readWritingMetadata(writingDir);
const changelogDir = fileURLToPath(new URL('./src/content/changelog/', import.meta.url));
const changelogMetadata = readWritingMetadata(changelogDir);
const fixMetadata = readFixMetadata();

/**
 * @param {string} url
 * @param {string} section
 */
function collectionSlug(url, section) {
  const pathname = new URL(url).pathname;
  const prefix = `/${section}/`;
  return pathname.startsWith(prefix) && pathname !== prefix
    ? decodeURIComponent(pathname.slice(prefix.length).replace(/\/$/, ''))
    : undefined;
}

export default defineConfig({
  site: `${SITE_ORIGIN}/`,
  adapter: vercel({
    webAnalytics: { enabled: true },
    maxDuration: 300,
  }),
  markdown: {
    syntaxHighlight: false,
    processor: satteri({
      mdastPlugins: [videoEmbedMdastPlugin, focusableScrollRegionsMdastPlugin],
      hastPlugins: [focusableCodeBlocksHastPlugin],
    }),
  },
  vite: {
    resolve: { alias: stewardEntries },
  },
  build: { inlineStylesheets: 'never' },
  security: {
    csp: {
      directives: [
        "default-src 'self'",
        "font-src 'self'",
        "img-src 'self'",
        "connect-src 'self'",
        "base-uri 'self'",
        "form-action 'self'",
        "object-src 'none'",
      ],
      styleDirective: { resources: ["'self'"] },
      scriptDirective: { hashes: [prePaintAppearanceHash] },
    },
  },
  integrations: [
    sitemap({
      customPages: ON_DEMAND_PAGES.map((pathname) => `${SITE_ORIGIN}${pathname}`),
      filter: (url) => {
        const pathname = new URL(url).pathname;
        if (pathname === '/design-system/' || pathname === '/design-system') return false;
        const writingId = collectionSlug(url, 'writing');
        if (writingId) return !writingMetadata.get(writingId)?.draft;
        const changelogId = collectionSlug(url, 'changelog');
        if (changelogId) {
          if (/^\d+$/.test(changelogId)) return false;
          return !changelogMetadata.get(changelogId)?.draft;
        }
        return true;
      },
      serialize(item) {
        const lastmod = resolveSitemapLastmod(
          new URL(item.url).pathname,
          writingMetadata,
          changelogMetadata,
          fixMetadata,
        );
        if (!lastmod) {
          throw new Error(`Sitemap URL ${item.url} has no lastmod policy`);
        }
        item.lastmod = lastmod;
        return item;
      },
    }),
    {
      name: 'strip-empty-srcset',
      hooks: {
        'astro:build:done': async ({ dir, logger }) => {
          const root = fileURLToPath(dir);
          let files = 0;
          let removed = 0;
          for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
            if (!file.isFile() || !file.name.endsWith('.html')) continue;
            const full = join(file.parentPath, file.name);
            const result = stripEmptySrcset(readFileSync(full, 'utf8'));
            if (result.removed === 0) continue;
            writeFileSync(full, result.html, 'utf8');
            files++;
            removed += result.removed;
          }
          if (removed > 0) logger.info(`removed ${removed} empty srcset attribute(s) from ${files} page(s)`);
        },
      },
    },
  ],
});
