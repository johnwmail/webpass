/**
 * Entry Management E2E tests.
 * Tests CRUD operations for password entries.
 */

import { test, expect } from '@playwright/test';
import { registerAndLogin } from '../helpers/registration';
import { generateTestUser } from '../helpers/test-data';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';


test.describe('Entry Management', () => {
  let testUser: TestUser;

  test.afterEach(async () => {
    // Cleanup: Delete test account after each test
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('create new entry', async ({ page }) => {
    testUser = await generateTestUser();
    await registerAndLogin(page, testUser);

    // Click "New Entry" button
    await page.getByRole('button', { name: 'Entry' }).click();

    // Wait for form to appear
    await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });

    // Fill in the form using placeholders
    await page.getByPlaceholder('e.g. Email (optional)').fill('TestFolder');
    await page.getByPlaceholder('Entry name').fill('testentry');
    await page.getByPlaceholder('Password').fill('testpass123');
    await page.getByPlaceholder('Additional notes, username, URLs...').fill('Test notes');

    // Save
    await page.getByRole('button', { name: /Save/i }).click();

    // Wait for TestFolder to appear in tree (PGP encryption takes time)
    await page.getByText('TestFolder', { exact: false }).waitFor({ timeout: 30000 });
    await expect(page.getByText('TestFolder', { exact: false })).toBeVisible();
  });

  test('create entry with TOTP secret', async ({ page }) => {
    test.setTimeout(60000);
    testUser = await generateTestUser();
    const pgpPassphrase = await registerAndLogin(page, testUser);

    const otpUri = 'otpauth://totp/AWS:user@aws.com?secret=JBSWY3DP';

    await page.getByRole('button', { name: 'Entry' }).click();
    await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByPlaceholder('e.g. Email (optional)').fill('AWS');
    await page.getByPlaceholder('Entry name').fill('aws-totp');
    await page.getByPlaceholder('Password').fill('testpass123');
    await page
      .getByPlaceholder('otpauth://totp/AWS:user@aws.com?secret=...')
      .fill(otpUri);
    await page.getByPlaceholder('Additional notes, username, URLs...').fill('Test notes');
    await page.getByRole('button', { name: /Save/i }).click();

    // Open the entry
    await page.getByText('AWS', { exact: false }).waitFor({ timeout: 30000 });
    await page.getByText('AWS', { exact: false }).first().click();
    await page.getByText('aws-totp', { exact: true }).click();

    // Unlock the entry with the PGP passphrase
    await page.getByRole('button', { name: 'Decrypt', exact: true }).click();
    await page.getByPlaceholder('Enter your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();

    // TOTP code is generated client-side after the entry is decrypted
    await expect(page.locator('.otp-code')).toHaveText(/^\d{6}$/);

    // The pass-otp URI is rendered by OTPDisplay, not exposed in Notes
    await page.getByTestId('notes-toggle-btn').click();
    await expect(page.locator('.entry-detail')).toContainText('Test notes');
    await expect(page.locator('.entry-detail')).not.toContainText('otpauth://');
  });

  test('create entry with generated password', async ({ page }) => {
    testUser = await generateTestUser();
    await registerAndLogin(page, testUser);

    // Click "New Entry" button
    await page.getByRole('button', { name: 'Entry' }).click();
    await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });

    // Fill in basic info using placeholders
    await page.getByPlaceholder('e.g. Email (optional)').fill('Social');
    await page.getByPlaceholder('Entry name').fill('twitter');

    // Click generate password button
    await page.getByTitle('Generate password').click();

    // Wait for generator modal
    await page.getByText('Password Generator', { exact: false }).waitFor({ timeout: 10000 });

    // Click generate button in modal
    await page.getByRole('button', { name: /Generate/i }).first().click();
    
    // Wait a moment for password to be generated
    await page.waitForTimeout(500);

    // Click the "Use" button to apply password and close modal
    await page.getByRole('button', { name: /Use/i }).click();

    // The generated password must be filled into the form
    const passwordValue = await page.getByPlaceholder('Password').inputValue();
    expect(passwordValue.length).toBeGreaterThanOrEqual(8);

    // Save entry
    await page.getByRole('button', { name: /Save/i }).click();

    // Verify Social folder was created
    await page.getByText('Social', { exact: false }).waitFor({ timeout: 30000 });
    await expect(page.getByText('Social', { exact: false })).toBeVisible();
  });

  test('search entries filters the tree', async ({ page }) => {
    testUser = await generateTestUser();
    await registerAndLogin(page, testUser);

    for (const name of ['gmail', 'slack']) {
      await page.getByRole('button', { name: 'Entry' }).click();
      await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });
      await page.getByPlaceholder('e.g. Email (optional)').fill('SearchTest');
      await page.getByPlaceholder('Entry name').fill(name);
      await page.getByPlaceholder('Password').fill(`${name}-pass`);
      await page.getByRole('button', { name: /Save/i }).click();
      await page.getByText('SearchTest', { exact: false }).waitFor({ timeout: 30000 });
      await expect(page.getByRole('button', { name: /Entry/i })).toBeVisible({ timeout: 10000 });
    }

    const searchInput = page.getByPlaceholder('Search entries...');
    await searchInput.fill('gmail');

    // Matching entry stays visible; non-matching entry is filtered out.
    await expect(page.getByText('gmail', { exact: true })).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('slack', { exact: true })).toHaveCount(0);

    await searchInput.fill('');
    await expect(page.getByText('SearchTest', { exact: false })).toBeVisible({ timeout: 5000 });
    await searchInput.fill('slack');
    await expect(page.getByText('slack', { exact: true })).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('gmail', { exact: true })).toHaveCount(0);
  });

});
