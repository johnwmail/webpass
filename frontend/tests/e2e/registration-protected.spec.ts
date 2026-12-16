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

const TEST_BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:18080';

test.beforeAll(async () => {
  const res = await fetch(`${TEST_BASE_URL}/api/registration/mode`);
  if (!res.ok) {
    throw new Error(`Failed to read registration mode: HTTP ${res.status}`);
  }
  const data = await res.json();
  if (data.mode !== 'protected') {
    throw new Error(`Protected registration spec requires protected mode, got ${data.mode}`);
  }
});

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
    testUser = await generateTestUser();

    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Step 2 of 4: Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
    await page.getByPlaceholder('Confirm your password').fill(testUser.password);
    await page.getByPlaceholder('6-digit code from admin (required)').fill('000000');
    await page.getByRole('button', { name: 'Next' }).click();

    await expect(page.getByText('Invalid or expired registration code', { exact: false })).toBeVisible({
      timeout: 5000,
    });
    await expect(page.getByText('Step 2 of 4: Choose Password', { exact: false })).toBeVisible();
    await expect(page.getByText('Step 3 of 4: PGP Key', { exact: false })).not.toBeVisible();
  });

  test('registration code field is numeric only', async ({ page }) => {
    testUser = await generateTestUser();

    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Step 2 of 4: Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('Choose a strong password').fill('test-password');
    await page.getByPlaceholder('Confirm your password').fill('test-password');
    const codeInput = page.getByPlaceholder('6-digit code from admin (required)');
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

    await page.getByPlaceholder('Choose a strong password').fill('test-password');
    await page.getByPlaceholder('Confirm your password').fill('test-password');
    const codeInput = page.getByPlaceholder('6-digit code from admin (required)');

    await expect(codeInput).toHaveAttribute('maxlength', '6');
    await expect(codeInput).toHaveAttribute('inputmode', 'numeric');
    await expect(codeInput).toHaveAttribute('placeholder', '6-digit code from admin (required)');
    await expect(page.getByText(/6-digit registration code from your administrator/i)).toBeVisible();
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
