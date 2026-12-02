/** Screenshots of every role's main screens for the submission (run with EVIDENCE=1). */
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { login, logout, USERS } from './helpers';

test.skip(!process.env.EVIDENCE, 'set EVIDENCE=1 to capture screenshots');
const out = (name: string) => path.resolve(__dirname, '../../../../evidence/screenshots', `${name}.png`);

const SHOTS: [string | null, string, string][] = [
  [null, '/', '01-storefront-home'],
  [null, '/search?q=cotton', '02-search'],
  [USERS.asha, '/account', '03-customer-orders'],
  [USERS.asha, '/cart', '04-customer-cart'],
  [USERS.urban, '/seller', '05-seller-dashboard'],
  [USERS.urban, '/seller/products', '06-seller-products'],
  [USERS.urban, '/seller/inventory', '07-seller-inventory'],
  [USERS.urban, '/seller/orders', '08-seller-orders'],
  [USERS.urban, '/seller/feeds', '09-seller-feeds'],
  [USERS.warehouse, '/warehouse', '10-warehouse-pick-pack'],
  [USERS.warehouse, '/warehouse/stock', '11-warehouse-stock'],
  [USERS.warehouse, '/warehouse/shipments', '12-warehouse-shipments'],
  [USERS.support, '/support', '13-support-cases'],
  [USERS.support, '/support/reviews', '14-support-reviews'],
  [USERS.admin, '/admin', '15-admin-reports'],
  [USERS.admin, '/admin/sellers', '16-admin-sellers'],
  [USERS.admin, '/admin/operations', '17-admin-operations'],
  [USERS.admin, '/admin/audit', '18-admin-audit'],
];

test('capture screens', async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto('/login');
  await page.screenshot({ path: out('00-login'), fullPage: true });
  let current: string | null = null;
  for (const [user, url, name] of SHOTS) {
    if (user !== current) {
      if (current) await logout(page);
      if (user) await login(page, user);
      current = user;
    }
    await page.goto(url);
    await expect(page.getByRole('status').filter({ hasText: /loading/i })).toHaveCount(0, { timeout: 15_000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: out(name), fullPage: true });
  }
});
