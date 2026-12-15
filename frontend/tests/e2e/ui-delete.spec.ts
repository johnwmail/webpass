/**
 * UI Delete E2E tests.
 * Tests entry deletion via UI (not API) after logout/login.
 */

import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import { fillRegistrationCode } from '../helpers/ui';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';

/**
 * Helper function to register and login via UI
 */
async function registerAndLogin(page: any) {
  const pgpPassphrase = `pgp-pass-${Date.now()}`;
  const testUser = await generateTestUser();

  await page.goto('/');
  await page.getByRole('button', { name: /Get Started/i }).click();
  await page.waitForSelector('input[type="url"]', { timeout: 5000 });
  await page.getByRole('button', { name: /Next/i }).first().click();
  await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

  await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
  await page.getByPlaceholder('Confirm your password').fill(testUser.password);
    await fillRegistrationCode(page, testUser.registrationCode);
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

  // Login
  await page.locator('.account-item').first().click({ timeout: 5000 });
  await page.getByPlaceholder('Enter your login password').fill(testUser.password);
  await page.getByRole('button', { name: /Login/i }).click();
  await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

  return { testUser, pgpPassphrase };
}

/**
 * Logout via UI
 */
async function logout(page: any) {
  await page.getByRole('button', { name: /Settings/i }).click();
  await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: /Logout/i }).click();
  await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
}

/**
 * Create an entry via UI
 */
async function createEntry(page: any, folder: string, name: string, password: string) {
  await page.getByRole('button', { name: /Entry/i }).first().click();
  await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByPlaceholder('e.g. Email (optional)').fill(folder);
  await page.getByPlaceholder('Entry name').fill(name);
  await page.getByPlaceholder('Password').fill(password);
  await page.getByRole('button', { name: /Save/i }).click();
  await page.getByText(folder, { exact: false }).waitFor({ timeout: 30000 });
  await expect(page.getByRole('button', { name: /Entry/i }).first()).toBeVisible({ timeout: 10000 });
}

async function entryPaths(page: any): Promise<string[]> {
  return await page.evaluate(async () => {
    const api = (window as any).__webpass?.session?.api;
    if (!api) throw new Error('No API client in session');
    const entries: Array<{ path: string }> = await api.listEntries();
    return entries.map((e) => e.path);
  });
}

/**
 * Close any open modal by clicking the overlay
 */
async function closeModal(page: any) {
  const modalOverlay = page.locator('.modal-overlay');
  if (await modalOverlay.isVisible().catch(() => false)) {
    await modalOverlay.first().click({ position: { x: 10, y: 10 } });
    await page.waitForTimeout(1000);
  }
}

/**
 * Delete entry via right-click context menu
 */
async function deleteViaRightClick(page: any, folderName: string, entryName: string) {
  const folder = page.getByText(folderName, { exact: false }).first();
  await folder.click();
  const entry = page.getByText(entryName, { exact: true }).first();
  await entry.waitFor({ timeout: 5000 });
  await entry.click({ button: 'right' });
  const menuDelete = page.locator('.context-menu').getByRole('button', { name: /Delete/i });
  await menuDelete.waitFor({ timeout: 5000 });
  await menuDelete.click();
  const confirmDialog = page.locator('.modal').filter({ hasText: 'Delete Entry' });
  const confirm = confirmDialog.getByRole('button', { name: /Delete/i }).last();
  await confirm.waitFor({ timeout: 5000 });
  await confirm.click();
  await expect(page.getByText(entryName, { exact: true })).toHaveCount(0, { timeout: 10000 });
}

test.describe('UI Delete - After Logout/Login', () => {
  let testUser: TestUser;
  let pgpPassphrase: string;

  test.afterEach(async () => {
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('delete entry via right-click context menu after logout/login', async ({ page }) => {
    test.setTimeout(120000); // 2 minutes

    // Step 1: Register and login
    const result = await registerAndLogin(page);
    testUser = result.testUser;
    pgpPassphrase = result.pgpPassphrase;

    // Step 2: Create two entries in separate folders
    await createEntry(page, 'FolderOne', 'Entry One', 'Password123!');
    await createEntry(page, 'FolderTwo', 'Entry Two', 'Password456!');

    const pathsBefore = await entryPaths(page);
    expect(pathsBefore).toContain('FolderOne/Entry One');
    expect(pathsBefore).toContain('FolderTwo/Entry Two');

    // Step 3 + 4: Logout and re-login
    await logout(page);
    await page.locator('.account-item').first().click({ timeout: 5000 });
    await page.getByPlaceholder('Enter your login password').fill(testUser.password);
    await page.getByRole('button', { name: /Login/i }).click();
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

    // Step 5: Delete Entry One via right-click context menu.
    await deleteViaRightClick(page, 'FolderOne', 'Entry One');

    // Step 6: Entry One is gone and Entry Two still exists (server state).
    await expect.poll(async () => (await entryPaths(page)).includes('FolderOne/Entry One')).toBe(false);
    const pathsAfter = await entryPaths(page);
    expect(pathsAfter).toContain('FolderTwo/Entry Two');
    await expect(page.locator('.error-msg')).toHaveCount(0);
  });
});
