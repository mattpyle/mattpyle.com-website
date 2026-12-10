import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';
import { refuseUpdatedBeforeDate } from './lib/entry-dates.mjs';

const writing = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/writing' }),
  schema: ({ image }) => z.object({
    title:       z.string(),
    date:        z.coerce.date(),
    updated:     z.coerce.date().optional(),
    tags:        z.array(z.string()).default([]),
    draft:       z.boolean().default(false),
    description: z.string(),
    image:       z.string().optional(),
    seoTitle:       z.string().optional(),
    seoDescription: z.string().optional(),
    hero:        image().optional(),
    heroAlt:     z.string().optional(),
  }).superRefine(refuseUpdatedBeforeDate),
});

const projects = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/projects' }),
  schema: ({ image }) => z.object({
    title:       z.string(),
    description: z.string(),
    tags:        z.array(z.string()).default([]),
    github:      z.url().optional(),
    live:        z.url().optional(),
    status:      z.enum(['live', 'in-progress', 'archived']),
    date:        z.coerce.date(),
    image:       image().optional(),
  }),
});

const changelog = defineCollection({
  loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/changelog' }),
  schema: ({ image }) => z.object({
    title:        z.string(),
    summary:      z.string(),
    date:         z.coerce.date(),
    publishedAt:  z.coerce.date().optional(),
    updated:      z.coerce.date(),
    tags:         z.array(z.string()).default([]),
    type:         z.enum(['launch', 'feature', 'content', 'infra', 'experiment']),
    significance: z.enum(['major', 'minor', 'patch']),
    seoTitle:       z.string().optional(),
    seoDescription: z.string().optional(),
    hero:         image().optional(),
    heroAlt:      z.string().optional(),
    draft:        z.boolean().default(false),
  }).superRefine(refuseUpdatedBeforeDate),
});

const lines = z.object({
  kind:  z.literal('lines'),
  label: z.string(),
  lines: z.array(z.object({ text: z.string(), mark: z.enum(['added', 'removed']).optional() })).min(1),
});
const specimen = z.discriminatedUnion('kind', [
  lines,
  z.object({ kind: z.literal('spoken'), label: z.string(), words: z.array(z.string()).min(1) }),
  z.object({ kind: z.literal('missing'), label: z.string(), text: z.string() }),
]);

const fixes = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/fixes' }),
  schema: z.object({
    key:         z.string().regex(/^MP-\d+$/),
    title:       z.string().min(1),
    slug:        z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    lead:        z.string().min(1),
    type:        z.enum(['seo', 'agent-readiness', 'content', 'ux', 'accessibility', 'feature']),
    kind:        z.enum(['defect', 'opportunity']),
    status:      z.enum(['fixed', 'reopened']),
    confirmedBy: z.enum(['check', 'deploy']),
    where:       z.string().min(1),
    visual:      z.boolean(),
    screen:      z.enum(['phone', 'desktop']).optional(),
    found:       z.coerce.date(),
    approved:    z.coerce.date(),
    verified:    z.coerce.date().optional(),
    updated:     z.coerce.date().optional(),
    changes:     z.array(z.object({
      number: z.number().int().positive(),
      title:  z.string(),
      opened: z.coerce.date(),
      merged: z.coerce.date().optional(),
    })).min(1),
    measures:    z.array(z.object({
      label:  z.string().min(1),
      before: z.string().min(1),
      after:  z.string().min(1),
      quoted: z.boolean().default(false),
      sides:  z.tuple([z.string(), z.string()]).optional(),
    })).length(1).optional(),
    text:        z.object({ before: specimen, after: specimen }).optional(),
    checks:      z.array(z.object({
      passed:   z.boolean(),
      method:   z.enum(['text', 'js', 'selector', 'markdown', 'header']),
      urls:     z.array(z.string()).min(1),
      viewport: z.string().optional(),
      expected: z.string(),
      measured: z.string(),
      before:   z.string().optional(),
    })).default([]),
  }).refine((entry) => Boolean(entry.measures) !== Boolean(entry.text), {
    message: 'An entry shows its before and after once: hold measures or changed text, not both and not neither.',
  }),
});

export const collections = { writing, projects, changelog, fixes };
