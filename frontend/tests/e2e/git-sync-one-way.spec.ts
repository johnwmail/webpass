/**
 * Git Sync one-way overwrite semantics:
 * - Push replaces the remote entry set with the local entries.
 * - Pull (after explicit force when local changed) replaces local entries.
 */

import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';
import {
  LOCAL_GIT_PAT,
  canUseLocalGitRemote,
  createLocalGitRemote,
  remoteHas,
  type LocalGitRemote,
} from '../helpers/git-remote';

async function registerAndLogin(page: any, testUser: TestUser): Promise<string> {
  const pgpPassphrase = `pgp-pass-${Date.now()}`;

  await page.goto('/');
  await page.getByRole('button', { name: /Get Started/i }).click();
  await page.waitForSelector('input[type="url"]', { timeout: 5000 });
  await page.getByRole('button', { name: /Next/i }).first().click();
  await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

  await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
  await page.getByPlaceholder('Confirm your password').fill(testUser.password);
  const regCodeField = page.getByPlaceholder('6-digit code from admin (required)');
  if (await regCodeField.count() > 0) await regCodeField.fill(testUser.registrationCode || '');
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

  const fpText = await page.locator('.account-item .fp').first().textContent();
  const actualFingerprint = fpText?.replace(/\s/g, '') || '';
  if (actualFingerprint) testUser.fingerprint = actualFingerprint;

  await page.locator('.account-item').first().click({ timeout: 5000 });
  await page.getByPlaceholder('Enter your login password').fill(testUser.password);
  await page.getByRole('button', { name: /Login/i }).click();
  await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

  return pgpPassphrase;
}

async function ensureSettingsOpen(page: any) {
  const open = await page.locator('.modal-header h2:has-text("Settings")').isVisible().catch(() => false);
  if (!open) {
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
  }
}

async function closeSettings(page: any) {
  const header = page.locator('.modal-header').filter({ hasText: 'Settings' });
  if (await header.isVisible().catch(() => false)) {
    await header.getByRole('button').first().click();
    await expect(page.locator('.modal-overlay')).toHaveCount(0);
  }
}

async function openGitSyncManage(page: any) {
  await ensureSettingsOpen(page);
  await page.getByRole('button', { name: /Manage/i }).click();
  await page.getByRole('button', { name: /Push Now/i }).waitFor({ state: 'visible', timeout: 10000 });
}

async function configureGit(page: any, repoUrl: string) {
  await ensureSettingsOpen(page);
  await page.getByRole('button', { name: /Configure Git Sync/i }).click();
  await page.getByText('Repository URL').waitFor({ timeout: 10000 });
  await page.getByTestId('git-auth-https-tab').click();
  await page.getByPlaceholder('https://github.com/user/private-repo.git').fill(repoUrl);
  await page.getByPlaceholder('ghp_...').fill(LOCAL_GIT_PAT);
  await page.getByTestId('git-configure-btn').click();
  await page.getByRole('button', { name: /Push Now/i }).waitFor({ state: 'visible', timeout: 10000 });
}

async function createEntry(page: any, folder: string, name: string, password: string) {
  await page.getByRole('button', { name: /Entry/i }).first().click();
  await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByPlaceholder('e.g. Email (optional)').fill(folder);
  await page.getByPlaceholder('Entry name').fill(name);
  await page.getByPlaceholder('Password').fill(password);
  await page.getByRole('button', { name: /Save/i }).click();
  const fullPath = folder ? `${folder}/${name}` : name;
  await expect
    .poll(
      async () =>
        await page.evaluate(async (p) => {
          const api = (window as any).__webpass?.session?.api;
          if (!api) return false;
          const entries: Array<{ path: string }> = await api.listEntries();
          return entries.some((e) => e.path === p);
        }, fullPath),
      { timeout: 30000 }
    )
    .toBe(true);
}

async function fillPassphraseAndConfirm(page: any, passphrase: string) {
  await page.getByText('🔐 Enter PGP Passphrase', { exact: false }).waitFor({ timeout: 5000 });
  await page.getByPlaceholder('PGP passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'OK' }).click();
}

async function pushFromModal(page: any, passphrase: string) {
  await page.getByTestId('git-push-btn').click();
  await page.getByTestId('git-confirm-push').click();
  await fillPassphraseAndConfirm(page, passphrase);
  await expect(page.locator('.modal h2:has-text("Git Sync")')).toHaveCount(0, { timeout: 20000 });
}

async function listEntryPaths(page: any): Promise<string[]> {
  return await page.evaluate(async () => {
    const api = (window as any).__webpass?.session?.api;
    if (!api) throw new Error('No API client in session');
    const entries: Array<{ path: string }> = await api.listEntries();
    return entries.map((e) => e.path);
  });
}

async function deleteEntryViaSession(page: any, path: string) {
  await page.evaluate(async (p) => {
    const api = (window as any).__webpass?.session?.api;
    if (!api) throw new Error('No API client in session');
    await api.deleteEntry(p);
  }, path);
}

test.describe('Git Sync - One-Way Sync Behavior', () => {
  let testUser: TestUser;
  let remote: LocalGitRemote;

  test.beforeEach(async () => {
    test.skip(!canUseLocalGitRemote(), 'requires git and GIT_ALLOW_LOCAL_REPOS=true');
    remote = createLocalGitRemote();
    testUser = await generateTestUser();
  });

  test.afterEach(async () => {
    remote?.cleanup();
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('push overwrites remote, pull force replaces local', async ({ page }) => {
    test.setTimeout(180000);
    const pgpPassphrase = await registerAndLogin(page, testUser);

    const timestamp = Date.now();
    const entryOneName = `Entry One-${timestamp}`;
    const entryTwoName = `Entry Two-${timestamp}`;
    const entryThreeName = `Entry Three-${timestamp}`;
    const pathOne = `FolderOne/${entryOneName}`;
    const pathTwo = `FolderTwo/${entryTwoName}`;
    const pathThree = `FolderThree/${entryThreeName}`;

    // Step 1: create Entry One and push.
    await createEntry(page, 'FolderOne', entryOneName, 'PasswordOne123!');
    await configureGit(page, remote.url);
    await pushFromModal(page, pgpPassphrase);
    await closeSettings(page);

    expect(remoteHas(remote.path, `HEAD:${pathOne}.gpg`)).toBe(true);

    // Step 2: delete Entry One locally, add Entry Two + Entry Three, push again.
    await deleteEntryViaSession(page, pathOne);
    await page.reload();
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

    await createEntry(page, 'FolderTwo', entryTwoName, 'PasswordTwo123!');
    await createEntry(page, 'FolderThree', entryThreeName, 'PasswordThree123!');
    await openGitSyncManage(page);
    await pushFromModal(page, pgpPassphrase);

    expect(remoteHas(remote.path, `HEAD:${pathOne}.gpg`)).toBe(false);
    expect(remoteHas(remote.path, `HEAD:${pathTwo}.gpg`)).toBe(true);
    expect(remoteHas(remote.path, `HEAD:${pathThree}.gpg`)).toBe(true);
    expect((await listEntryPaths(page)).sort()).toEqual([pathTwo, pathThree].sort());

    // Step 3: delete Entry Two locally, then Pull must ask to force and restore it.
    await deleteEntryViaSession(page, pathTwo);
    expect(await listEntryPaths(page)).toEqual([pathThree]);

    await openGitSyncManage(page);
    await page.getByTestId('git-pull-btn').click();
    await page.getByTestId('git-confirm-pull').click();
    await fillPassphraseAndConfirm(page, pgpPassphrase);

    const conflictBox = page.getByTestId('git-conflict-box');
    await expect(conflictBox).toBeVisible({ timeout: 15000 });
    await expect(conflictBox).toContainText('local entries changed since your last sync');
    await page.getByTestId('git-force-action').click();
    await expect(page.locator('.modal h2:has-text("Git Sync")')).toHaveCount(0, { timeout: 20000 });

    // Pull replaced local data with the remote snapshot: One stays gone, Two is back.
    expect((await listEntryPaths(page)).sort()).toEqual([pathTwo, pathThree].sort());
    expect(remoteHas(remote.path, `HEAD:${pathOne}.gpg`)).toBe(false);
    expect(remoteHas(remote.path, `HEAD:${pathTwo}.gpg`)).toBe(true);
    expect(remoteHas(remote.path, `HEAD:${pathThree}.gpg`)).toBe(true);
  });
});
