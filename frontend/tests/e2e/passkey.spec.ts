/**
 * Passkey / WebAuthn 2FA E2E test (Chromium virtual authenticator).
 */
import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import { registerAndLogin } from '../helpers/registration';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';

async function addVirtualAuthenticator(page: any) {
  const client = await page.context().newCDPSession(page);
  await client.send('WebAuthn.enable' as any);
  await client.send('WebAuthn.addVirtualAuthenticator' as any, {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  } as any);
}


test.describe('Passkeys (WebAuthn)', () => {
  let testUser: TestUser;

  test.afterEach(async () => {
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('register a passkey and use it as second factor', async ({ page }) => {
    test.setTimeout(150000);
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;

    await addVirtualAuthenticator(page);
    await registerAndLogin(page, testUser, pgpPassphrase);

    // Add a passkey from Settings.
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByRole('heading', { name: /Passkeys/i }).waitFor({ timeout: 10000 });

    await page.getByPlaceholder('Required to add or remove passkeys').fill(testUser.password);
    await page.getByPlaceholder('e.g. iPhone').fill('Virtual Passkey');
    await page.getByRole('button', { name: /Add passkey/i }).click();
    await expect(page.getByText('Virtual Passkey')).toBeVisible({ timeout: 15000 });

    // Close Settings, then lock the session and log in again.
    await page.getByRole('button', { name: '✕' }).first().click();
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: /Lock Session/i }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });

    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Enter your login password').fill(testUser.password);
    await page.getByRole('button', { name: /Login/i }).click();

    const passkeyButton = page.getByRole('button', { name: /Use Face ID \/ passkey/i });
    await passkeyButton.waitFor({ timeout: 10000 });
    await passkeyButton.click();

    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 15000 });
    await expect(page.getByText('Select an entry or create a new one')).toBeVisible();
  });
});
