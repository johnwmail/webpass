/**
 * Registration E2E tests - Open Mode (no TOTP code required).
 *
 * Open Mode: REGISTRATION_ENABLED=true, REGISTRATION_TOTP_SECRET not set.
 *
 * @tags @open @registration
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
  if (data.mode !== 'open') {
    throw new Error(`Open registration spec requires open mode, got ${data.mode}`);
  }
});

test.describe('Registration - Open Mode', () => {
  let testUser: TestUser;

  test.afterEach(async () => {
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('register without TOTP code', async ({ page }) => {
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;
    await registerNewAccount(page, testUser, pgpPassphrase);
  });

  test('registration code field is not shown and setup proceeds without it', async ({ page }) => {
    testUser = await generateTestUser();

    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Step 2 of 4: Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    await expect(page.getByPlaceholder('6-digit code from admin (required)')).not.toBeVisible();
    await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
    await page.getByPlaceholder('Confirm your password').fill(testUser.password);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('Step 3 of 4: PGP Key', { exact: false }).waitFor({ timeout: 10000 });
  });

  test('existing account setup with PGP import - happy path', async ({ page }, testInfo) => {
    test.setTimeout(120000);
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;
    await existingAccountImportHappyPath(page, testInfo, testUser, pgpPassphrase);
  });

  test('existing account setup with PGP import and 2FA enabled', async ({ page }, testInfo) => {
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
