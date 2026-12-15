import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generateTestUser } from '../helpers/test-data';
import { isGitServerAvailable } from '../helpers/git-server';

const WEBPASS_REPO_URL = process.env.WEBPASS_REPO_URL || '';
const WEBPASS_REPO_PAT = process.env.WEBPASS_REPO_PAT || '';

async function forceIfConflict(page: any) {
  const box = page.getByTestId('git-conflict-box');
  if (await box.isVisible().catch(() => false)) {
    await page.getByTestId('git-force-action').click();
    await page.waitForTimeout(10000);
  }
}

async function closeModal(page: any) {
  const modalOverlay = page.locator('.modal-overlay');
  if (await modalOverlay.isVisible().catch(() => false)) {
    await modalOverlay.first().click({ position: { x: 5, y: 5 } });
    await page.waitForTimeout(300);
  }
}

async function registerAndLogin(page: any): Promise<string> {
  const testUser = await generateTestUser();
  const pgpPassphrase = `pgp-pass-${Date.now()}`;

  await page.goto('/');
  await page.getByRole('button', { name: /Get Started/i }).click();
  await page.waitForSelector('input[type="url"]', { timeout: 5000 });
  await page.getByRole('button', { name: /Next/i }).first().click();
  await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

  await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
  await page.getByPlaceholder('Confirm your password').fill(testUser.password);
  const regCodeField = page.getByPlaceholder('6-digit code from admin (required)');
  if (await regCodeField.isVisible().catch(() => false)) {
    await regCodeField.fill(testUser.registrationCode || '');
  }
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

  await page.locator('.account-item').first().click({ timeout: 5000 });
  await page.getByPlaceholder('Enter your login password').fill(testUser.password);
  await page.getByRole('button', { name: /Login/i }).click();
  await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

  return pgpPassphrase;
}

async function openGitSyncManage(page: any) {
  await page.getByRole('button', { name: /Settings/i }).click();
  await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /Manage/i }).click();
  await page.getByRole('button', { name: /Push Now/i }).waitFor({ state: 'visible', timeout: 10000 });
}

async function createEntry(page: any, folder: string, name: string, password: string) {
  await closeModal(page);
  // Ensure the sidebar is accessible even on narrow viewports.
  const menuToggle = page.locator('.menu-toggle');
  if (await menuToggle.isVisible().catch(() => false)) {
    await menuToggle.click();
    await page.waitForTimeout(300);
  }
  await page.getByRole('button', { name: /Entry/i }).first().click();
  await page.waitForTimeout(700);
  await page.getByPlaceholder('e.g. Email (optional)').fill(folder);
  await page.getByPlaceholder('Entry name').fill(name);
  await page.getByPlaceholder('Password').fill(password);
  await page.getByRole('button', { name: /Save/i }).click();
  await page.getByText(folder, { exact: false }).first().waitFor({ timeout: 30000 });
  await page.waitForTimeout(500);
}

const remotePath = WEBPASS_REPO_URL.replace(/^file:\/\//, '');

function writeRemoteFiles(files: Record<string, Buffer | number[]>) {
  const dir = mkdtempSync(join(tmpdir(), 'webpass-merge-remote-'));
  try {
    execFileSync('git', ['clone', '--quiet', remotePath, dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Other']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'other@example.com']);
    for (const [rel, content] of Object.entries(files)) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.isBuffer(content) ? content : Buffer.from(content));
    }
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'other writer']);
    const branch = execFileSync('git', ['-C', dir, 'symbolic-ref', '--short', 'HEAD']).toString().trim();
    execFileSync('git', ['-C', dir, 'push', '--quiet', 'origin', `HEAD:${branch}`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function remoteShow(rel: string): Buffer {
  return execFileSync('git', ['-C', remotePath, 'show', `HEAD:${rel}`]);
}

function remoteHas(rel: string): boolean {
  try {
    execFileSync('git', ['-C', remotePath, 'cat-file', '-e', `HEAD:${rel}`], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function deleteRemoteFiles(paths: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'webpass-merge-remote-del-'));
  try {
    execFileSync('git', ['clone', '--quiet', remotePath, dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Other']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'other@example.com']);
    for (const rel of paths) {
      execFileSync('git', ['-C', dir, 'rm', '--quiet', rel]);
    }
    execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'other delete']);
    const branch = execFileSync('git', ['-C', dir, 'symbolic-ref', '--short', 'HEAD']).toString().trim();
    execFileSync('git', ['-C', dir, 'push', '--quiet', 'origin', `HEAD:${branch}`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function apiEntryExists(page: any, path: string): Promise<boolean> {
  return await page.evaluate(async (p) => {
    const api = (window as any).__webpass?.session?.api;
    if (!api) throw new Error('No API client in session');
    try {
      await api.getEntry(p);
      return true;
    } catch {
      return false;
    }
  }, path);
}

async function readCiphertext(page: any, path: string): Promise<number[]> {
  return await page.evaluate(async (p) => {
    const api = (window as any).__webpass?.session?.api;
    if (!api) throw new Error('No API client in session');
    const bytes: Uint8Array = await api.getEntry(p);
    return Array.from(bytes);
  }, path);
}

test.describe('Git Sync - Merge', () => {
  test.beforeEach(async ({ page }) => {
    const available = await isGitServerAvailable(WEBPASS_REPO_URL);
    test.skip(
      !WEBPASS_REPO_URL.startsWith('file://') || !WEBPASS_REPO_PAT || !available,
      'local file:// WEBPASS_REPO_URL/WEBPASS_REPO_PAT required for merge E2E'
    );
    test.setTimeout(360000);
  });

  test('auto-merges one-sided changes and resolves a per-entry conflict', async ({ page }) => {
    const pgpPassphrase = await registerAndLogin(page);

    // Seed baseline entries.
    await createEntry(page, 'm', 'main', 'local-base');
    await createEntry(page, 'm', 'remote-src', 'remote-version');
    const remoteVersionBytes = await readCiphertext(page, 'm/remote-src');

    // Configure git sync and push the baseline.
    await closeModal(page);
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(1200);
    await page.getByRole('button', { name: /Configure Git Sync/i }).click();
    await page.getByTestId('git-auth-https-tab').click();
    await page.getByPlaceholder('https://github.com/user/private-repo.git').fill(WEBPASS_REPO_URL);
    await page.getByPlaceholder('ghp_...').fill(WEBPASS_REPO_PAT);
    await page.getByTestId('git-configure-btn').click();
    await page.getByRole('button', { name: /Push Now/i }).waitFor({ state: 'visible', timeout: 10000 });

    await page.getByTestId('git-push-btn').click();
    await page.getByTestId('git-confirm-push').click();
    await page.getByText('🔐 Enter PGP Passphrase', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByPlaceholder('PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'OK' }).click();
    await page.waitForTimeout(12000);
    await forceIfConflict(page);
    // Force path may need another passphrase answer for the forced retry? The
    // backend returns a conflict after decrypt; force reuses the stored token.
    await page.waitForTimeout(1000);
    if (await page.locator('.modal h2:has-text("Git Sync")').isVisible().catch(() => false)) {
      // Push succeeded or force is still confirming; bail out cleanly.
      await page.waitForTimeout(2000);
    }
    await closeModal(page);

    // ---- Auto-merge: local adds one entry, remote adds another ----
    await createEntry(page, 'm', 'local-only', 'local-only');
    writeRemoteFiles({ 'm/remote-only.gpg': remoteVersionBytes });

    await openGitSyncManage(page);
    await page.getByTestId('git-merge-btn').click();
    await page.getByText('🔐 Enter PGP Passphrase', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByPlaceholder('PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'OK' }).click();
    await expect(page.getByTestId('git-merge-conflicts')).toHaveCount(0, { timeout: 15000 });
    await expect(page.getByTestId('git-merge-btn')).toHaveCount(0, { timeout: 15000 });
    await page.waitForTimeout(1000);

    const remoteOnly = await readCiphertext(page, 'm/remote-only');
    expect(remoteOnly).toEqual(remoteVersionBytes);
    expect(remoteShow('m/local-only.gpg').length).toBeGreaterThan(0);

    // ---- Conflict: both sides modify m/main, remote also adds m/extra ----
    // Local: create m/local-src with the new plaintext, copy its ciphertext
    // into m/main, then remove the temporary entry.
    await createEntry(page, 'm', 'local-src', 'local-updated');
    await page.evaluate(async () => {
      const api = (window as any).__webpass.session.api;
      const bytes: Uint8Array = await api.getEntry('m/local-src');
      await api.putEntry('m/main', bytes);
      await api.deleteEntry('m/local-src');
    });
    writeRemoteFiles({
      'm/main.gpg': remoteVersionBytes,
      'm/extra.gpg': remoteVersionBytes,
    });

    // Use the Settings quick Merge button: it opens Git Sync and auto-starts
    // the merge flow.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(1200);
    await page.getByTestId('settings-git-merge-btn').click();
    await page.getByText('🔐 Enter PGP Passphrase', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByPlaceholder('PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'OK' }).click();

    // Conflict view appears; metadata only by default.
    await expect(page.getByTestId('git-merge-conflicts')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('merge-conflict-0')).toBeVisible();
    await expect(page.getByTestId('merge-path-0')).toHaveText('m/main');
    await expect(page.getByTestId('git-merge-conflicts')).toContainText('1 conflict needs your choice');
    await expect(page.getByTestId('git-merge-conflicts')).toContainText('1 other change from Git was merged automatically');
    await expect(page.getByTestId('merge-preview-local-0')).toBeVisible();
    await expect(page.getByTestId('merge-preview-remote-0')).toBeVisible();
    // Default: no decrypted content.
    await expect(page.locator('.git-merge-preview')).toHaveCount(0);
    await expect(page.getByTestId('git-merge-conflicts')).not.toContainText('local-updated');
    await expect(page.getByTestId('git-merge-conflicts')).not.toContainText('remote-version');

    // ---- Responsive layout checks ----
    const viewports = [
      { width: 1440, height: 900, sideBySide: true },
      { width: 1024, height: 768, sideBySide: true },
      { width: 844, height: 390, sideBySide: true },
      { width: 390, height: 844, sideBySide: false },
      { width: 390, height: 500, sideBySide: false }, // virtual keyboard height
      { width: 320, height: 568, sideBySide: false },
    ];
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(150);

      const localBox = await page.getByTestId('merge-side-local-0').boundingBox();
      const remoteBox = await page.getByTestId('merge-side-remote-0').boundingBox();
      expect(localBox, `left box at ${vp.width}x${vp.height}`).not.toBeNull();
      expect(remoteBox, `right box at ${vp.width}x${vp.height}`).not.toBeNull();
      if (vp.sideBySide) {
        expect(Math.abs(localBox!.y - remoteBox!.y)).toBeLessThan(8);
        expect(localBox!.x).toBeLessThan(remoteBox!.x);
      } else {
        expect(localBox!.y).toBeLessThan(remoteBox!.y);
        expect(Math.abs(localBox!.x - remoteBox!.x)).toBeLessThan(4);
      }

      const layout = await page.evaluate(() => {
        const modal = document.querySelector('.modal.git-merge-modal') as HTMLElement | null;
        const apply = document.querySelector('[data-testid="merge-apply-btn"]') as HTMLElement | null;
        const rect = apply?.getBoundingClientRect();
        return {
          docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          modalOverflow: modal ? modal.scrollWidth > modal.clientWidth + 1 : true,
          applyVisible: !!rect && rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight + 1,
          choiceVisible: !!document.querySelector('[data-testid="merge-choice-local-0"]'),
        };
      });
      expect(layout.docOverflow, `page horizontal overflow at ${vp.width}x${vp.height}`).toBe(false);
      expect(layout.modalOverflow, `modal horizontal overflow at ${vp.width}x${vp.height}`).toBe(false);
      expect(layout.applyVisible, `Apply visible at ${vp.width}x${vp.height}`).toBe(true);
      expect(layout.choiceVisible).toBe(true);
    }
    await page.setViewportSize({ width: 1280, height: 900 });

    // Apply is disabled until every conflict has a choice.
    await expect(page.getByTestId('merge-apply-btn')).toBeDisabled();

    // ---- On-demand decryption previews ----
    // Wrong passphrase -> metadata stays, error shown, no contents.
    await page.getByTestId('merge-preview-local-0').click();
    await page.getByTestId('merge-preview-passphrase').fill('definitely-wrong-passphrase');
    await page.getByTestId('merge-preview-decrypt').click();
    await expect(page.getByTestId('merge-side-local-0')).toContainText('Incorrect PGP passphrase', { timeout: 10000 });
    await expect(page.locator('.git-merge-preview')).toHaveCount(0);

    // Correct passphrase -> left content appears.
    await page.getByTestId('merge-preview-local-0').click();
    await page.getByTestId('merge-preview-passphrase').fill(pgpPassphrase);
    await page.getByTestId('merge-preview-decrypt').click();
    await expect(page.getByTestId('merge-content-local-0')).toContainText('local-updated', { timeout: 15000 });
    // Right side is still hidden until decrypted separately.
    await expect(page.locator('.git-merge-preview')).toHaveCount(1);

    await page.getByTestId('merge-preview-remote-0').click();
    await page.getByTestId('merge-preview-passphrase').fill(pgpPassphrase);
    await page.getByTestId('merge-preview-decrypt').click();
    await expect(page.getByTestId('merge-content-remote-0')).toContainText('remote-version', { timeout: 15000 });
    await expect(page.locator('.git-merge-preview')).toHaveCount(2);

    // Hide one side again.
    await page.getByTestId('merge-hide-local-0').click();
    await expect(page.locator('.git-merge-preview')).toHaveCount(1);

    // Keep right for this entry only.
    await page.getByTestId('merge-choice-remote-0').check();
    await expect(page.getByTestId('merge-apply-btn')).toBeEnabled();
    await page.getByTestId('merge-choice-local-0').check();
    await page.getByTestId('merge-choice-remote-0').check();
    await page.getByTestId('merge-apply-btn').click();

    // Success closes the Git Sync modal; local entries now match the remote.
    await expect(page.getByTestId('git-merge-conflicts')).toHaveCount(0, { timeout: 20000 });
    await expect(page.locator('.modal h2:has-text("Git Sync")')).toHaveCount(0, { timeout: 20000 });
    await page.waitForTimeout(1000);

    const finalMain = await readCiphertext(page, 'm/main');
    expect(finalMain).toEqual(remoteVersionBytes);
    const extra = await readCiphertext(page, 'm/extra');
    expect(extra).toEqual(remoteVersionBytes);
  });

  test('resolves multiple conflicts independently and re-plans when the remote moves', async ({ page }) => {
    const pgpPassphrase = await registerAndLogin(page);

    // Baseline entries (paths sort as: delmod, late, left, moddel, right).
    await createEntry(page, 'm', 'delmod', 'base-delmod');
    await createEntry(page, 'm', 'late', 'base-late');
    await createEntry(page, 'm', 'left', 'base-left');
    await createEntry(page, 'm', 'moddel', 'base-moddel');
    await createEntry(page, 'm', 'right', 'base-right');

    // Configure git + push baseline.
    await closeModal(page);
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(1200);
    await page.getByRole('button', { name: /Configure Git Sync/i }).click();
    await page.getByTestId('git-auth-https-tab').click();
    await page.getByPlaceholder('https://github.com/user/private-repo.git').fill(WEBPASS_REPO_URL);
    await page.getByPlaceholder('ghp_...').fill(WEBPASS_REPO_PAT);
    await page.getByTestId('git-configure-btn').click();
    await page.getByRole('button', { name: /Push Now/i }).waitFor({ state: 'visible', timeout: 10000 });
    await page.getByTestId('git-push-btn').click();
    await page.getByTestId('git-confirm-push').click();
    await page.getByText('🔐 Enter PGP Passphrase', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByPlaceholder('PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'OK' }).click();
    await page.waitForTimeout(10000);
    await forceIfConflict(page);
    await page.waitForTimeout(1000);
    await closeModal(page);

    // Temporary entries provide valid ciphertexts for every side.
    await createEntry(page, 'tmp', 'leftlocal', 'left-local');
    await createEntry(page, 'tmp', 'leftremote', 'left-remote');
    await createEntry(page, 'tmp', 'rightlocal', 'right-local');
    await createEntry(page, 'tmp', 'rightremote', 'right-remote');
    await createEntry(page, 'tmp', 'latelocal', 'late-local');
    await createEntry(page, 'tmp', 'lateremote', 'late-remote');

    const leftLocal = await readCiphertext(page, 'tmp/leftlocal');
    const leftRemote = await readCiphertext(page, 'tmp/leftremote');
    const rightLocal = await readCiphertext(page, 'tmp/rightlocal');
    const rightRemote = await readCiphertext(page, 'tmp/rightremote');
    const lateLocal = await readCiphertext(page, 'tmp/latelocal');
    const lateRemote = await readCiphertext(page, 'tmp/lateremote');

    // Local changes: both-modified (left, right), delete-vs-modify (delmod),
    // modify-vs-delete (moddel), and local-only (late) for the re-plan step.
    await page.evaluate(async ({ mapping, deletes }) => {
      const api = (window as any).__webpass.session.api;
      for (const [target, source] of Object.entries(mapping)) {
        const bytes: Uint8Array = await api.getEntry(source as string);
        await api.putEntry(target, bytes);
      }
      for (const p of deletes) {
        await api.deleteEntry(p);
      }
    }, {
      mapping: {
        'm/left': 'tmp/leftlocal',
        'm/right': 'tmp/rightlocal',
        'm/moddel': 'tmp/leftlocal',
        'm/late': 'tmp/latelocal',
      },
      deletes: [
        'm/delmod',
        'tmp/leftlocal',
        'tmp/leftremote',
        'tmp/rightlocal',
        'tmp/rightremote',
        'tmp/latelocal',
        'tmp/lateremote',
      ],
    });

    // Remote changes: modify left/right/delmod, delete moddel; late stays at
    // base for now so it auto-merges until the mid-resolution change below.
    writeRemoteFiles({
      'm/left.gpg': leftRemote,
      'm/right.gpg': rightRemote,
      'm/delmod.gpg': leftRemote,
    });
    deleteRemoteFiles(['m/moddel.gpg']);

    // Open merge conflict view.
    await openGitSyncManage(page);
    await page.getByTestId('git-merge-btn').click();
    await page.getByText('🔐 Enter PGP Passphrase', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByPlaceholder('PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'OK' }).click();

    await expect(page.getByTestId('git-merge-conflicts')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('merge-conflict-3')).toBeVisible();
    await expect(page.getByTestId('merge-conflict-4')).toHaveCount(0);
    await expect(page.getByTestId('merge-path-0')).toHaveText('m/delmod');
    await expect(page.getByTestId('merge-path-1')).toHaveText('m/left');
    await expect(page.getByTestId('merge-path-2')).toHaveText('m/moddel');
    await expect(page.getByTestId('merge-path-3')).toHaveText('m/right');

    // Delete-vs-modify cards: deleted side has no preview and the choice is
    // labelled as a deletion.
    await expect(page.getByTestId('merge-side-local-0')).toContainText('Deleted on this server');
    await expect(page.getByTestId('merge-preview-local-0')).toHaveCount(0);
    await expect(page.getByTestId('merge-preview-remote-0')).toBeVisible();
    await expect(page.getByTestId('merge-conflict-0')).toContainText('Keep left (delete)');

    await expect(page.getByTestId('merge-side-remote-2')).toContainText('Deleted in the Git remote');
    await expect(page.getByTestId('merge-preview-remote-2')).toHaveCount(0);
    await expect(page.getByTestId('merge-preview-local-2')).toBeVisible();
    await expect(page.getByTestId('merge-conflict-2')).toContainText('Keep right (delete)');

    // Decrypt a preview, then verify a new remote conflict clears previews.
    await page.getByTestId('merge-preview-remote-0').click();
    await page.getByTestId('merge-preview-passphrase').fill(pgpPassphrase);
    await page.getByTestId('merge-preview-decrypt').click();
    await expect(page.getByTestId('merge-content-remote-0')).toContainText('left-remote', { timeout: 15000 });
    await expect(page.locator('.git-merge-preview')).toHaveCount(1);

    // Per-entry choices: delete, keep left, delete, keep right.
    await page.getByTestId('merge-choice-local-0').check();
    await page.getByTestId('merge-choice-local-1').check();
    await page.getByTestId('merge-choice-remote-2').check();
    await page.getByTestId('merge-choice-remote-3').check();
    await expect(page.getByTestId('merge-apply-btn')).toBeEnabled();

    // Remote moves while resolving: late becomes a new conflict.
    writeRemoteFiles({ 'm/late.gpg': lateRemote });
    await page.getByTestId('merge-apply-btn').click();

    // Re-planned conflict list: m/late is inserted at index 1, previous
    // choices for unchanged conflicts are preserved, previews are cleared.
    await expect(page.getByTestId('merge-conflict-4')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('merge-path-0')).toHaveText('m/delmod');
    await expect(page.getByTestId('merge-path-1')).toHaveText('m/late');
    await expect(page.getByTestId('merge-path-2')).toHaveText('m/left');
    await expect(page.getByTestId('merge-path-3')).toHaveText('m/moddel');
    await expect(page.getByTestId('merge-path-4')).toHaveText('m/right');

    await expect(page.getByTestId('merge-choice-local-0')).toBeChecked();
    await expect(page.getByTestId('merge-choice-local-2')).toBeChecked();
    await expect(page.getByTestId('merge-choice-remote-3')).toBeChecked();
    await expect(page.getByTestId('merge-choice-remote-4')).toBeChecked();
    await expect(page.getByTestId('merge-choice-local-1')).not.toBeChecked();
    await expect(page.getByTestId('merge-choice-remote-1')).not.toBeChecked();
    await expect(page.locator('.git-merge-preview')).toHaveCount(0);
    await expect(page.getByTestId('merge-apply-btn')).toBeDisabled();

    // Resolve the new conflict (keep remote) and apply.
    await page.getByTestId('merge-choice-remote-1').check();
    await expect(page.getByTestId('merge-apply-btn')).toBeEnabled();
    await page.getByTestId('merge-apply-btn').click();

    await expect(page.getByTestId('git-merge-conflicts')).toHaveCount(0, { timeout: 20000 });
    await expect(page.locator('.modal h2:has-text("Git Sync")')).toHaveCount(0, { timeout: 20000 });
    await page.waitForTimeout(1000);

    // Verify local + remote results per entry.
    expect(await readCiphertext(page, 'm/left')).toEqual(leftLocal);
    expect(await readCiphertext(page, 'm/right')).toEqual(rightRemote);
    expect(await readCiphertext(page, 'm/late')).toEqual(lateRemote);
    expect(await apiEntryExists(page, 'm/delmod')).toBe(false);
    expect(await apiEntryExists(page, 'm/moddel')).toBe(false);

    expect(remoteHas('m/delmod.gpg')).toBe(false);
    expect(remoteHas('m/moddel.gpg')).toBe(false);
    expect([...remoteShow('m/left.gpg')]).toEqual(leftLocal);
    expect([...remoteShow('m/right.gpg')]).toEqual(rightRemote);
    expect([...remoteShow('m/late.gpg')]).toEqual(lateRemote);
  });
});

