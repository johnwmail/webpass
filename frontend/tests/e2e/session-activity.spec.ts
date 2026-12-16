/**
 * Session activity: authenticated requests must refresh the idle clock, and a
 * 401 must end the session. Entry list/get used to bypass guardedFetch, so
 * opening an entry did not reset the footer idle timer.
 */
import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import { registerAndLogin } from '../helpers/registration';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';


async function createRootEntry(page: any, name: string, password: string) {
  await page.getByRole('button', { name: 'Entry' }).click();
  await page.getByText('New Entry', { exact: false }).waitFor({ timeout: 10000 });
  await page.getByPlaceholder('Entry name').fill(name);
  await page.getByPlaceholder('Password').fill(password);
  await page.getByRole('button', { name: /Save/i }).click();
  await page.getByText(name, { exact: false }).first().waitFor({ timeout: 30000 });
}

const lastActivity = (page: any): Promise<number> =>
  page.evaluate(() => (window as any).__webpass?.session?.lastActivityAt ?? 0);

test.describe('Session activity', () => {
  let testUser: TestUser;

  test.afterEach(async () => {
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
    }
  });

  test('opening an entry refreshes the idle clock', async ({ page }) => {
    test.setTimeout(180000);
    testUser = await generateTestUser();
    const pgpPassphrase = await registerAndLogin(page, testUser);

    await createRootEntry(page, 'idle-target', 'idle-secret-123');
    const before = await lastActivity(page);
    expect(before).toBeGreaterThan(0);

    await page.getByText('idle-target', { exact: false }).first().click();

    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.request().method() === 'GET' &&
          /\/api\/[^/]+\/entries\/idle-target$/.test(new URL(r.url()).pathname),
        { timeout: 20000 }
      ),
      (async () => {
        const decrypt = page.getByRole('button', { name: /^Decrypt$/ });
        await decrypt.waitFor({ timeout: 10000 });
        await decrypt.click();
        await page.getByPlaceholder('Enter your PGP passphrase').fill(pgpPassphrase);
        await page.getByRole('button', { name: 'Unlock', exact: true }).click();
      })(),
    ]);

    expect(response.status()).toBe(200);
    await expect.poll(() => lastActivity(page)).toBeGreaterThan(before);
    await expect(page.getByTestId('password-toggle-btn')).toBeVisible({ timeout: 20000 });
  });

  test('a 401 while opening an entry ends the session', async ({ page }) => {
    test.setTimeout(180000);
    testUser = await generateTestUser();
    const pgpPassphrase = await registerAndLogin(page, testUser);

    await createRootEntry(page, 'idle-401', 'idle-secret-456');

    // Only the entry blob request fails; listing and everything else works.
    await page.route('**/api/**/entries/**', (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: '{"error":"unauthorized"}',
        });
      }
      return route.fallback();
    });

    await page.getByText('idle-401', { exact: false }).first().click();
    await page.getByRole('button', { name: /^Decrypt$/ }).click();
    await page.getByPlaceholder('Enter your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();

    // guardedFetch dispatches session-expired -> the app returns to Welcome.
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 20000 });
    await expect(page.getByText('Zero-knowledge password manager')).toBeVisible();
  });
});
