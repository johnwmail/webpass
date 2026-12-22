/**
 * Import E2E tests.
 * Tests the import password store functionality.
 */

import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import { fillRegistrationCode } from '../helpers/ui';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';
import * as fs from 'fs';

test.describe('Import Entries', () => {
  let testUser: TestUser;

  test.afterEach(async () => {
    // Cleanup: Delete test account after each test
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('import entries - account migration flow', async ({ page }) => {
    // Set longer timeout for this test as it does full account lifecycle
    test.setTimeout(180000);

    // Capture console errors for debugging
    const consoleErrors: string[] = [];
    page.on('console', msg => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    const accountA = await generateTestUser();
    const accountAPassphrase = `pgp-pass-A-${Date.now()}`;

    // ========== ACCOUNT A: Create and Export ==========
    // Register Account A
    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('Choose a strong password').fill(accountA.password);
    await page.getByPlaceholder('Confirm your password').fill(accountA.password);
    await fillRegistrationCode(page, accountA.registrationCode);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('PGP Key', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('Choose a PGP passphrase').fill(accountAPassphrase);
    await page.getByPlaceholder('Confirm your PGP passphrase').fill(accountAPassphrase);
    await page.getByRole('button', { name: /Generate Keypair/i }).click();
    await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Next/i }).last().click();
    await page.getByText('Enable 2FA', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Complete Setup/i }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });

    // Login to Account A
    await page.locator('.account-item').first().click({ timeout: 5000 });
    await page.getByPlaceholder('Enter your login password').fill(accountA.password);
    await page.getByRole('button', { name: /Login/i }).click();
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

    // Create test entries in Account A
    await page.getByRole('button', { name: 'Entry' }).click();
    await page.waitForSelector('text=New Entry', { timeout: 5000 });
    await page.getByPlaceholder('Entry name').fill('Test/gmail');
    await page.getByPlaceholder('Username').fill('test@gmail.com');
    await page.getByPlaceholder('Password').fill('gmail-password-123');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.waitForSelector('text=Test', { timeout: 30000 });

    await page.getByRole('button', { name: 'Entry' }).click();
    await page.waitForSelector('text=New Entry', { timeout: 5000 });
    await page.getByPlaceholder('Entry name').fill('Test/github');
    await page.getByPlaceholder('Username').fill('testuser');
    await page.getByPlaceholder('Password').fill('github-password-456');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.waitForSelector('text=Test', { timeout: 30000 });

    // pass allows a root entry X.gpg and a folder X/ at the same level.
    // Create both plus an entry inside X that also has the same name.
    for (const [path, password] of [
      ['infra.team@uinvex.com', 'root-collision-pass'],
      ['infra.team@uinvex.com/claude', 'claude-pass'],
      ['infra.team@uinvex.com/infra.team@uinvex.com', 'inner-collision-pass'],
    ]) {
      await page.getByRole('button', { name: 'Entry' }).click();
      await page.waitForSelector('text=New Entry', { timeout: 5000 });
      await page.getByPlaceholder('Entry name').fill(path);
      await page.getByPlaceholder('Password').fill(password);
      await page.getByRole('button', { name: 'Save' }).click();
      await expect
        .poll(
          async () =>
            await page.evaluate(async (p) => {
              const api = (window as any).__webpass?.session?.api;
              if (!api) return false;
              const entries: Array<{ path: string }> = await api.listEntries();
              return entries.some((e) => e.path === p);
            }, path),
          { timeout: 30000 }
        )
        .toBe(true);
    }

    // Open settings and export from Account A
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.waitForSelector('text=Settings', { timeout: 5000 });

    // Export private key
    const [keyDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '📤 Export Private Key' }).click(),
    ]);
    const keyFilePath = await keyDownload.path();

    // Export password store
    const [storeDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '📦 Export All' }).click(),
    ]);
    const storeFilePath = await storeDownload.path();

    // Delete Account A completely
    await page.getByRole('button', { name: '✕' }).click(); // Close settings
    await page.waitForTimeout(1000);

    await page.getByRole('button', { name: 'Settings' }).click();
    await page.waitForSelector('text=Settings', { timeout: 5000 });

    // Scroll to danger zone
    await page.getByRole('heading', { name: 'Danger Zone' }).scrollIntoViewIfNeeded();

    // Click delete account
    await page.getByRole('button', { name: '☠️ Permanently Delete Account' }).click();
    await page.waitForSelector('text=Enter your PGP passphrase', { timeout: 5000 });

    // Enter passphrase and confirm
    await page.getByPlaceholder('Enter your PGP passphrase').fill(accountAPassphrase);
    await page.getByPlaceholder('Enter your login password').fill(accountA.password);
    await page.getByRole('button', { name: 'Confirm' }).last().click();

    // Wait for account deleted and redirect to welcome
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });

    // ========== ACCOUNT B: Create and Import ==========
    const accountB = await generateTestUser();
    const accountBPassphrase = `pgp-pass-B-${Date.now()}`;

    // Register Account B (new account with different keys)
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('Choose a strong password').fill(accountB.password);
    await page.getByPlaceholder('Confirm your password').fill(accountB.password);
    await fillRegistrationCode(page, accountB.registrationCode);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('PGP Key', { exact: false }).waitFor({ timeout: 5000 });

    await page.getByPlaceholder('Choose a PGP passphrase').fill(accountBPassphrase);
    await page.getByPlaceholder('Confirm your PGP passphrase').fill(accountBPassphrase);
    await page.getByRole('button', { name: /Generate Keypair/i }).click();
    await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Next/i }).last().click();
    await page.getByText('Enable 2FA', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Complete Setup/i }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });

    // Login to Account B
    await page.locator('.account-item').first().click({ timeout: 5000 });
    await page.getByPlaceholder('Enter your login password').fill(accountB.password);
    await page.getByRole('button', { name: /Login/i }).click();
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

    // Verify Account B has no entries yet
    await expect(page.getByText('No entries yet')).toBeVisible();

    // Open settings and import into Account B
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.waitForSelector('text=Settings', { timeout: 5000 });
    await page.getByRole('button', { name: '📥 Import .password-store' }).click();
    await page.waitForSelector('text=Import Password Store', { timeout: 5000 });

    // Upload the exported password store from Account A
    await page.locator('input[type="file"][accept=".tar.gz,.tgz,.tar"]').setInputFiles(storeFilePath);
    await page.waitForTimeout(500);

    // Upload the exported private key from Account A
    await page.locator('input[type="file"][accept=".asc,.pgp,.key,.gpg"]').setInputFiles(keyFilePath);
    await page.waitForTimeout(500);

    // Enter Account A's passphrase (to decrypt Account A's private key)
    await page.getByPlaceholder('Enter private key passphrase').fill(accountAPassphrase);
    await page.waitForTimeout(500);

    // Click import button
    const importDialog = page.locator('.modal:has-text("Import Password Store")');
    const importButton = importDialog.getByRole('button', { name: '📥 Import' });
    await importButton.click();

    // Wait for import to complete: the Import dialog closes and entries appear
    // in the sidebar.
    await expect(page.locator('.modal:has-text("Import Password Store")')).toHaveCount(0, { timeout: 90000 });
    await expect(page.locator('.tree-item').filter({ hasText: 'Test' })).toBeVisible({ timeout: 30000 });

    // The Settings modal may still be open behind the import dialog.
    const settingsHeader = page.locator('.modal-header').filter({ hasText: 'Settings' });
    if (await settingsHeader.isVisible().catch(() => false)) {
      await settingsHeader.getByRole('button').first().click();
      await expect(page.locator('.modal-overlay')).toHaveCount(0);
    }

    // Both entries were imported and are listed under the Test folder.
    await page.getByText('Test', { exact: true }).first().click();
    await expect(page.getByText('gmail', { exact: true })).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('github', { exact: true })).toBeVisible({ timeout: 5000 });

    // The same-name root entry and folder both survive import, and expanding
    // the folder shows its children (including the same-name child entry).
    const collisionFolder = page.locator(
      '.sidebar-tree .tree-item[data-node-type="folder"][data-path="infra.team@uinvex.com"]'
    );
    const collisionEntry = page.locator(
      '.sidebar-tree .tree-item[data-node-type="entry"][data-path="infra.team@uinvex.com"]'
    );
    await expect(collisionFolder).toBeVisible({ timeout: 30000 });
    await expect(collisionEntry).toBeVisible();
    await collisionFolder.click();
    await expect(
      page.locator(
        '.sidebar-tree .tree-item[data-node-type="entry"][data-path="infra.team@uinvex.com/claude"]'
      )
    ).toBeVisible({ timeout: 5000 });
    await expect(
      page.locator(
        '.sidebar-tree .tree-item[data-node-type="entry"][data-path="infra.team@uinvex.com/infra.team@uinvex.com"]'
      )
    ).toBeVisible({ timeout: 5000 });

    // Imported entries were re-encrypted to Account B's key; decrypt one.
    await page.getByText('gmail', { exact: true }).click();
    await page.getByRole('button', { name: 'Decrypt', exact: true }).click();
    await page.getByPlaceholder('Enter your PGP passphrase').fill(accountBPassphrase);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.locator('.password-display').first()).toBeVisible({ timeout: 15000 });
    await page.getByTestId('password-toggle-btn').click();
    await expect(page.locator('.password-display').first()).toContainText('gmail-password-123');

    // Cleanup downloaded files
    try {
      fs.unlinkSync(keyFilePath);
      fs.unlinkSync(storeFilePath);
    } catch (e) {}

    // Set testUser for cleanup (Account B)
    testUser = accountB;
  });
});
