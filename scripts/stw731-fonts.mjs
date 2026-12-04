// Throwaway: which font drew each text node. Serves the existing build, so run it after `npm run look`.
//   node scripts/stw731-fonts.mjs <out.json> <path>...
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const [out, ...paths] = process.argv.slice(2);
const origin = 'http://127.0.0.1:4455';
const server = spawn(process.execPath, ['scripts/serve-built-site.mjs', '--port', '4455', '--host', '127.0.0.1'], {
  env: { ...process.env, AGENT_TRAFFIC_FIXTURE: '1', AUDIT_REPORT_FIXTURE: '1' },
  stdio: 'ignore',
});

const report = {};
let browser;
try {
  for (let i = 0; i < 120; i += 1) {
    try {
      await fetch(origin);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  browser = await chromium.launch();
  for (const path of paths) {
    for (const [width, height] of [[390, 844], [1280, 800]]) {
      const page = await browser.newPage({ viewport: { width, height } });
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      await page.goto(origin + path, { waitUntil: 'networkidle' });
      await page.evaluate(() => document.fonts.ready);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('DOM.enable');
      await cdp.send('CSS.enable');
      const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
      const targets = [];
      const walk = (node, trail) => {
        const kids = node.children ?? [];
        const text = kids
          .filter((k) => k.nodeType === 3)
          .map((k) => k.nodeValue)
          .join('')
          .trim();
        const pseudo = node.nodeName.startsWith('::');
        if (node.nodeType === 1 && (text || pseudo)) targets.push({ nodeId: node.nodeId, trail, text });
        const seen = {};
        for (const k of kids) {
          if (k.nodeType !== 1) continue;
          seen[k.localName] = (seen[k.localName] ?? 0) + 1;
          walk(k, `${trail}>${k.localName}:${seen[k.localName]}`);
        }
        for (const k of node.pseudoElements ?? []) walk(k, `${trail}${k.nodeName}`);
        for (const k of node.shadowRoots ?? []) walk(k, `${trail}>#shadow`);
      };
      walk(root, '');
      const entries = [];
      for (const target of targets) {
        const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId: target.nodeId }).catch(() => ({ fonts: [] }));
        if (fonts.length === 0) continue;
        entries.push({
          at: target.trail,
          text: target.text.slice(0, 120),
          fonts: fonts.map((f) => `${f.familyName}|${f.isCustomFont ? 'web' : 'system'}|${f.glyphCount}`).sort(),
        });
      }
      report[`${path} @${width}`] = entries;
      await page.close();
    }
  }
} finally {
  await browser?.close();
  server.kill();
}

writeFileSync(out, `${JSON.stringify(report, null, 1)}\n`);
for (const [key, entries] of Object.entries(report)) {
  const families = {};
  for (const entry of entries) {
    for (const font of entry.fonts) {
      const [family, kind, glyphs] = font.split('|');
      families[`${family} (${kind})`] = (families[`${family} (${kind})`] ?? 0) + Number(glyphs);
    }
  }
  console.log(`${key}: ${entries.length} text elements; glyphs per font: ${JSON.stringify(families)}`);
}
