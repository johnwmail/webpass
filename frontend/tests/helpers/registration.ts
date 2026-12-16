import { expect, type Page, type TestInfo } from '@playwright/test';
import * as fs from 'fs';
import { randomUUID } from 'node:crypto';
import type { TestUser } from './api';
import { generateTestUser } from './test-data';
import { fillRegistrationCode } from './ui';

async function startSetup(page: Page): Promise<void> {
  const getStarted = page.getByRole('button', { name: /Get Started/i });
  await getStarted.waitFor({ timeout: 10000 });
  await getStarted.click();
  await page.waitForSelector('input[type="url"]', { timeout: 5000 });
  await page.getByRole('button', { name: /Next/i }).first().click();
  await page.getByText('Step 2 of 4: Choose Password', { exact: false }).waitFor({ timeout: 5000 });
}

async function fillPasswordStep(page: Page, user: TestUser, password = user.password): Promise<void> {
  await page.getByPlaceholder('Choose a strong password').fill(password);
  await page.getByPlaceholder('Confirm your password').fill(password);
  await fillRegistrationCode(page, user.registrationCode);
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('Step 3 of 4: PGP Key', { exact: false }).waitFor({ timeout: 10000 });
}

async function generateKeyAndComplete(page: Page, pgpPassphrase: string): Promise<void> {
  await page.getByPlaceholder('Choose a PGP passphrase').fill(pgpPassphrase);
  await page.getByPlaceholder('Confirm your PGP passphrase').fill(pgpPassphrase);
  await page.getByRole('button', { name: /Generate Keypair/i }).click();
  await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: /Next/i }).last().click();
  await page.getByText('Step 4 of 4: Confirm & 2FA', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: /Complete Setup/i }).click();
  await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
}

async function captureActualFingerprint(page: Page, user: TestUser): Promise<void> {
  const fpText = await page.locator('.account-item .fp').first().textContent();
  const actual = fpText?.replace(/\s/g, '') || '';
  if (actual) user.fingerprint = actual;
}

async function loginFromWelcome(page: Page, user: TestUser): Promise<void> {
  await page.locator('.account-item').first().click({ timeout: 5000 });
  await page.getByPlaceholder('Enter your login password').fill(user.password);
  await page.getByRole('button', { name: /Login/i }).click();
  await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });
}

async function openSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
}

async function closeSettings(page: Page): Promise<void> {
  const header = page.locator('.modal-header').filter({ hasText: 'Settings' });
  await header.getByRole('button').first().click();
  await expect(page.locator('.modal-overlay')).toHaveCount(0);
}

/**
 * Export the private key from Settings, then log out (ending on Welcome).
 */
async function exportPrivateKeyAndLogout(page: Page): Promise<string> {
  await openSettings(page);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '📤 Export Private Key' }).click(),
  ]);
  const downloadPath = await download.path();
  const exported = fs.readFileSync(downloadPath, 'utf-8');

  await page.getByRole('button', { name: /Logout/i }).click();
  await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
  await page.locator('.account-item').waitFor({ timeout: 5000 });
  return exported;
}

async function createEntryViaUi(page: Page, path: string, username: string, password: string): Promise<void> {
  await page.getByRole('button', { name: 'Entry' }).click();
  await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByPlaceholder('Entry name').fill(path);
  await page.getByPlaceholder('Additional notes, username, URLs...').fill(username);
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

async function importKeyAtStep3(page: Page, keyFile: string, passphrase: string): Promise<void> {
  await page.locator('label:has-text("Import existing private key")').click();
  await page.locator('input[type="file"][accept=".asc,.pgp,.key,.gpg"]').setInputFiles(keyFile);
  const passphraseInput = page.getByPlaceholder('Passphrase for this key');
  await passphraseInput.waitFor({ timeout: 5000 });
  await passphraseInput.fill(passphrase);
  await page.getByRole('button', { name: /Import Key/i }).click();
}

/**
 * Completes the 4-step setup wizard for a brand-new account (works in both
 * Open and Protected registration modes: the TOTP field is only filled when
 * the server renders it). Leaves the app on the Welcome page.
 */
export async function registerNewAccount(page: Page, user: TestUser, pgpPassphrase: string): Promise<void> {
  await page.goto('/');
  await startSetup(page);
  await fillPasswordStep(page, user);
  await generateKeyAndComplete(page, pgpPassphrase);
  await page.locator('.account-item').waitFor({ timeout: 5000 });
  await expect(page.locator('.account-item')).toHaveCount(1);
  await captureActualFingerprint(page, user);
}

/**
 * Register a new account through the UI, log in, and return its PGP
 * passphrase. The browser-generated fingerprint is written back to `user`
 * (when provided) so API cleanup deletes the real server account.
 */
export async function registerAndLogin(
  page: Page,
  user?: TestUser,
  pgpPassphrase?: string
): Promise<string> {
  const testUser = user ?? (await generateTestUser());
  const passphrase =
    pgpPassphrase ?? `pgp-pass-${Date.now()}-${randomUUID().slice(0, 8)}`;
  await registerNewAccount(page, testUser, passphrase);
  await loginFromWelcome(page, testUser);
  return passphrase;
}

export async function simulateFreshBrowser(page: Page): Promise<void> {
  await page.evaluate(async () => {
    indexedDB.deleteDatabase('webpass');
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Get Started/i }).waitFor({ timeout: 10000 });
}

export async function existingAccountImportHappyPath(
  page: Page,
  testInfo: TestInfo,
  user: TestUser,
  pgpPassphrase: string
): Promise<void> {
  await registerNewAccount(page, user, pgpPassphrase);
  await loginFromWelcome(page, user);
  await createEntryViaUi(page, 'Test/import-check', 'test-import@example.com', 'import-test-password-123');

  const exported = await exportPrivateKeyAndLogout(page);
  const keyFile = testInfo.outputPath('imported-key.asc');
  fs.writeFileSync(keyFile, exported);

  await simulateFreshBrowser(page);
  await startSetup(page);
  await fillPasswordStep(page, user);
  await importKeyAtStep3(page, keyFile, pgpPassphrase);
  await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: /Next/i }).last().click();
  await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });
  await expect(page.locator('.tree-item').filter({ hasText: 'Test' })).toBeVisible();
  fs.rmSync(keyFile, { force: true });
}

export async function existingAccountImportWith2FA(
  page: Page,
  testInfo: TestInfo,
  user: TestUser,
  pgpPassphrase: string
): Promise<void> {
  const otpauth = await import('otpauth');
  await registerNewAccount(page, user, pgpPassphrase);
  await loginFromWelcome(page, user);
  await createEntryViaUi(page, 'Test/2fa-import-check', 'test-2fa@example.com', '2fa-import-password-123');

  // Enable 2FA in Settings.
  await openSettings(page);
  await page.getByPlaceholder('Enter login password').fill(user.password);
  await page.getByRole('button', { name: /Enable 2FA/ }).click();
  await page.getByText('Two-Factor Authentication', { exact: false }).waitFor({ timeout: 10000 });
  await page.waitForSelector('canvas', { timeout: 10000 });
  const secretElement = page.locator('.totp-secret');
  await expect(secretElement).toBeVisible({ timeout: 10000 });
  const totpSecret = ((await secretElement.textContent()) || '').replace(/\s/g, '');
  expect(totpSecret.length).toBeGreaterThan(10);
  const totp = new otpauth.TOTP({
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: otpauth.Secret.fromBase32(totpSecret),
  });
  await page.getByPlaceholder('6-digit code').fill(totp.generate());
  await page.getByRole('button', { name: /Verify/i }).click();
  await page.getByText(/2FA enabled|Two-factor authentication enabled/i).waitFor({ timeout: 10000 });
  await closeSettings(page);

  const exported = await exportPrivateKeyAndLogout(page);
  const keyFile = testInfo.outputPath('2fa-import-key.asc');
  fs.writeFileSync(keyFile, exported);

  await simulateFreshBrowser(page);
  await startSetup(page);
  await fillPasswordStep(page, user);
  await importKeyAtStep3(page, keyFile, pgpPassphrase);
  await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: /Next/i }).last().click();

  // 2FA account: after key import, login is still required.
  await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
  await page.locator('.account-item').waitFor({ timeout: 5000 });
  await expect(page.locator('.account-item')).toHaveCount(1);
  await page.locator('.account-item').first().click({ timeout: 5000 });
  await page.getByPlaceholder('Enter your login password').fill(user.password);
  await page.getByRole('button', { name: /Login/i }).click();
  await page.getByPlaceholder('6-digit code').waitFor({ timeout: 10000 });
  await expect(page.getByPlaceholder('6-digit code')).toBeVisible();
  await page.getByPlaceholder('6-digit code').fill(totp.generate());
  await page.getByRole('button', { name: /Verify/i }).click();
  await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });
  await expect(page.locator('.tree-item').filter({ hasText: 'Test' })).toBeVisible();
  fs.rmSync(keyFile, { force: true });
}

export async function existingAccountWrongPassword(
  page: Page,
  testInfo: TestInfo,
  user: TestUser,
  pgpPassphrase: string
): Promise<void> {
  await registerNewAccount(page, user, pgpPassphrase);
  await loginFromWelcome(page, user);
  const exportedKey = await exportPrivateKeyAndLogout(page);

  await simulateFreshBrowser(page);
  await startSetup(page);
  await fillPasswordStep(page, user, `wrong-password-${Date.now()}`);

  const keyFile = testInfo.outputPath('wrong-pass-key.asc');
  fs.writeFileSync(keyFile, exportedKey);
  await importKeyAtStep3(page, keyFile, pgpPassphrase);
  await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: /Next/i }).last().click();

  // Existing account with a different login password is rejected at step 3.
  await expect(page.getByText('This account already exists with a different password')).toBeVisible({
    timeout: 10000,
  });
  await expect(page.getByText('Step 3 of 4: PGP Key', { exact: false })).toBeVisible();
  await expect(page.getByText('Step 4 of 4: Confirm & 2FA', { exact: false })).not.toBeVisible();
  fs.rmSync(keyFile, { force: true });
}

export async function existingAccountWrongPassphrase(
  page: Page,
  testInfo: TestInfo,
  user: TestUser,
  pgpPassphrase: string
): Promise<void> {
  await registerNewAccount(page, user, pgpPassphrase);
  await loginFromWelcome(page, user);
  const exportedKey = await exportPrivateKeyAndLogout(page);

  await simulateFreshBrowser(page);
  await startSetup(page);
  await fillPasswordStep(page, user);

  const keyFile = testInfo.outputPath('wrong-pass-key.asc');
  fs.writeFileSync(keyFile, exportedKey);
  await importKeyAtStep3(page, keyFile, `wrong-passphrase-${Date.now()}`);

  await expect(page.getByText('Error decrypting private key')).toBeVisible({ timeout: 10000 });
  await expect(page.getByText('Step 3 of 4: PGP Key', { exact: false })).toBeVisible();
  await expect(page.getByText('Step 4 of 4: Confirm & 2FA', { exact: false })).not.toBeVisible();
  fs.rmSync(keyFile, { force: true });
}
