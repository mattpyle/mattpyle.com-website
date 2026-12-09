import { test } from 'node:test';
import assert from 'node:assert/strict';
import config from '../astro.config.mjs';

const render = async markdown => {
  const renderer = await config.markdown.processor.createRenderer({ syntaxHighlight: false });
  return (await renderer.render(markdown)).code;
};

test('a fenced block has one tab stop, on the pre that scrolls', async () => {
  const html = await render('```js\nconst a = 1;\n```\n');

  assert.match(html, /^<pre tabindex="0"><code class="language-js">/);
  assert.equal(html.match(/tabindex/g).length, 1, html);
});
