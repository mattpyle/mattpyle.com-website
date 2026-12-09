import fs from 'node:fs/promises';
import path from 'node:path';
import { SITE_DIR, type Collection } from '../config.js';
import { parseFrontmatter } from '../lib/frontmatter.js';
import type { Finding, PassResult, ReviewMode, Verdict } from '../lib/report.js';
import { worstVerdict } from '../lib/report.js';
import { pathState } from '../lib/git.js';
import {
  MissingReferenceError,
  describePayload,
  resolvePostPayload,
  type PostPayload,
} from '../lib/post-payload.js';
import { timed } from '../lib/logger.js';

const DESCRIPTION_MIN = 20;
const DESCRIPTION_MAX = 300;
const SERP_DESCRIPTION = 155;
const SERP_TITLE = 60;

const TITLE_SUFFIX = ' — Matt Pyle';

interface CollectionRules {
  dekField: 'description' | 'summary';
  dekOverride?: string;
  titleOverride?: string;
  enums: { field: string; values: readonly string[] }[];
  updatedRequired: boolean;
  rendersTitleSuffix: boolean;
}

const RULES: Record<Collection, CollectionRules> = {
  writing: {
    dekField: 'description',
    dekOverride: 'seoDescription',
    titleOverride: 'seoTitle',
    enums: [],
    updatedRequired: false,
    rendersTitleSuffix: true,
  },
  changelog: {
    dekField: 'summary',
    dekOverride: 'seoDescription',
    titleOverride: 'seoTitle',
    enums: [
      { field: 'type', values: ['launch', 'feature', 'content', 'infra', 'experiment'] },
      { field: 'significance', values: ['major', 'minor', 'patch'] },
    ],
    updatedRequired: true,
    rendersTitleSuffix: true,
  },
};

const IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

function asDate(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === 'string' || typeof v === 'number') {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function lineOf(full: string, index: number): number {
  return full.slice(0, index).split('\n').length;
}

export async function checkFrontmatter(
  file: string,
  collection: Collection = 'writing',
  mode: ReviewMode = 'gate',
): Promise<PassResult> {
  const rules = RULES[collection];
  const { result, startedAt, durationMs } = await timed('checkFrontmatter', async () => {
    const abs = path.join(SITE_DIR, file);
    const raw = await fs.readFile(abs, 'utf8');
    const parsed = parseFrontmatter(raw);
    const fm = parsed.data as Record<string, unknown>;
    const body = parsed.content;
    const bodyOffset = raw.length - body.length;

    const findings: Finding[] = [];
    let n = 0;
    const add = (severity: Verdict, message: string, extra: Partial<Finding> = {}) => {
      n += 1;
      findings.push({ id: `frontmatter-${n}`, pass: 'frontmatter', severity, message, file, ...extra });
    };

    const overrideValue = (field: string | undefined): string | undefined => {
      if (!field) return undefined;
      const value = fm[field];
      return typeof value === 'string' ? value : undefined;
    };
    for (const field of [rules.dekOverride, rules.titleOverride]) {
      const value = overrideValue(field);
      if (value !== undefined && value.trim() === '') {
        add('block', `\`${field}\` is empty. Remove the field or give it a value; an empty override still replaces the string it overrides.`);
      }
    }

    const dek = typeof fm[rules.dekField] === 'string' ? (fm[rules.dekField] as string) : '';
    const dekOverrideValue = overrideValue(rules.dekOverride);
    const dekOutOfBounds = dek.length < DESCRIPTION_MIN || dek.length > DESCRIPTION_MAX;
    if (!dek) {
      add(
        'block',
        `Missing \`${rules.dekField}\`. It drives the dek, OG, and the meta description, and the content schema requires it.`,
      );
    } else if (dekOutOfBounds) {
      add(
        'block',
        `\`${rules.dekField}\` is ${dek.length} chars; expected ${DESCRIPTION_MIN}–${DESCRIPTION_MAX}.`,
      );
    }

    const metaDescription = dekOverrideValue ?? (dek || undefined);
    const dekAlreadySaid = dekOverrideValue === undefined && dekOutOfBounds;
    if (!dekAlreadySaid && metaDescription !== undefined && metaDescription.length > SERP_DESCRIPTION) {
      const field = dekOverrideValue !== undefined ? rules.dekOverride : rules.dekField;
      add(
        'flag',
        dekOverrideValue !== undefined
          ? `\`${field}\` is ${metaDescription.length} chars — over the ~${SERP_DESCRIPTION}-char SERP limit, and it is the string that reaches the meta description. Shorten the override itself.`
          : rules.dekOverride
            ? `\`${field}\` is ${metaDescription.length} chars — over the ~${SERP_DESCRIPTION}-char SERP limit. Add a \`${rules.dekOverride}\` override of ${SERP_DESCRIPTION} chars or fewer.`
            :
              `\`${field}\` is ${metaDescription.length} chars — over the ~${SERP_DESCRIPTION}-char SERP limit. The ${collection} schema has no override field, so shorten it here.`,
      );
    }

    const title = typeof fm.title === 'string' ? fm.title : '';
    const titleOverrideValue = overrideValue(rules.titleOverride);
    const suffix = rules.rendersTitleSuffix ? TITLE_SUFFIX : '';
    const titleBudget = SERP_TITLE - suffix.length;
    if (!title) {
      add('block', 'Missing `title`.');
    }
    const headTitle = titleOverrideValue ?? (title || undefined);
    const renderedLength = (headTitle?.length ?? 0) + suffix.length;
    if (headTitle !== undefined && renderedLength > SERP_TITLE) {
      const rendered = `${headTitle.length} chars + the ${suffix.length}-char \`${suffix}\` suffix = ${renderedLength} rendered`;
      add(
        'flag',
        titleOverrideValue !== undefined
          ? `\`${rules.titleOverride}\` is ${rendered} — over the ~${SERP_TITLE}-char SERP limit, and it is the string that reaches \`<title>\`. Shorten the override to ${titleBudget} chars or fewer.`
          : rules.titleOverride
            ? `\`title\` is ${rendered} — over the ~${SERP_TITLE}-char SERP limit. Shorten it to ${titleBudget} chars or fewer, or add a \`${rules.titleOverride}\` override that short.`
            : `\`title\` is ${rendered} — over the ~${SERP_TITLE}-char SERP limit. The ${collection} schema has no override field, so shorten it here to ${titleBudget} chars or fewer.`,
      );
    }

    if (mode === 'gate' && fm.draft !== true) {
      add('block', 'Post is not `draft: true`. Steward only reviews drafts in gate mode.');
    }

    for (const { field, values } of rules.enums) {
      const v = fm[field];
      if (typeof v !== 'string' || !values.includes(v)) {
        add('block', `\`${field}\` must be one of: ${values.join(', ')}.`);
      }
    }

    const date = asDate(fm.date);
    if (!date) {
      add('block', 'Missing or invalid `date`.');
    }
    const updated = fm.updated === undefined ? null : asDate(fm.updated);
    if (fm.updated === undefined) {
      if (rules.updatedRequired) {
        add(
          'block',
          `Missing \`updated\`. The ${collection} schema requires it — sitemap lastmod needs an explicit page-content update date.`,
        );
      }
    } else if (!updated) {
      add('block', 'Invalid `updated` date.');
    } else if (date && updated < date) {
      add('block', '`updated` is earlier than `date`.');
    }

    const tags = Array.isArray(fm.tags) ? fm.tags : [];
    if (tags.length === 0) {
      add('flag', 'No `tags`. Tags feed the writing index and topical grouping.');
    }

    const h1 = /^#\s+\S/m.exec(body);
    if (h1) {
      add('block', 'Body contains an `# h1`. The page template emits the h1 from `title`; body headings start at `h2`.', {
        line: lineOf(raw, bodyOffset + h1.index),
        excerpt: body.slice(h1.index, h1.index + 200).split('\n')[0],
      });
    }

    if (mode === 'gate') {
      const state = await pathState(SITE_DIR, file.split(path.sep).join('/'));
      const slug = path.basename(file).replace(/\.md$/, '');

      let payload: PostPayload | null = null;
      if (state === 'untracked' || state === 'uncommitted') {
        try {
          payload = await resolvePostPayload(SITE_DIR, file);
        } catch (err) {
          if (err instanceof MissingReferenceError) {
            add('block', err.message);
          } else {
            throw err;
          }
        }
      }
      const carries = payload ? describePayload(payload) : '';
      const travels = carries ? `, along with ${carries}` : '';

      if (state === 'untracked') {
        add(
          'pass',
          `\`${file}\` is untracked, which is the normal way drafts work here. Steward reads ` +
            `the file from your checkout and publishes it from its own worktree${travels}. A copy ` +
            `of the draft stays behind in your checkout afterwards. Run ` +
            `\`steward cleanup ${slug}\` once the PR merges to remove it and fast-forward.`,
        );
      } else if (state === 'uncommitted') {
        add(
          'pass',
          `\`${file}\` is tracked with uncommitted changes. Steward publishes the bytes on ` +
            `disk rather than the committed version${travels}, but the local file ` +
            `stays as it is, and \`steward cleanup ${slug}\` refuses to touch a file git is ` +
            `holding a copy of, so reconcile this one with git yourself after the merge.`,
        );
      }
    }

    for (const m of body.matchAll(IMAGE_RE)) {
      const [full, alt, src] = m;
      const line = lineOf(raw, bodyOffset + (m.index ?? 0));
      if (alt.trim() === '') {
        add('block', `Image \`${src}\` has empty alt text. Alt text conveys the information in the image, not the filename.`, {
          line,
          excerpt: full.slice(0, 200),
        });
      }
      const isRelativeAsset = src.startsWith('.') && src.includes('assets/');
      const isRemote = /^https?:\/\//.test(src);
      if (!isRelativeAsset && !isRemote) {
        add(
          'flag',
          `Image \`${src}\` is not a relative \`src/assets/\` reference. Images in \`public/\` get no optimisation and no intrinsic dimensions, which costs CLS.`,
          { line, excerpt: full.slice(0, 200) },
        );
      }
    }

    return findings;
  });

  return {
    pass: 'frontmatter',
    verdict: worstVerdict(result.map((f) => f.severity)),
    findings: result,
    patches: [],
    startedAt,
    durationMs,
  };
}
