/**
 * Entry signing (integrity) E2E test.
 */
import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';

async function registerAndLogin(page: any, testUser: TestUser) {
  const pgpPassphrase = `pgp-pass-${Date.now()}`;

  await page.goto('/');
  await page.getByRole('button', { name: /Get Started/i }).click();
  await page.waitForSelector('input[type="url"]', { timeout: 5000 });
  await page.getByRole('button', { name: /Next/i }).first().click();
  await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

  await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
  await page.getByPlaceholder('Confirm your password').fill(testUser.password);
  await page.getByPlaceholder('6-digit code from admin (required)').fill((await testUser.registrationCode) || '').catch(() => {});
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

async function createEntry(page: any, folder: string, name: string, password: string) {
  await page.getByRole('button', { name: 'Entry' }).click();
  await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByPlaceholder('e.g. Email (optional)').fill(folder);
  await page.getByPlaceholder('Entry name').fill(name);
  await page.getByPlaceholder('Password').fill(password);
  await page.getByRole('button', { name: /Save/i }).click();
}

// Entries live in the "Signing" folder, which may be collapsed.
async function openEntry(page: any, name: string) {
  const entry = page.getByText(name, { exact: false }).first();
  if (!(await entry.isVisible())) {
    await page.getByText('Signing', { exact: true }).first().click();
  }
  await entry.click();
}

test.describe('Entry signing', () => {
  let testUser: TestUser;

  test.afterEach(async () => {
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('signs new entries, warns about unsigned ones and signs them on request', async ({ page }) => {
    test.setTimeout(240000);
    testUser = await generateTestUser();
    const pgpPassphrase = await registerAndLogin(page, testUser);

    // Signing is off by default: a legacy/unsigned entry.
    await createEntry(page, 'Signing', 'alpha-old', 'old-secret-123');
    await page.getByText('Signing', { exact: false }).waitFor({ timeout: 30000 });

    // Enable signing in Settings.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByRole('heading', { name: 'Entry Signing' }).waitFor({ timeout: 5000 });
    await page.getByTestId('sign-entries-toggle').check();
    await expect(page.getByTestId('signing-message')).toContainText(/enabled/i);
    await page.getByRole('button', { name: '✕' }).first().click();

    // Saving a new entry now asks for the PGP passphrase to sign it.
    await createEntry(page, 'Signing', 'beta-new', 'new-secret-456');
    await page.getByRole('heading', { name: 'Sign entry' }).waitFor({ timeout: 10000 });
    await page.getByPlaceholder('Enter your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await page.getByText('New Entry', { exact: false }).waitFor({ state: 'hidden', timeout: 30000 });

    // The new entry verifies; the old one is flagged as unsigned.
    await openEntry(page, 'beta-new');
    await expect(page.getByTestId('entry-signature')).toBeVisible({ timeout: 15000 });
    await openEntry(page, 'alpha-old');
    await expect(page.getByTestId('entry-unsigned')).toBeVisible({ timeout: 15000 });

    // "Sign all entries" signs the old one.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByRole('button', { name: 'Sign all entries' }).click();
    await expect(page.getByTestId('signing-message')).toContainText(/Signed 1 entry/i, { timeout: 30000 });
    await page.getByRole('button', { name: '✕' }).first().click();

    await openEntry(page, 'beta-new');
    await expect(page.getByTestId('entry-signature')).toBeVisible({ timeout: 15000 });
    await openEntry(page, 'alpha-old');
    await expect(page.getByTestId('entry-signature')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('entry-unsigned')).toHaveCount(0);
  });

  test('signs imported entries and asks for the account key when locked', async ({ page }) => {
    test.setTimeout(300000);
    testUser = await generateTestUser();
    const pgpPassphrase = await registerAndLogin(page, testUser);

    // An entry written before signing was enabled (unsigned on the server).
    await createEntry(page, 'Signing', 'import-source', 'import-secret-111');
    await page.getByText('Signing', { exact: false }).waitFor({ timeout: 30000 });

    // Turn signing on; the PGP key stays locked.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByRole('heading', { name: 'Entry Signing' }).waitFor({ timeout: 5000 });
    await page.getByTestId('sign-entries-toggle').check();
    await expect(page.getByTestId('signing-message')).toContainText(/enabled/i);

    // Export the vault and the (passphrase-protected) private key.
    const [storeDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: /Export All/ }).click(),
    ]);
    const storePath = await storeDownload.path();
    const [keyDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: /Export Private Key/ }).click(),
    ]);
    const keyPath = await keyDownload.path();

    // Import it back. Signing is on and the key is locked, so the import must
    // ask for the account passphrase and re-encrypt the entries signed.
    await page.getByRole('button', { name: /Import .password-store/ }).click();
    await page.getByText('Import Password Store').waitFor({ timeout: 10000 });
    await page.locator('input[type="file"][accept=".tar.gz,.tgz,.tar"]').setInputFiles(storePath);
    await page.locator('input[type="file"][accept=".asc,.pgp,.key,.gpg"]').setInputFiles(keyPath);
    await page.getByPlaceholder('Enter private key passphrase').fill(pgpPassphrase);
    const importDialog = page.locator('.modal:has-text("Import Password Store")');
    await importDialog.getByRole('button', { name: /Import/ }).click();

    // The passphrase for the account key is requested before anything is saved.
    await expect(page.getByText('Sign imported entries')).toBeVisible({ timeout: 20000 });
    await page.getByPlaceholder('Enter your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();

    // Import finishes and closes its dialog.
    await expect(page.getByText('Import Password Store')).toBeHidden({ timeout: 120000 });
    const closeSettings = page.getByRole('button', { name: '✕' }).first();
    if (await closeSettings.isVisible().catch(() => false)) {
      await closeSettings.click();
    }

    // The imported copy verifies; without signing it would be flagged unsigned.
    // The key is usually still cached from the signing prompt, and then the
    // entry decrypts by itself. If it has locked in the meantime (Argon2id
    // unlocks are slow and the cache is short), the entry shows a Decrypt
    // button instead. The entry never shows the Decrypt button while a cached
    // key is decrypting, so the first state that appears is the final one.
    await openEntry(page, 'import-source');
    const signature = page.getByTestId('entry-signature');
    const decryptButton = page.getByRole('button', { name: /^Decrypt$/ });
    const unlockPrompt = page.getByPlaceholder('Enter your PGP passphrase');
    await expect(signature.or(decryptButton)).toBeVisible({ timeout: 20000 });
    if (await signature.isVisible()) {
      // Already verified with the cached key; nothing to unlock.
    } else {
      await decryptButton.click();
      await unlockPrompt.waitFor({ timeout: 10000 });
      await unlockPrompt.fill(pgpPassphrase);
      await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    }
    await expect(signature).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId('entry-unsigned')).toHaveCount(0);
  });

  test('strict mode refuses unsigned entries, even when swapped in on the server', async ({ page }) => {
    test.setTimeout(240000);
    testUser = await generateTestUser();
    const pgpPassphrase = await registerAndLogin(page, testUser);

    // A legacy entry written while signing is off: unsigned on the server.
    await createEntry(page, 'Signing', 'gamma-old', 'gamma-secret-789');
    await page.getByText('Signing', { exact: false }).waitFor({ timeout: 30000 });
    // Keep the raw (unsigned) blob so we can later put it back on the server.
    await page.evaluate(async () => {
      const session = (window as any).__webpass.session;
      const blob: Uint8Array = await session.api.getEntry('Signing/gamma-old');
      (window as any).__unsignedBlob = Array.from(blob);
    });

    // Turn signing on. Strict mode is refused while an entry is still unsigned.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByRole('heading', { name: 'Entry Signing' }).waitFor({ timeout: 5000 });
    await page.getByTestId('sign-entries-toggle').check();
    await expect(page.getByTestId('signing-message')).toContainText(/enabled/i);
    // Controlled checkbox: it stays unchecked while the passphrase prompt is open.
    await page.getByTestId('strict-signing-toggle').click();
    await page.getByPlaceholder('Enter your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.getByText(/Run "Sign all entries" first/)).toBeVisible({ timeout: 30000 });
    await expect(page.getByTestId('strict-signing-toggle')).not.toBeChecked();

    // Sign everything, then strict mode can be enabled.
    await page.getByRole('button', { name: 'Sign all entries' }).click();
    await expect(page.getByTestId('signing-message')).toContainText(/Signed 1 entry/i, { timeout: 30000 });
    await page.getByTestId('strict-signing-toggle').click();
    await expect(page.getByTestId('signing-message')).toContainText(/Strict mode on/i, { timeout: 30000 });
    await expect(page.getByTestId('strict-signing-toggle')).toBeChecked();
    await page.getByRole('button', { name: '✕' }).first().click();

    // Entries saved under strict mode are signed, and the signed legacy entry still opens.
    await createEntry(page, 'Signing', 'delta-new', 'delta-secret-012');
    await page.getByText('New Entry', { exact: false }).waitFor({ state: 'hidden', timeout: 30000 });
    await openEntry(page, 'gamma-old');
    await expect(page.getByTestId('entry-signature')).toBeVisible({ timeout: 15000 });
    await openEntry(page, 'delta-new');
    await expect(page.getByTestId('entry-signature')).toBeVisible({ timeout: 15000 });

    // Attacker with server access puts back the unsigned copy.
    await page.evaluate(async () => {
      const session = (window as any).__webpass.session;
      await session.api.putEntry('Signing/gamma-old', new Uint8Array((window as any).__unsignedBlob));
    });
    await openEntry(page, 'gamma-old');
    await expect(page.getByText(/Blocked by strict signing/)).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('entry-unsigned')).toHaveCount(0);
  });

  test('account-wide strict mode reaches a fresh device, ignores a forged policy and can be lifted', async ({ page }) => {
    test.setTimeout(300000);
    testUser = await generateTestUser();
    const pgpPassphrase = await registerAndLogin(page, testUser);

    const unlockPrompt = async () => {
      await page.getByPlaceholder('Enter your PGP passphrase').fill(pgpPassphrase);
      await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    };
    // IndexedDB account flags of the logged-in account (what makes up "this device").
    const readFlags = () =>
      page.evaluate(async () => {
        const fp = (window as any).__webpass.session.fingerprint;
        const db: IDBDatabase = await new Promise((res, rej) => {
          const r = indexedDB.open('webpass');
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        const acc: any = await new Promise((res, rej) => {
          const r = db.transaction('accounts').objectStore('accounts').get(fp);
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        db.close();
        return {
          signEntries: !!acc.signEntries,
          strictSigning: !!acc.strictSigning,
          policyVersion: acc.policyVersion ?? 0,
          policyStrict: !!acc.policyStrict,
        };
      });
    // Forget every signing setting, as on a browser that has never been configured.
    const resetDeviceFlags = () =>
      page.evaluate(async () => {
        const fp = (window as any).__webpass.session.fingerprint;
        const db: IDBDatabase = await new Promise((res, rej) => {
          const r = indexedDB.open('webpass');
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        const acc: any = await new Promise((res, rej) => {
          const r = db.transaction('accounts').objectStore('accounts').get(fp);
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        for (const k of ['signEntries', 'strictSigning', 'policyVersion', 'policyStrict']) delete acc[k];
        await new Promise<void>((res, rej) => {
          const tx = db.transaction('accounts', 'readwrite');
          tx.objectStore('accounts').put(acc);
          tx.oncomplete = () => res();
          tx.onerror = () => rej(tx.error);
        });
        db.close();
      });
    const reloadToMain = async () => {
      await page.reload();
      await page.getByText('Select an entry or create a new one').waitFor({ timeout: 30000 });
    };

    // A legacy, unsigned entry; keep its raw blob for the downgrade attempt.
    await createEntry(page, 'Signing', 'epsilon-old', 'epsilon-secret-345');
    await page.getByText('Signing', { exact: false }).waitFor({ timeout: 30000 });
    const unsignedBlob: number[] = await page.evaluate(async () => {
      const session = (window as any).__webpass.session;
      return Array.from(await session.api.getEntry('Signing/epsilon-old') as Uint8Array);
    });

    // Device A: enforcing account-wide is refused while an entry is unsigned.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByRole('heading', { name: 'Entry Signing' }).waitFor({ timeout: 5000 });
    await page.getByTestId('strict-account-toggle').click();
    await unlockPrompt();
    await expect(page.getByText(/Run "Sign all entries" first/)).toBeVisible({ timeout: 30000 });
    await expect(page.getByTestId('strict-account-toggle')).not.toBeChecked();

    // Sign everything, then enforce account-wide.
    await page.getByRole('button', { name: 'Sign all entries' }).click();
    await expect(page.getByTestId('signing-message')).toContainText(/Signed 1 entry/i, { timeout: 30000 });
    await page.getByTestId('strict-account-toggle').click();
    await expect(page.getByTestId('signing-message')).toContainText(/enforced on all your devices/i, { timeout: 30000 });
    await expect(page.getByTestId('strict-account-toggle')).toBeChecked();
    // The per-device switches follow the policy and are locked while it is on.
    await expect(page.getByTestId('strict-signing-toggle')).toBeChecked();
    await expect(page.getByTestId('strict-signing-toggle')).toBeDisabled();
    await expect(page.getByTestId('sign-entries-toggle')).toBeDisabled();
    expect(await readFlags()).toMatchObject({ signEntries: true, strictSigning: true, policyStrict: true });
    expect((await readFlags()).policyVersion).toBeGreaterThanOrEqual(1);
    await page.getByRole('button', { name: '✕' }).first().click();

    // Device B: nothing configured locally. After login the signed policy is applied.
    await resetDeviceFlags();
    expect(await readFlags()).toMatchObject({ signEntries: false, strictSigning: false, policyStrict: false });
    await reloadToMain();
    await expect
      .poll(readFlags, { timeout: 30000 })
      .toMatchObject({ signEntries: true, strictSigning: true, policyStrict: true });

    // The unsigned copy put back on the server is now refused, and can be downloaded for gpg.
    await page.evaluate(async (blob) => {
      const session = (window as any).__webpass.session;
      await session.api.putEntry('Signing/epsilon-old', new Uint8Array(blob));
    }, unsignedBlob);
    await openEntry(page, 'epsilon-old');
    await page.getByRole('button', { name: /^Decrypt$/ }).click();
    await page.getByPlaceholder('Enter your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(page.getByText(/Blocked by strict signing/)).toBeVisible({ timeout: 30000 });
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('download-raw-entry').click(),
    ]);
    expect(download.suggestedFilename()).toBe('epsilon-old.gpg');

    // A forged (unsigned) policy with a higher version is ignored and reported.
    await page.evaluate(async () => {
      const session = (window as any).__webpass.session;
      await session.api.putPolicy(99, 'not a signed policy');
    });
    await reloadToMain();
    await expect(page.getByTestId('policy-warning')).toContainText(/failed verification/i, { timeout: 30000 });
    expect(await readFlags()).toMatchObject({ strictSigning: true, policyStrict: true });

    // The owner can lift it again: version 100 supersedes the junk, and the switches unlock.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByRole('heading', { name: 'Entry Signing' }).waitFor({ timeout: 5000 });
    await page.getByTestId('strict-account-toggle').click();
    await unlockPrompt();
    await expect(page.getByTestId('signing-message')).toContainText(/no longer enforced/i, { timeout: 30000 });
    await expect(page.getByTestId('strict-account-toggle')).not.toBeChecked();
    await expect(page.getByTestId('strict-signing-toggle')).not.toBeChecked();
    // Signing stays on and the per-device switches are usable again.
    await expect(page.getByTestId('strict-signing-toggle')).toBeEnabled();
    await expect(page.getByTestId('sign-entries-toggle')).toBeEnabled();
    expect(await readFlags()).toMatchObject({ strictSigning: false, policyStrict: false, policyVersion: 100 });
  });
});
