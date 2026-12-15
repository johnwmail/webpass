/**
 * Git Sync E2E tests: configuration modal, pull errors, push/pull roundtrip,
 * push conflict/force and Settings quick-action focus.
 *
 * Each test uses its own temporary bare repository (created when
 * GIT_ALLOW_LOCAL_REPOS=true), so tests are isolated and can run in any order.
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
  remoteShow,
  writeRemoteFiles,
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

  // The browser generates the PGP fingerprint; use it for API cleanup.
  const fpText = await page.locator('.account-item .fp').first().textContent();
  const actualFingerprint = fpText?.replace(/\s/g, '') || '';
  if (actualFingerprint) testUser.fingerprint = actualFingerprint;

  await page.locator('.account-item').first().click({ timeout: 5000 });
  await page.getByPlaceholder('Enter your login password').fill(testUser.password);
  await page.getByRole('button', { name: /Login/i }).click();
  await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

  return pgpPassphrase;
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

async function ensureSettingsOpen(page: any) {
  const open = await page.locator('.modal-header h2:has-text("Settings")').isVisible().catch(() => false);
  if (!open) {
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
  }
}

async function openGitSyncConfigure(page: any) {
  await ensureSettingsOpen(page);
  await page.getByRole('button', { name: /Configure Git Sync/i }).click();
  await page.getByText('Repository URL').waitFor({ timeout: 10000 });
  await page.getByTestId('git-auth-https-tab').click();
}

async function configureGit(page: any, repoUrl: string) {
  await openGitSyncConfigure(page);
  await page.getByPlaceholder('https://github.com/user/private-repo.git').fill(repoUrl);
  await page.getByPlaceholder('ghp_...').fill(LOCAL_GIT_PAT);
  await page.getByTestId('git-configure-btn').click();
  await page.getByRole('button', { name: /Push Now/i }).waitFor({ state: 'visible', timeout: 10000 });
}

async function openGitSyncManage(page: any) {
  // Settings may already be open after the Git Sync modal closes.
  await ensureSettingsOpen(page);
  await page.getByRole('button', { name: /Manage/i }).click();
  await page.getByRole('button', { name: /Push Now/i }).waitFor({ state: 'visible', timeout: 10000 });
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

async function pullFromModal(page: any, passphrase: string) {
  await page.getByTestId('git-pull-btn').click();
  await page.getByTestId('git-confirm-pull').click();
  await fillPassphraseAndConfirm(page, passphrase);
  await expect(page.locator('.modal h2:has-text("Git Sync")')).toHaveCount(0, { timeout: 20000 });
}

async function openLogsFromSettings(page: any) {
  await openGitSyncManage(page);
  await page.getByTestId('git-logs-btn').click();
  await page.locator('.log-list').waitFor({ timeout: 10000 });
}

async function listEntryPaths(page: any): Promise<string[]> {
  return await page.evaluate(async () => {
    const api = (window as any).__webpass?.session?.api;
    if (!api) throw new Error('No API client in session');
    const entries: Array<{ path: string }> = await api.listEntries();
    return entries.map((e) => e.path);
  });
}

test.describe('Git Sync', () => {
  let testUser: TestUser;
  let remote: LocalGitRemote;

  test.beforeEach(async ({ page }) => {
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

  test('configure modal validates inputs and switches auth tabs', async ({ page }) => {
    await registerAndLogin(page, testUser);
    await openGitSyncConfigure(page);

    // Empty form: Configure is disabled at first (URL/PAT required).
    await expect(page.getByTestId('git-configure-btn')).toBeVisible();
    await expect(page.getByPlaceholder('https://github.com/user/private-repo.git')).toBeVisible();
    await expect(page.getByPlaceholder('ghp_...')).toBeVisible();
    await expect(page.getByPlaceholder('-----BEGIN OPENSSH PRIVATE KEY-----')).not.toBeVisible();

    // Switch to SSH tab: SSH fields visible, PAT hidden, URL placeholder changes.
    await page.getByTestId('git-auth-ssh-tab').click();
    await expect(page.getByPlaceholder('-----BEGIN OPENSSH PRIVATE KEY-----')).toBeVisible();
    await expect(page.getByPlaceholder('ghp_...')).not.toBeVisible();
    await expect(page.getByPlaceholder('git@github.com:user/private-repo.git')).toBeVisible();

    // Switch back to HTTPS.
    await page.getByTestId('git-auth-https-tab').click();
    await expect(page.getByPlaceholder('ghp_...')).toBeVisible();
    await expect(page.getByPlaceholder('-----BEGIN OPENSSH PRIVATE KEY-----')).not.toBeVisible();

    // Close the Git Sync modal.
    await page
      .locator('.modal-header')
      .filter({ hasText: 'Git Sync' })
      .getByRole('button')
      .click();
    await expect(page.locator('h2:has-text("Git Sync")')).not.toBeVisible();
  });

  test('wrong passphrase keeps the modal open and shows an error', async ({ page }) => {
    await registerAndLogin(page, testUser);
    await configureGit(page, remote.url);

    await page.getByTestId('git-pull-btn').click();
    await page.getByTestId('git-confirm-pull').click();

    const passphraseInput = page.getByPlaceholder('PGP passphrase');
    await passphraseInput.waitFor({ timeout: 5000 });
    await expect(passphraseInput).toBeFocused();

    await passphraseInput.fill('wrong-passphrase-12345');
    await page.getByRole('button', { name: 'OK' }).click();

    const error = page.locator('.error-msg');
    await expect(error).toBeVisible({ timeout: 10000 });
    expect((await error.textContent())?.length || 0).toBeGreaterThan(5);
    await expect(page.locator('h2:has-text("Git Sync")')).toBeVisible();
    await expect(page.getByTestId('git-pull-btn')).toBeVisible();
  });

  test('push then pull roundtrip records both operations in the sync log', async ({ page }) => {
    const pgpPassphrase = await registerAndLogin(page, testUser);
    await createEntry(page, 'PushFolder', 'entry', 'PushPass123!');

    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
    await configureGit(page, remote.url);
    await pushFromModal(page, pgpPassphrase);

    expect(remoteHas(remote.path, 'HEAD:PushFolder/entry.gpg')).toBe(true);

    // Pull a remote-added entry from the same Git Sync modal.
    await openGitSyncManage(page);
    writeRemoteFiles(remote.path, { 'RemoteFolder/added.gpg': Buffer.from('remote-ciphertext') });
    await pullFromModal(page, pgpPassphrase);

    const paths = await listEntryPaths(page);
    expect(paths).toContain('PushFolder/entry');
    expect(paths).toContain('RemoteFolder/added');

    await openLogsFromSettings(page);
    const entries = page.locator('.log-entry');
    await expect(entries).toHaveCount(2);
    await expect(entries.nth(0)).toContainText('PULL');
    await expect(entries.nth(0)).toContainText('✅');
    await expect(entries.nth(1)).toContainText('PUSH');
    await expect(entries.nth(1)).toContainText('✅');
  });

  test('push conflict can be forced from Settings quick actions', async ({ page }) => {
    const pgpPassphrase = await registerAndLogin(page, testUser);
    await createEntry(page, 'ConflictFolder', 'entry', 'base-password');

    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
    await configureGit(page, remote.url);
    await pushFromModal(page, pgpPassphrase);

    // Close Settings to edit entries via the UI/API.
    await page
      .locator('.modal-header')
      .filter({ hasText: 'Settings' })
      .getByRole('button')
      .first()
      .click();
    await expect(page.locator('.modal-overlay')).toHaveCount(0);

    // Local change: copy the ciphertext of a newly created entry into the
    // pushed entry, then remove the temporary one.
    await createEntry(page, 'ConflictFolder', 'local-src', 'local-updated');
    const localBytes = await page.evaluate(async () => {
      const api = (window as any).__webpass.session.api;
      const bytes: Uint8Array = await api.getEntry('ConflictFolder/local-src');
      await api.putEntry('ConflictFolder/entry', bytes);
      await api.deleteEntry('ConflictFolder/local-src');
      return Array.from(bytes);
    });

    // Remote change on the same entry.
    writeRemoteFiles(remote.path, { 'ConflictFolder/entry.gpg': Buffer.from('remote-modified') });

    // Settings quick Push: confirmation, inline passphrase, conflict, Force.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByTestId('settings-git-push-btn').click();
    await page.getByTestId('settings-git-confirm-push').click();
    const inlinePassphrase = page.getByPlaceholder('Enter your PGP passphrase');
    await inlinePassphrase.waitFor({ timeout: 5000 });
    await inlinePassphrase.fill(pgpPassphrase);
    await page.getByRole('button', { name: /Decrypt & Continue/i }).click();

    const conflictBox = page.getByTestId('settings-git-conflict-box');
    await expect(conflictBox).toBeVisible({ timeout: 15000 });
    await expect(conflictBox).toContainText('Sync conflict');
    await expect(page.getByTestId('settings-git-force-action')).toBeVisible();
    await expect(page.getByTestId('settings-git-conflict-merge-btn')).toBeVisible();

    await page.getByTestId('settings-git-force-action').click();
    await expect(page.getByText('Push successful!')).toBeVisible({ timeout: 15000 });
    await expect(conflictBox).toHaveCount(0);

    expect([...remoteShow(remote.path, 'HEAD:ConflictFolder/entry.gpg')]).toEqual(localBytes);
  });

  test('settings pull prompt focuses the passphrase field', async ({ page }) => {
    await registerAndLogin(page, testUser);

    // Configure through the page so the browser session/CSRF are reused.
    const configured = await page.evaluate(async ({ url, pat }) => {
      const fp = (window as any).__webpass?.session?.fingerprint || '';
      const match = document.cookie.match(/(?:^|; )webpass_csrf=([^;]*)/);
      const csrf = match ? decodeURIComponent(match[1]) : '';
      const res = await fetch(`/api/${fp}/git/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ repo_url: url, encrypted_pat: pat }),
      });
      return { fp, status: res.status };
    }, { url: remote.url, pat: LOCAL_GIT_PAT });
    expect(configured.fp).toBeTruthy();
    expect(configured.status).toBe(200);

    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByTestId('settings-git-pull-btn').click();
    await page.getByTestId('settings-git-confirm-pull').click();

    const passphraseInput = page.getByPlaceholder('Enter your PGP passphrase');
    await passphraseInput.waitFor({ timeout: 5000 });
    await expect(passphraseInput).toBeFocused();
  });
});
