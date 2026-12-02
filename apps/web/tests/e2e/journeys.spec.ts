import { expect, test } from '@playwright/test';
import { addToCart, confirmPasswordIfAsked, fillAddress, login, logout, payWithTestCard, USERS } from './helpers';

test.describe.configure({ mode: 'serial' });

test('guests can browse but must sign in to buy, then land back where they were', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.goto('/cart');
  await expect(page).toHaveURL(/\/login\?next=%2Fcart/);
  await login(page, USERS.asha, /\/cart$/, 'here');
});

test('customer buys, pays with a SandPay test card; warehouse packs and ships', async ({ page }) => {
  test.setTimeout(120_000);
  await login(page, USERS.asha);
  await addToCart(page, 'sneakers', /canvas sneakers/i);
  await page.goto('/cart');
  await expect(page.getByText(/canvas sneakers/i).first()).toBeVisible();
  await page.getByRole('link', { name: /go to checkout/i }).click();
  await expect(page).toHaveURL(/\/checkout$/);
  await fillAddress(page);
  await page.getByRole('button', { name: /place order/i }).click();
  await expect(page).toHaveURL(/\/account\/orders\//);
  const orderNumber = (await page.getByRole('heading', { level: 1 }).textContent())!.match(/MS-\d+/)![0];
  await payWithTestCard(page);
  // The order turns paid when the signed SandPay webhook arrives (the page polls).
  await expect(page.getByText(/^paid$/i).first()).toBeVisible({ timeout: 30_000 });
  await logout(page);

  await login(page, USERS.warehouse);
  const card = page.locator('section', { hasText: orderNumber });
  await expect(card).toBeVisible({ timeout: 20_000 });
  await card.getByRole('button', { name: /pack & ship/i }).click();
  await expect(page.getByRole('status').filter({ hasText: `Shipment created for ${orderNumber}` })).toBeVisible();
  await page.goto('/warehouse/shipments');
  await expect(page.getByRole('cell', { name: orderNumber }).first()).toBeVisible();
});

test('capstone: two shoppers race for the last unit — exactly one gets it', async ({ browser }) => {
  test.setTimeout(120_000);
  const [a, b] = await Promise.all([browser.newContext(), browser.newContext()]);
  const [pa, pb] = await Promise.all([a.newPage(), b.newPage()]);
  for (const [p, user] of [
    [pa, USERS.ravi],
    [pb, USERS.meera],
  ] as const) {
    await login(p, user);
    await addToCart(p, 'retro console', /retro game console/i);
    await p.goto('/checkout');
    await fillAddress(p);
  }
  await Promise.all([pa.getByRole('button', { name: /place order/i }).click(), pb.getByRole('button', { name: /place order/i }).click()]);
  const outcome = async (p: typeof pa) => {
    await expect(p.locator('body')).toContainText(/MS-\d+|out of stock|sold out|not enough/i, { timeout: 20_000 });
    return /\/account\/orders\//.test(p.url()) ? 'won' : 'lost';
  };
  const results = await Promise.all([outcome(pa), outcome(pb)]);
  expect(results.sort()).toEqual(['lost', 'won']);
  await Promise.all([a.close(), b.close()]);
});

test('seller creates a draft product with a variant', async ({ page }) => {
  await login(page, USERS.urban);
  await page.goto('/seller/products/new');
  await page.getByLabel(/^title/i).fill('E2E Linen Shirt');
  await page.getByLabel(/^category/i).selectOption({ index: 1 });
  await page.getByLabel(/sku code/i).fill('UT-E2E-LINEN-M');
  await page.getByLabel(/price/i).first().fill('1499');
  await page.getByRole('button', { name: /create draft/i }).click();
  await expect(page.getByRole('heading', { name: 'E2E Linen Shirt' })).toBeVisible();
  await expect(page.getByText('UT-E2E-LINEN-M', { exact: true })).toBeVisible();
});

test('a seller cannot open another role’s area', async ({ page }) => {
  await login(page, USERS.tech);
  await page.goto('/admin');
  await expect(page).toHaveURL(/\/forbidden/);
  await page.goto('/checkout');
  await expect(page).toHaveURL(/\/forbidden/);
});

test('admin approves a pending seller and sees reports', async ({ page }) => {
  await login(page, USERS.admin);
  await expect(page.getByText(/GMV/).first()).toBeVisible();
  await page.goto('/admin/sellers');
  const row = page.getByRole('row', { name: /paper/i });
  await row.getByRole('button', { name: 'Approve' }).click();
  await confirmPasswordIfAsked(page);
  await expect(row.getByText(/approved/i)).toBeVisible();
});
