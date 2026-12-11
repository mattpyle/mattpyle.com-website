import assert from 'node:assert/strict';
import test from 'node:test';
import { extractMain, extractMetadata, pageToMarkdown } from '../scripts/lib/html-to-markdown.mjs';
import { CARD_NAME_CLASS, LIST_ROW_TITLE_CLASS } from '../src/lib/card-titles.mjs';

function page(main, head = '') {
  return `<!doctype html><html><head><title>Page — Matt Pyle</title><meta name="description" content="A page."><link rel="canonical" href="https://www.mattpyle.com/page/">${head}</head><body><a href="#main" class="skip-link">Skip to content</a><nav>Nav</nav><main class="site-main" id="main">${main}</main><footer>Footer</footer></body></html>`;
}

test('extraction takes the main landmark and nothing around it', () => {
  const main = extractMain(page('<h1>Page</h1>'));
  assert.equal(main, '<h1>Page</h1>');

  const markdown = pageToMarkdown(page('<h1>Page</h1><p>Body.</p>'));
  assert.match(markdown, /# Page/);
  assert.equal(markdown.includes('Skip to content'), false);
  assert.equal(markdown.includes('Nav'), false);
  assert.equal(markdown.includes('Footer'), false);
});

test('a page without a main landmark converts to nothing', () => {
  assert.equal(extractMain('<html><body><p>No landmark</p></body></html>'), null);
  assert.equal(pageToMarkdown('<html><body><p>No landmark</p></body></html>'), null);
});

test('tables survive as tables', () => {
  const markdown = pageToMarkdown(
    page(
      '<h1>Tools</h1><table><thead><tr><th>Name</th><th>Type</th></tr></thead><tbody><tr><td><code>limit</code></td><td>integer</td></tr></tbody></table>'
    )
  );
  assert.match(markdown, /\| Name \| Type \|/);
  assert.match(markdown, /\| `limit` \| integer \|/);
});

test('a row-header table becomes a list of labelled facts', () => {
  const markdown = pageToMarkdown(
    page(
      '<h1>Steward</h1><table class="facts" tabindex="0" data-astro-cid-x=""><caption class="sr-only" data-astro-cid-x="">What one Steward request is</caption><tbody data-astro-cid-x="">' +
        '<tr data-astro-cid-x=""><th scope="row" data-astro-cid-x="">User-Agent</th><td data-astro-cid-x=""><code data-astro-cid-x="">steward-audit/1.0</code></td></tr>' +
        '<tr data-astro-cid-x=""><th scope="row" data-astro-cid-x="">Frequency</th><td data-astro-cid-x="">Once, when a person or an agent asks.</td></tr>' +
        '</tbody></table>'
    )
  );
  assert.match(markdown, /^-\s+\*\*User-Agent:\*\* `steward-audit\/1\.0`$/m);
  assert.match(markdown, /^-\s+\*\*Frequency:\*\* Once, when a person or an agent asks\.$/m);
  for (const leftover of ['data-astro-cid', '<table', '<th', '<td']) {
    assert.equal(markdown.includes(leftover), false, leftover);
  }

  const caption = markdown.indexOf('What one Steward request is');
  assert.notEqual(caption, -1);
  assert.equal(caption < markdown.search(/^-\s+\*\*/m), true);
});

test('a thead table with row headers in its body is still a pipe table', () => {
  const markdown = pageToMarkdown(
    page(
      '<h1>Limits</h1><table><thead><tr><th>Tier</th><th>Cap</th></tr></thead><tbody><tr><th scope="row">Fast</th><td>10</td></tr></tbody></table>'
    )
  );
  assert.match(markdown, /\| Tier \| Cap \|/);
  assert.match(markdown, /\| --- \| --- \|/);
  assert.match(markdown, /\| Fast \| 10 \|/);
  assert.equal(markdown.includes('**'), false);
});

test('a table with no heading row and only data cells is still kept as HTML', () => {
  const markdown = pageToMarkdown(
    page('<h1>Page</h1><table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>')
  );
  assert.equal(markdown.includes('<table'), true);
});

test('links survive with their root-relative hrefs', () => {
  const markdown = pageToMarkdown(page('<h1>Page</h1><p>See <a href="/writing/">the writing</a>.</p>'));
  assert.match(markdown, /\[the writing\]\(\/writing\/\)/);

  const absolute = pageToMarkdown(page('<h1>Page</h1><p><a href="https://github.com/mattpyle">GitHub</a></p>'));
  assert.match(absolute, /\[GitHub\]\(https:\/\/github\.com\/mattpyle\)/);
});

test('a card-shaped link keeps its destination by moving onto the heading', () => {
  const markdown = pageToMarkdown(
    page(
      '<h1>Changelog</h1><a href="/changelog/site-live" class="card"><div><span>02 AUG 2026</span></div><div><h2>Site is live</h2><p>Summary text.</p></div></a>'
    )
  );
  assert.match(markdown, /## \[Site is live\]\(\/changelog\/site-live\)/);
  assert.match(markdown, /Summary text\./);
  assert.match(markdown, /02 AUG 2026/);
});

test('span-only cards link their title alone, one card per block', () => {
  const row = (href, date, title, excerpt) =>
    `<a href="${href}" class="list-row"><time>${date}</time><span class="list-row-body"><span class="${LIST_ROW_TITLE_CLASS}">${title}</span><span class="list-row-summary">${excerpt}</span></span><span class="list-row-meta">10 min</span></a>`;
  const card = (href, title) =>
    `<a href="${href}"><span class="card-meta"><span>live</span><time>07 Sep 2026</time></span><span class="${CARD_NAME_CLASS}">${title}</span><span class="card-blurb">Blurb.</span></a>`;
  const markdown = pageToMarkdown(
    page(
      `<h1>Index</h1>${row('/writing/a/', '03 Sep 2026', 'First post', 'One.')}${row('/writing/b/', '02 Sep 2026', 'Second post', 'Two.')}${card('/projects/', 'Argus')}`
    )
  );
  assert.match(markdown, /\[First post\]\(\/writing\/a\/\)/);
  assert.match(markdown, /\[Second post\]\(\/writing\/b\/\)/);
  assert.match(markdown, /\[Argus\]\(\/projects\/\)/);
  for (const line of markdown.split('\n')) {
    assert.ok((line.match(/\]\(\//g) ?? []).length <= 1, `one link per line: ${line}`);
  }
});

test('a link with only inline content is left exactly as it was', () => {
  const markdown = pageToMarkdown(
    page('<h1>Home</h1><p><a href="/writing/"><span>All</span> <span>writing</span></a></p>')
  );
  assert.match(markdown, /\[All writing\]\(\/writing\/\)/);
});

test('retro-only furniture is dropped by its marker class, not by page', () => {
  const markdown = pageToMarkdown(
    page('<h1>Home</h1><section class="retro-furniture guestbook-section"><h2>Guest Book</h2><p>Sign it.</p></section><p>Real content.</p>')
  );
  assert.equal(markdown.includes('Guest Book'), false);
  assert.equal(markdown.includes('Sign it.'), false);
  assert.match(markdown, /Real content\./);
});

test('the legacy tree of a two-tree page is dropped, so the page converts once', () => {
  const markdown = pageToMarkdown(
    page(
      '<div class="modern-skin"><h1>About</h1><p>Modern wording.</p></div>' +
        '<div class="retro-skin"><h1>ABOUT</h1><p>Legacy wording.</p></div>'
    )
  );
  assert.match(markdown, /Modern wording\./);
  assert.equal(markdown.includes('Legacy wording.'), false);
  assert.equal(markdown.match(/^#+ /gm).length, 1);
});

test('behaviour, decoration and interactive controls are not content', () => {
  const markdown = pageToMarkdown(
    page(
      '<h1>Builds</h1><script>console.log(1)</script><style>a{}</style><button type="button">ALL</button><span aria-hidden="true">→</span><p hidden>Hidden.</p><p>Kept.</p>'
    )
  );
  for (const noise of ['console.log', 'a{}', 'ALL', '→', 'Hidden.']) {
    assert.equal(markdown.includes(noise), false, noise);
  }
  assert.match(markdown, /Kept\./);
});

test('the sr-only new-tab hint is dropped from link text and other sr-only text stays', () => {
  const hint = '<span class="sr-only"> (opens in a new tab)</span>';
  const links = [
    [
      `<p>Growth at <a href="https://temporal.io/" target="_blank" rel="noopener noreferrer"><strong>Temporal Technologies</strong>${hint}</a>, daily.</p>`,
      '[**Temporal Technologies**](https://temporal.io/)',
    ],
    [`<a href="https://temporal.io">Temporal${hint}</a>`, '[Temporal](https://temporal.io)'],
    [
      `<a href="https://bsky.app/profile/mattpyle.com"><svg aria-hidden="true"><path d="M0 0"/></svg><span class="reach-text"><span class="reach-label">bluesky</span><span class="reach-detail">@mattpyle.com</span></span>${hint}</a>`,
      '[bluesky @mattpyle.com](https://bsky.app/profile/mattpyle.com)',
    ],
    [`<a href="https://example.com/"><span>ask claude${hint}</span></a>`, '[ask claude](https://example.com/)'],
  ];
  for (const [html, expected] of links) {
    const markdown = pageToMarkdown(page(`<h1>Page</h1>${html}`));
    assert.equal(markdown.includes(expected), true, expected);
    assert.equal(markdown.includes('opens in a new tab'), false, expected);
  }

  const heading = pageToMarkdown(page('<h1>Projects</h1><h2 class="sr-only">All projects</h2>'));
  assert.match(heading, /^## All projects$/m);

  const label = pageToMarkdown(page('<h1>Activity</h1><p><span class="sr-only">bot or agent</span></p>'));
  assert.match(label, /bot or agent/);

  const prose = pageToMarkdown(page('<h1>Page</h1><p>This link (opens in a new tab) is described in prose.</p>'));
  assert.equal(prose.includes('(opens in a new tab)'), true);

  const substring = pageToMarkdown(page('<h1>Page</h1><p>Note<span class="wm-sr-only"> (opens in a new tab)</span></p>'));
  assert.equal(substring.includes('(opens in a new tab)'), true);
});

test('adjacent element siblings do not concatenate into one word', () => {
  const markdown = pageToMarkdown(
    page(
      '<h1>Home</h1><ol><li><a href="/changelog/x"><span><time datetime="2026-08-02">02 AUG 2026</time><span>feature</span></span><span>A guest book</span></a></li></ol>'
    )
  );
  assert.match(markdown, /02 AUG 2026 feature A guest book/);
});

test('code blocks keep their whitespace', () => {
  const markdown = pageToMarkdown(
    page('<h1>Page</h1><pre><code>const a = 1;\nconst b = 2;</code></pre>')
  );
  assert.match(markdown, /```\nconst a = 1;\nconst b = 2;\n```/);
});

test('frontmatter carries the head metadata, decoded', () => {
  assert.deepEqual(extractMetadata(page('<h1>x</h1>')), {
    title: 'Page — Matt Pyle',
    description: 'A page.',
    canonical: 'https://www.mattpyle.com/page/',
  });

  const markdown = pageToMarkdown(page('<h1>Page</h1>'));
  assert.match(markdown, /^---\n/);
  assert.match(markdown, /title: "Page — Matt Pyle"/);
  assert.match(markdown, /canonical: https:\/\/www\.mattpyle\.com\/page\//);
  assert.match(markdown, /source: https:\/\/www\.mattpyle\.com\/page\//);
});

test('a table caption goes ahead of the table as a paragraph', () => {
  const markdown = pageToMarkdown(
    page(
      '<h1>Fix</h1><table><caption>Pages that send a Link header</caption><thead><tr><th>Before</th><th>After</th></tr></thead><tbody><tr><td>0 of 16</td><td>16 of 16</td></tr></tbody></table>'
    )
  );
  assert.match(markdown, /Pages that send a Link header\n\n\| Before \| After \|\n\| --- \| --- \|\n\| 0 of 16 \| 16 of 16 \|/);
});

test('a definition list of short facts becomes one line per fact', () => {
  const markdown = pageToMarkdown(
    page('<h1>Fix</h1><dl><div><dt>fixed</dt><dd><time>11 Nov 2026</time></dd></div><div><dt>type</dt><dd>agent readiness</dd></div></dl>')
  );
  assert.match(markdown, /-\s+fixed: 11 Nov 2026\n-\s+type: agent readiness/);
});

test('a definition list that runs to prose is left to the converter', () => {
  const prose = 'One worker sits behind this endpoint, so a busy moment is a real wait rather than a slow site.';
  const markdown = pageToMarkdown(page(`<h1>Steward</h1><dl><div><dt>Queued means queued</dt><dd>${prose}</dd></div></dl>`));
  assert.equal(/^-\s+Queued means queued:/m.test(markdown), false);
  assert.ok(markdown.includes(prose));
});

test('a link to the page own markdown file is dropped', () => {
  const head = '<link rel="alternate" type="text/markdown" href="https://www.mattpyle.com/page.md">';
  const markdown = pageToMarkdown(
    page('<h1>Page</h1><p>Body. <a href="/page.md">view markdown</a> <a href="/other.md">other</a></p>', head)
  );
  assert.equal(markdown.includes('](/page.md)'), false);
  assert.equal(markdown.includes('view markdown'), false);
  assert.match(markdown, /\[other\]\(\/other\.md\)/);
});

test('a label left alone by a dropped self-link goes with it', () => {
  const head = '<link rel="alternate" type="text/markdown" href="https://www.mattpyle.com/about.md">';
  const markdown = pageToMarkdown(
    page(
      '<h1>About</h1><div class="rail-fact"><span class="rail-label">writing here since</span><span class="rail-value">July 2026</span></div>' +
        '<div class="rail-fact"><span class="rail-label">this page as data</span><a href="/about.md" class="rail-action rail-md">about.md</a></div>',
      head
    )
  );
  assert.equal(markdown.includes('this page as data'), false);
  assert.match(markdown, /writing here since July 2026\n$/);
});

test('adjacent elements inside code are not separated by a space', () => {
  const block = pageToMarkdown(
    page('<h1>Page</h1><pre><code><span>const</span><span>a</span></code></pre>')
  );
  assert.match(block, /```\nconsta\n```/);
  const inline = pageToMarkdown(page('<h1>Page</h1><p><code><span>x</span><span>y</span></code></p>'));
  assert.match(inline, /`xy`/);
});
