/**
 * Registration E2E tests - Disabled Mode (registration not allowed).
 *
 * Disabled Mode: REGISTRATION_ENABLED=false.
 * The public registration mode endpoint is intentionally removed, so the user
 * only learns registration is disabled when the server rejects account creation.
 *
 * @tags @disabled @registration
 */

import { test, expect } from '@playwright/test';

test.describe('Registration - Disabled Mode', () => {
  test('setup shows server error when registration is disabled', async ({ page }) => {
    test.setTimeout(120000);
    const pgpPassphrase = `pgp-disabled-${Date.now()}`;

    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Step 2 of 4: Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('you@example.com').fill(`setup-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`);
    await page.getByPlaceholder('Choose a strong password').fill('password12345');
    await page.getByPlaceholder('Confirm your password').fill('password12345');
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('Step 3 of 4: PGP Key', { exact: false }).waitFor({ timeout: 10000 });

    await page.getByPlaceholder('Choose a PGP passphrase').fill(pgpPassphrase);
    await page.getByPlaceholder('Confirm your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: /Generate Keypair/i }).click();
    await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Next/i }).last().click();

    await expect(page.getByText('Registration is disabled on this server', { exact: false })).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText('Step 3 of 4: PGP Key', { exact: false })).toBeVisible();
    await expect(page.getByText('Step 4 of 4', { exact: false })).not.toBeVisible();
  });
});
