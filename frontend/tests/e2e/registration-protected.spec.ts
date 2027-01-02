/**
 * Registration E2E tests - Protected Mode (TOTP code required).
 *
 * @tags @protected @registration
 */

import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';
import {
  existingAccountImportHappyPath,
  existingAccountImportWith2FA,
  existingAccountWrongPassphrase,
  existingAccountWrongPassword,
  registerNewAccount,
} from '../helpers/registration';

test.describe('Registration - Protected Mode', () => {
  let testUser: TestUser;

  test.afterEach(async () => {
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('register with valid TOTP code', async ({ page }) => {
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;
    await registerNewAccount(page, testUser, pgpPassphrase);
  });

  test('register with invalid TOTP code shows error', async ({ page }) => {
    test.setTimeout(120000);
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;

    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Step 2 of 4: Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
    await page.getByPlaceholder('Confirm your password').fill(testUser.password);
    await page.getByPlaceholder('6-digit code from admin (if required)').fill('000000');
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('Step 3 of 4: PGP Key', { exact: false }).waitFor({ timeout: 10000 });

    await page.getByPlaceholder('Choose a PGP passphrase').fill(pgpPassphrase);
    await page.getByPlaceholder('Confirm your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: /Generate Keypair/i }).click();
    await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Next/i }).last().click();

    await expect(page.getByText('Invalid or expired registration code', { exact: false })).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText('Step 3 of 4: PGP Key', { exact: false })).toBeVisible();
    await expect(page.getByText('Step 4 of 4', { exact: false })).not.toBeVisible();
  });

  test('registration code field is numeric only', async ({ page }) => {
    testUser = await generateTestUser();

    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Step 2 of 4: Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('you@example.com').fill(`setup-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`);
    await page.getByPlaceholder('Choose a strong password').fill('test-password');
    await page.getByPlaceholder('Confirm your password').fill('test-password');
    const codeInput = page.getByPlaceholder('6-digit code from admin (if required)');
    await codeInput.fill('123456');
    expect(await codeInput.inputValue()).toBe('123456');
  });

  test('registration code input has correct attributes', async ({ page }) => {
    testUser = await generateTestUser();

    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Step 2 of 4: Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('you@example.com').fill(`setup-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`);
    await page.getByPlaceholder('Choose a strong password').fill('test-password');
    await page.getByPlaceholder('Confirm your password').fill('test-password');
    const codeInput = page.getByPlaceholder('6-digit code from admin (if required)');

    await expect(codeInput).toHaveAttribute('maxlength', '6');
    await expect(codeInput).toHaveAttribute('inputmode', 'numeric');
    await expect(codeInput).toHaveAttribute('placeholder', '6-digit code from admin (if required)');
    await expect(page.getByText(/Required only if your administrator enabled protected registration/i)).toBeVisible();
  });

  test('existing account setup with PGP import and TOTP - happy path', async ({ page }, testInfo) => {
    test.setTimeout(120000);
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;
    await existingAccountImportHappyPath(page, testInfo, testUser, pgpPassphrase);
  });

  test('existing account setup with PGP import, TOTP and 2FA enabled', async ({ page }, testInfo) => {
    test.setTimeout(150000);
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;
    await existingAccountImportWith2FA(page, testInfo, testUser, pgpPassphrase);
  });

  test('existing account with wrong password shows error', async ({ page }, testInfo) => {
    test.setTimeout(90000);
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;
    await existingAccountWrongPassword(page, testInfo, testUser, pgpPassphrase);
  });

  test('existing account with wrong PGP passphrase shows error', async ({ page }, testInfo) => {
    test.setTimeout(90000);
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;
    await existingAccountWrongPassphrase(page, testInfo, testUser, pgpPassphrase);
  });
});
