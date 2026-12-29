import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

declare global {
  interface Window {
    __cspViolations: string[];
  }
}

const SHAPES = [
  { path: '/audit', status: 200, proof: '.audit-form' },
  { path: '/audit?url=https://example.com', status: 200, proof: '.report-summary' },
  { path: '/audit?url=https://aged.example.com', status: 200, proof: '.rerun' },
  { path: '/audit?url=https://no-fixes.example.com', status: 200, proof: '.fixes-none' },
  { path: '/audit?url=file:///etc/hosts', status: 400, proof: '#audit-error' },
  { path: '/activity', status: 200, proof: '.act-chart-svg' },
  { path: '/activity?fixture=empty', status: 200, proof: '.act-empty-lead' },
];

for (const appearance of ['modern', 'retro']) {
  for (const { path, status, proof } of SHAPES) {
    test(`csp: the served policy refuses nothing on ${path} (${appearance})`, async ({ page }) => {
      await installPageLoadCounter(page);
      await page.addInitScript(mode => {
        localStorage.setItem('mattpyle:appearance', mode);
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', event => {
          const at = event.target instanceof Element ? event.target.outerHTML.slice(0, 120) : event.sourceFile;
          window.__cspViolations.push(`${event.effectiveDirective} refused ${event.blockedURI}: ${at}`);
        });
      }, appearance);

      const response = await gotoSettled(page, path);
      expect(response?.status()).toBe(status);
      const policy = response?.headers()['content-security-policy'];
      expect(policy, 'the response carries no script-src').toContain('script-src ');
      expect(policy, 'the response carries no style-src').toContain('style-src ');
      await expect(page.locator(proof)).toHaveCount(1);
      await expect(page.locator('html[data-appearance="retro"]')).toHaveCount(appearance === 'retro' ? 1 : 0);

      expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);

      const unrun = await page.evaluate(() =>
        [...document.querySelectorAll('*')].flatMap(element =>
          [...element.attributes]
            .filter(({ name, value }) => name.startsWith('on') || /^\s*javascript:/i.test(value))
            .map(({ name, value }) => `<${element.localName} ${name}="${value}">`),
        ),
      );
      expect(unrun, 'event handler attributes and javascript: URLs').toEqual([]);

      await page.evaluate(() => {
        const control = document.createElement('script');
        control.textContent = 'window.__cspViolations.push("the control script ran")';
        document.body.append(control);
      });
      await expect
        .poll(() => page.evaluate(() => window.__cspViolations), { message: 'the control script was not refused' })
        .toEqual([expect.stringMatching(/^script-src-elem refused inline/)]);
    });
  }
}

test('audit: a parameter the page does not read answers 308 to the canonical URL', async ({ request }) => {
  const redirected = await request.get('/audit/?url=https://example.com&n=1', { maxRedirects: 0 });
  expect(redirected.status()).toBe(308);
  const location = redirected.headers()['location'];
  expect(location).toBe('/audit/?url=https%3A%2F%2Fexample.com');
  const canonical = await request.get(location, { maxRedirects: 0 });
  expect(canonical.status()).toBe(200);
});

type Header = { key: string; value: string };

const vercelPolicy = (JSON.parse(readFileSync('vercel.json', 'utf8')).headers as { headers: Header[] }[])
  .flatMap(entry => entry.headers)
  .find(header => header.key === 'Content-Security-Policy')!.value;

function directivesOf(policy: string): Map<string, string> {
  return new Map(
    policy
      .split(';')
      .map(directive => directive.trim())
      .filter(Boolean)
      .map(directive => {
        const [name, ...values] = directive.split(/\s+/);
        return [name, values.join(' ')] as [string, string];
      }),
  );
}

for (const path of ['/audit', '/activity']) {
  test(`csp: ${path} repeats every directive the vercel.json policy sets`, async ({ request }) => {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    const served = directivesOf(response.headers()['content-security-policy']);
    const expected = directivesOf(vercelPolicy);
    expect([...expected.keys()], 'the vercel.json policy sets no frame-ancestors').toContain('frame-ancestors');
    for (const [name, value] of expected) {
      expect(served.get(name), `the served policy lacks or changes ${name}`).toBe(value);
    }
  });
}

for (const path of ['/activity.md', '/audit.md', '/activity.json']) {
  test(`csp: the on-demand endpoint ${path} answers with no policy header of its own`, async ({ request }) => {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    expect(response.headers()['content-security-policy']).toBeUndefined();
  });
}
