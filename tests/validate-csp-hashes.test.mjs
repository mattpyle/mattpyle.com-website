import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  declaredScriptHashes,
  findStyleAttributes,
  findUnhashedScripts,
  inlineScripts,
  main,
  sha256,
} from '../scripts/validate-csp-hashes.mjs';
import { PRE_PAINT_APPEARANCE_SCRIPT } from '../src/lib/pre-paint-appearance.mjs';

function distWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'validate-csp-hashes-'));
  for (const [name, body] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, body);
  }
  return dir + sep;
}

function page(scripts, { hashes = scripts.map((s) => sha256(s)), extra = '' } = {}) {
  const meta = `<meta http-equiv="content-security-policy" content="script-src 'self' ${hashes
    .map((h) => `'${h}'`)
    .join(' ')}${extra}; style-src 'self';">`;
  const body = scripts.map((s) => `<script>${s}</script>`).join('');
  return `<!doctype html><html><head>${meta}${body}</head><body></body></html>`;
}

test('a page whose inline scripts are all hashed passes', () => {
  const dist = distWith({ 'index.html': page(['alert(1)', 'alert(2)']) });
  const { failures, scriptCount } = findUnhashedScripts(dist);
  assert.deepEqual(failures, []);
  assert.equal(scriptCount, 2);
});

test('an inline script missing from script-src fails', () => {
  const dist = distWith({ 'index.html': page(['alert(1)'], { hashes: [] }) });
  const { failures } = findUnhashedScripts(dist);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /is not in script-src/);
});

test('a one-byte edit to a script invalidates its hash', () => {
  const dist = distWith({
    'index.html': page(['alert(1)'], { hashes: [sha256('alert(1) ')] }),
  });
  assert.equal(findUnhashedScripts(dist).failures.length, 1);
});

test('nested pages are walked, and each is checked against its own CSP', () => {
  const dist = distWith({
    'index.html': page(['alert(1)']),
    'writing/post/index.html': page(['alert(2)'], { hashes: [] }),
  });
  const { failures, pageCount } = findUnhashedScripts(dist);
  assert.equal(pageCount, 2);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /writing[/\\]post/);
});

test('ld+json is skipped — Chrome does not apply script-src to data blocks', () => {
  const html = page([]).replace(
    '</head>',
    '<script type="application/ld+json">{"@context":"https://schema.org"}</script></head>'
  );
  assert.deepEqual(findUnhashedScripts(distWith({ 'index.html': html })).failures, []);
  assert.equal(inlineScripts(html).length, 0);
});

test('external scripts are skipped — they are covered by the source list, not a hash', () => {
  const html = page([]).replace('</head>', '<script src="/_astro/app.js"></script></head>');
  assert.deepEqual(findUnhashedScripts(distWith({ 'index.html': html })).failures, []);
});

test("'unsafe-inline' is reported — it voids every hash in the directive", () => {
  const html = page(['alert(1)'], { extra: " 'unsafe-inline'" });
  const { failures } = findUnhashedScripts(distWith({ 'index.html': html }));
  assert.equal(failures.length, 1);
  assert.match(failures[0], /unsafe-inline/);
});

const withCustomElement = (html) => html.replace('<head>', '<head><vercel-speed-insights></vercel-speed-insights>');

test('a custom element before the meta in <head> fails and names the page', (t) => {
  const printed = t.mock.method(console, 'error', () => {});
  const dist = distWith({
    'index.html': page(['alert(1)']),
    'writing/post/index.html': withCustomElement(page(['alert(1)'])),
  });
  assert.deepEqual(findUnhashedScripts(dist).failures.map((f) => f.replaceAll('\\', '/')), [
    'writing/post/index.html: CSP <meta> is outside <head>, so Chrome ignores it',
  ]);
  assert.equal(main(dist), 1);
  const output = printed.mock.calls.map((call) => call.arguments.join(' ')).join('\n').replaceAll('\\', '/');
  assert.match(output, /outside <head>.*\(1 page\(s\), first: writing\/post\/index\.html\)/);
  assert.doesNotMatch(output, /Add the hash/);
});

test('a clean head passes', (t) => {
  t.mock.method(console, 'log', () => {});
  assert.equal(main(distWith({ 'index.html': page(['alert(1)']) })), 0);
});

test('a problem on several pages is printed once, with the count and the first page', (t) => {
  const printed = t.mock.method(console, 'error', () => {});
  const html = page(['alert(1)'], { hashes: [] });
  assert.equal(main(distWith({ 'a.html': html, 'b.html': html })), 1);
  const lines = printed.mock.calls.map((call) => call.arguments.join(' ')).filter((line) => /not in script-src/.test(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\(2 page\(s\), first: a\.html\)/);
});

test('a build with no HTML page fails and says nothing was checked', (t) => {
  const printed = t.mock.method(console, 'error', () => {});
  assert.equal(main(distWith({ 'robots.txt': 'User-agent: *' })), 1);
  assert.match(printed.mock.calls[0].arguments[0], /no \.html page under .*nothing|no script or style was checked/);
});

test('a page with no CSP meta at all is reported', () => {
  const dist = distWith({ 'index.html': '<!doctype html><html><head></head><body></body></html>' });
  const { failures } = findUnhashedScripts(dist);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /no CSP <meta>/);
});

test("single quotes inside the content attribute do not truncate the hash list", () => {
  const { hashes } = declaredScriptHashes(page(['alert(1)', 'alert(2)']));
  assert.equal(hashes.size, 2);
});

test('script content comes back verbatim, with entities undecoded', () => {
  const source = 'const s = "&amp; &lt; &#39;"; if (1 < 2 && 3 > 2) go();';
  const [script] = inlineScripts(`<html><head><script>${source}</script></head></html>`);
  assert.equal(script.content, source);
  assert.equal(sha256(script.content), sha256(source));
});

test('a > inside an attribute value does not truncate the script', () => {
  const [script] = inlineScripts('<html><head><script data-note="a>b">alert(1)</script></head></html>');
  assert.equal(script.content, 'alert(1)');
});

test('a type with surrounding whitespace is still executable', () => {
  assert.equal(inlineScripts('<html><head><script type=" MODULE ">x()</script></head></html>').length, 1);
});

test('the pre-paint appearance script reads the storage key from appearance.mjs', () => {
  assert.match(PRE_PAINT_APPEARANCE_SCRIPT, /"mattpyle:appearance"/);
  assert.match(PRE_PAINT_APPEARANCE_SCRIPT, /\["retro"\]/);
});

test('a style attribute is reported with the page that holds it', () => {
  const dist = distWith({
    'index.html': page([]),
    'writing/post/index.html': page([]).replace('<body>', '<body><p style="color:red">x</p>'),
  });
  assert.deepEqual(findStyleAttributes(dist), ['writing/post/index.html: <p style="color:red">']);
});

test('a style attribute inside a template is reported', () => {
  const dist = distWith({
    'index.html': page([]).replace('<body>', '<body><template><i style="a:b"></i></template>'),
  });
  assert.deepEqual(findStyleAttributes(dist), ['index.html: <i style="a:b">']);
});

test('a style element, and text that spells a style attribute, are not style attributes', () => {
  const dist = distWith({
    'index.html': page([])
      .replace('</head>', '<style>p{color:red}</style></head>')
      .replace('<body>', '<body><code>&lt;p style="a:b"&gt;</code>'),
  });
  assert.deepEqual(findStyleAttributes(dist), []);
});

for (const directive of ["frame-ancestors 'none'", "report-uri /csp", 'sandbox']) {
  const name = directive.split(' ')[0];
  test(`${name} in a meta policy fails, names the page and points at a header`, (t) => {
    const printed = t.mock.method(console, 'error', () => {});
    const dist = distWith({
      'index.html': page(['alert(1)']),
      'about/index.html': page(['alert(1)'], { extra: `; ${directive}` }),
    });
    assert.deepEqual(findUnhashedScripts(dist).failures.map((f) => f.replaceAll('\\', '/')), [
      `about/index.html: ${name}: a browser ignores this directive in a CSP <meta> and logs a console error`,
    ]);
    assert.equal(main(dist), 1);
    const output = printed.mock.calls.map((call) => call.arguments.join(' ')).join('\n').replaceAll('\\', '/');
    assert.match(output, new RegExp(`${name}: a browser ignores.*\\(1 page\\(s\\), first: about/index\\.html\\)`));
    assert.match(output, /vercel\.json for prerendered pages, src\/middleware\.ts for on-demand pages/);
    assert.doesNotMatch(output, /Add the hash/);
  });
}

test('a directive whose name only starts like an ignored one passes', () => {
  const dist = distWith({ 'index.html': page(['alert(1)'], { extra: "; frame-src 'none'" }) });
  assert.deepEqual(findUnhashedScripts(dist).failures, []);
});
