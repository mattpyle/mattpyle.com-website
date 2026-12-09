import { existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLACEHOLDER_MARKER } from './lib/placeholders.mjs';

/**
 * @param {{ title: string, date: string }} post
 */
export function scaffoldSource({ title, date }) {
  const yamlTitle = title.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  return `---
title: "${yamlTitle}"
date: ${date}
description: "${PLACEHOLDER_MARKER} one to two sentences; drives the index card and meta description."
tags: []
draft: true
---

<!-- ${PLACEHOLDER_MARKER} delete this comment. Lead each section with the answer, then support it. Models
     read one section at a time and quote it out of context, so a section that opens with
     build-up gets extracted without its point. Full house style is in CLAUDE.md. -->

`;
}

function main() {
  const title = process.argv[2];
  if (!title || title.startsWith('-')) {
    console.error('Usage: npm run new-post -- "My post title"');
    console.error('Give the human title, quoted; the filename is derived from it.');
    return 1;
  }

  const slug = title
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!slug) {
    console.error(`Could not derive a slug from "${title}".`);
    return 1;
  }

  const now = new Date();
  const date = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');

  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const file = join(root, 'src', 'content', 'writing', `${slug}.md`);

  if (existsSync(file)) {
    console.error(`Refusing to overwrite existing ${file}`);
    return 1;
  }

  writeFileSync(file, scaffoldSource({ title, date }));
  console.log(`Created src/content/writing/${slug}.md (draft: true)`);
  console.log('Body headings start at h2; the template emits the h1 from title.');
  console.log('Lead each section with the answer; the scaffold repeats that in the body.');
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
