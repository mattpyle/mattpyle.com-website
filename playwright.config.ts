import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright config for the deterministic accessibility suite (`npm run a11y`).
 *
 * Never in the `build` chain, and runnable on demand. In CI a red spec blocks the merge.
 *
 * The suite targets a SERVED PRODUCTION BUILD, not `astro dev`. Dev renders CSS,
 * fonts and images differently (see CLAUDE.md, Authoring content), and half of
 * what these checks assert — focus rings, reflow, reduced motion — is CSS.
 * `npm run a11y` builds when stale; `npm run a11y:run` reuses whatever is in
 * dist/client, which is the fast loop while iterating on a check.
 *
 * `npm run preview` is deliberately not used here: the Vercel adapter rejects
 * `astro preview`, so this serves dist/client the same way the scoreboard's
 * audit method does — via scripts/serve-built-site.mjs, which is `serve
 * dist/client` plus a fallback to the adapter's render function for the routes
 * that no longer prerender. /scorecard is one of them, and a plain static
 * server 404s it.
 */
const PORT = 4321;

export default defineConfig({
  testDir: './tests/a11y',
  // Fails before any spec when the adopted server is not this checkout's build, or was started
  // without the fixture environment. See the docblock in global-setup.ts.
  globalSetup: './tests/a11y/global-setup.ts',
  // The aria goldens live next to the suite, one file per template, so a diff
  // shows up in review as a readable YAML change.
  snapshotPathTemplate: '{testDir}/__snapshots__/{arg}{ext}',
  fullyParallel: true,
  workers: process.env.CI ? undefined : 6,
  forbidOnly: !!process.env.CI,
  // Zero retries on purpose: this is a spike measuring flake. A retry would
  // hide exactly the signal the card is asking for.
  retries: 0,
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    // A desktop viewport for everything except the reflow spec, which overrides it.
    viewport: { width: 1280, height: 900 },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  webServer: {
    command: `node scripts/serve-built-site.mjs --port ${PORT}`,
    url: `http://localhost:${PORT}`,
    // The traffic tables on /scorecard read a store that does not exist locally or on a runner.
    // Without this the section only ever renders its unavailable state, and its tables would ship
    // never having been scanned by axe, reflowed at 320px, or seen by the aria golden.
    //
    // AUDIT_REPORT_FIXTURE is the same device for /audit, whose report shape needs a finished
    // run behind it and gets one from neither a store nor a Temporal namespace on a runner.
    // Without it every /audit row in this suite would measure the empty form. See
    // src/lib/audit-fixture.mjs.
    env: { AGENT_TRAFFIC_FIXTURE: '1', AUDIT_REPORT_FIXTURE: '1' },
    // CI normally refuses to reuse a server, so a stale process cannot make a
    // run pass against yesterday's build. The a11y workflow is the deliberate
    // exception: it has already built once and served dist/client on this port
    // for the axe audit, and `--no-port-switching` means a second `serve` here
    // would not fall back to 4322, it would just fail. A11Y_REUSE_SERVER is the
    // workflow saying "that server is mine, and it is this commit's build".
    reuseExistingServer: !process.env.CI || process.env.A11Y_REUSE_SERVER === '1',
    timeout: 60_000,
  },
});
