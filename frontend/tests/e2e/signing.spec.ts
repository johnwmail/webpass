/**
 * Entry signing (integrity) E2E test.
 */
import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';

async function registerAndLogin(page: any, testUser: TestUser) {
  const pgpPassphrase = `pgp-pass-${Date.now()}`;

  await page.goto('/');
  await page.getByRole('button', { name: /Get Started/i }).click();
  await page.waitForSelector('input[type="url"]', { timeout: 5000 });
  await page.getByRole('button', { name: /Next/i }).first().click();
  await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

  await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
  await page.getByPlaceholder('Confirm your password').fill(testUser.password);
  await page.getByPlaceholder('6-digit code from admin (required)').fill((await testUser.registrationCode) || '').catch(() => {});
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('PGP Key', { exact: false }).waitFor({ timeout: 5000 });

  await page.getByPlaceholder('Choose a PGP passphrase').fill(pgpPassphrase);
  await page.getByPlaceholder('Confirm your PGP passphrase').fill(pgpPassphrase);
  await page.getByRole('button', { name: /Generate Keypair/i }).click();
  await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: /Next/i }).last().click();
  await page.getByText('Enable 2FA', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: /Complete Setup/i }).click();
  await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });

  await page.locator('.account-item').first().click({ timeout: 5000 });
  await page.getByPlaceholder('Enter your login password').fill(testUser.password);
  await page.getByRole('button', { name: /Login/i }).click();
  await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

  return pgpPassphrase;
}

async function createEntry(page: any, folder: string, name: string, password: string) {
  await page.getByRole('button', { name: 'Entry' }).click();
  await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByPlaceholder('e.g. Email (optional)').fill(folder);
  await page.getByPlaceholder('Entry name').fill(name);
  await page.getByPlaceholder('Password').fill(password);
  await page.getByRole('button', { name: /Save/i }).click();
}

// Entries live in the "Signing" folder, which may be collapsed.
async function openEntry(page: any, name: string) {
  const entry = page.getByText(name, { exact: false }).first();
  if (!(await entry.isVisible())) {
    await page.getByText('Signing', { exact: true }).first().click();
  }
  await entry.click();
}

test.describe('Entry signing', () => {
  let testUser: TestUser;

  test.afterEach(async () => {
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('signs new entries, warns about unsigned ones and signs them on request', async ({ page }) => {
    test.setTimeout(240000);
    testUser = await generateTestUser();
    const pgpPassphrase = await registerAndLogin(page, testUser);

    // Signing is off by default: a legacy/unsigned entry.
    await createEntry(page, 'Signing', 'alpha-old', 'old-secret-123');
    await page.getByText('Signing', { exact: false }).waitFor({ timeout: 30000 });

    // Enable signing in Settings.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByRole('heading', { name: 'Entry Signing' }).waitFor({ timeout: 5000 });
    await page.getByTestId('sign-entries-toggle').check();
    await expect(page.getByTestId('signing-message')).toContainText(/enabled/i);
    await page.getByRole('button', { name: '✕' }).first().click();

    // Saving a new entry now asks for the PGP passphrase to sign it.
    await createEntry(page, 'Signing', 'beta-new', 'new-secret-456');
    await page.getByRole('heading', { name: 'Sign entry' }).waitFor({ timeout: 10000 });
    await page.getByPlaceholder('Enter your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await page.getByText('New Entry', { exact: false }).waitFor({ state: 'hidden', timeout: 30000 });

    // The new entry verifies; the old one is flagged as unsigned.
    await openEntry(page, 'beta-new');
    await expect(page.getByTestId('entry-signature')).toBeVisible({ timeout: 15000 });
    await openEntry(page, 'alpha-old');
    await expect(page.getByTestId('entry-unsigned')).toBeVisible({ timeout: 15000 });

    // "Sign all entries" signs the old one.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByRole('button', { name: 'Sign all entries' }).click();
    await expect(page.getByTestId('signing-message')).toContainText(/Signed 1 entry/i, { timeout: 30000 });
    await page.getByRole('button', { name: '✕' }).first().click();

    await openEntry(page, 'beta-new');
    await expect(page.getByTestId('entry-signature')).toBeVisible({ timeout: 15000 });
    await openEntry(page, 'alpha-old');
    await expect(page.getByTestId('entry-signature')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('entry-unsigned')).toHaveCount(0);
  });
});
