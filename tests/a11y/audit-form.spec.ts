import { test, expect } from '@playwright/test';
import { AGED_ORIGIN } from '../../src/lib/audit-fixture.mjs';

test.use({ javaScriptEnabled: false });

const SERVED_FORMS = [
  { path: '/audit/', forms: 1 },
  { path: `/audit/?url=${encodeURIComponent(AGED_ORIGIN)}`, forms: 1 },
];

for (const { path, forms } of SERVED_FORMS) {
  test(`audit: every form on ${path} ships its status region empty in the served HTML`, async ({ page, request }) => {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    await page.setContent(await response.text());

    const auditForms = page.locator('form[data-audit-form]');
    await expect(auditForms).toHaveCount(forms);
    for (const form of await auditForms.all()) {
      const region = form.locator('[role="status"]');
      await expect(region, 'a status region added after load is not announced').toHaveCount(1);
      await expect(region).toHaveAttribute('aria-live', 'polite');
      await expect(region).toHaveAttribute('data-audit-status', '');
      await expect(region).toBeEmpty();
    }
  });
}
