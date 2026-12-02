import { expect, type Page } from '@playwright/test';

export const PASSWORD = 'Password123!';
export const USERS = {
  asha: 'asha@marketsphere.test',
  ravi: 'ravi@marketsphere.test',
  meera: 'meera@marketsphere.test',
  urban: 'seller.urbanthreads@marketsphere.test',
  tech: 'seller.techhaven@marketsphere.test',
  newbie: 'seller.newbie@marketsphere.test',
  warehouse: 'warehouse.blr@marketsphere.test',
  support: 'support@marketsphere.test',
  admin: 'admin@marketsphere.test',
};
const isOperator = (email: string) => /^(warehouse|support|admin)/.test(email);
const AREA = (email: string) =>
  email.startsWith('seller.')
    ? /\/seller$/
    : email.startsWith('warehouse')
      ? /\/warehouse$/
      : email.startsWith('support')
        ? /\/support$/
        : email.startsWith('admin')
          ? /\/admin$/
          : /:\d+\/$/;

/** Signs in; operators read the demo one-time code from the screen and complete MFA. */
export async function login(page: Page, email: string, expectUrl: RegExp = AREA(email), from = '/login') {
  if (from !== 'here') await page.goto(from);
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/password/i).fill(PASSWORD);
  await page.getByRole('button', { name: /sign in/i }).click();
  if (isOperator(email)) {
    const code = page.getByTestId('dev-code');
    await expect(code).toBeVisible();
    await page.getByRole('textbox', { name: /code/i }).fill((await code.textContent())!.trim());
    await page.getByRole('button', { name: /verify/i }).click();
  }
  await expect(page).toHaveURL(expectUrl);
}

export async function logout(page: Page) {
  await page
    .getByRole('button', { name: /sign out/i })
    .first()
    .click();
  await expect(page).toHaveURL(/\/login|:\d+\/$/);
}

export async function addToCart(page: Page, search: string, title: RegExp) {
  await page.goto(`/search?q=${encodeURIComponent(search)}`);
  await page.getByRole('link', { name: title }).first().click();
  await page.getByRole('button', { name: /add to cart/i }).click();
  await expect(page.getByRole('link', { name: /cart, [1-9]/i })).toBeVisible();
}

export async function fillAddress(page: Page) {
  await page.getByLabel(/full name/i).fill('E2E Shopper');
  await page.getByLabel(/address line 1/i).fill('12 Synthetic Lane');
  await page.getByLabel(/^city/i).fill('Pune');
  await page.getByLabel(/^state/i).fill('Maharashtra');
  await page.getByLabel(/pin code/i).fill('411001');
  await page.getByLabel(/^phone/i).fill('+919800000123');
}

export async function payWithTestCard(page: Page, card = '4242424242424242') {
  await page.getByLabel(/card number/i).fill(card);
  await page.getByLabel(/^month/i).fill('12');
  await page.getByLabel(/^year/i).fill('2030');
  await page.getByLabel(/^cvc/i).fill('123');
  await page.getByRole('button', { name: /^pay /i }).click();
}

/** Answers the "Confirm it's you" dialog if it appears. */
export async function confirmPasswordIfAsked(page: Page) {
  const dialog = page.getByRole('dialog', { name: /confirm it/i });
  if (await dialog.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await dialog.getByLabel(/password/i).fill(PASSWORD);
    await dialog.getByRole('button', { name: /confirm/i }).click();
  }
}
