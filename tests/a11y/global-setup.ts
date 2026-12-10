import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FullConfig } from '@playwright/test';

import { CI_PORT } from '../../scripts/lib/a11y-port.mjs';

const STAMP_FILE = fileURLToPath(new URL('../../dist/client/build-stamp.txt', import.meta.url));

const FIXTURE_MARKER = 'perplexitybot';

function portHint(baseURL: string): string {
  const port = new URL(baseURL).port;
  const origin =
    Number(port) === CI_PORT
      ? `Port ${port} is the CI port.`
      : `Port ${port} is derived from this checkout's path, and another checkout's server may hold it.`;
  return `${origin} Find the process with \`netstat -ano | findstr :${port}\`, stop it with \`taskkill /PID <pid> /F\`, then run again.`;
}

function excerpt(text: string): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  return flat.length > 120 ? `${flat.slice(0, 120)}...` : flat || '(empty)';
}

export default async function globalSetup(config: FullConfig) {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) throw new Error('a11y global setup: no baseURL in playwright.config.ts');

  let expected: string;
  try {
    expected = readFileSync(STAMP_FILE, 'utf8').trim();
  } catch {
    throw new Error(
      'a11y global setup: dist/client/build-stamp.txt is missing. Run `npm run build` first (`npm run a11y` does).'
    );
  }

  const stampResponse = await fetch(new URL('/build-stamp.txt', baseURL));
  const found = (await stampResponse.text()).trim();
  if (stampResponse.status !== 200 || found !== expected) {
    const shown = stampResponse.status === 200 ? excerpt(found) : `HTTP ${stampResponse.status}, ${excerpt(found)}`;
    throw new Error(
      [
        `a11y global setup: the server on ${baseURL} is not serving this checkout's build.`,
        `  expected stamp: ${expected}`,
        `  found stamp:    ${shown}`,
        `A server left over from an earlier build, or another checkout's server, was adopted. ${portHint(baseURL)}`,
      ].join('\n')
    );
  }

  const activity = await (await fetch(new URL('/activity', baseURL))).text();
  if (!activity.includes(FIXTURE_MARKER)) {
    throw new Error(
      [
        `a11y global setup: /activity on ${baseURL} does not show the traffic fixture rows.`,
        'The server was started without AGENT_TRAFFIC_FIXTURE=1, so every traffic table renders its unavailable state.',
        `A server left over from a manual \`npm run serve\` was adopted. ${portHint(baseURL)}`,
      ].join('\n')
    );
  }
}
