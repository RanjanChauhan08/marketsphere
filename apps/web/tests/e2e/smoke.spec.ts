import { expect, test } from '@playwright/test';

test('storefront, search and sign-in render on this device', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.goto('/search?q=headphones');
  await expect(page.getByRole('link', { name: /headphones/i }).first()).toBeVisible();
  await page.goto('/login');
  await expect(page.getByRole('button', { name: /sign in/i })).toBeVisible();
  // Nothing should overflow horizontally on small screens.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
