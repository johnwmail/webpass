/**
 * Hardening E2E: self-hosted fonts, security headers, security.txt and the
 * footer idle-limit display.
 */
import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import { fillRegistrationCode } from '../helpers/ui';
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

  await page.locator('.account-item').first().click({ timeout: 5000 });
  await page.getByPlaceholder('Enter your login password').fill(testUser.password);
  await page.getByRole('button', { name: /Login/i }).click();
  await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

  return pgpPassphrase;
}

test.describe('Hardening', () => {
  let testUser: TestUser | undefined;

  test.afterEach(async () => {
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {});
      testUser = undefined;
    }
  });

  test('loads no third-party resources and ships self-hosted fonts', async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    const external: string[] = [];
    const fonts: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      if (new URL(url).origin !== origin) external.push(url);
      if (/\.woff2(\?|$)/.test(url)) fonts.push(url);
    });
    const res = await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).waitFor({ timeout: 10000 });
    await page.evaluate(() => (document as any).fonts.ready);

    expect(external).toEqual([]);
    expect(fonts.length).toBeGreaterThan(0);
    const headers = res!.headers();
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['content-security-policy']).not.toMatch(/googleapis|gstatic/);
    expect(headers['content-security-policy']).toContain("font-src 'self'");
  });

  test('serves /.well-known/security.txt (RFC 9116)', async ({ request }) => {
    const res = await request.get('/.well-known/security.txt');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toMatch(/^text\/plain/);
    const body = await res.text();
    expect(body).toMatch(/^Contact: https:\/\//m);
    const expires = body.match(/^Expires: (.+)$/m);
    expect(expires, 'security.txt needs an Expires field').not.toBeNull();
    // Renew the file before it lapses: fail a month ahead of time.
    expect(new Date(expires![1]).getTime()).toBeGreaterThan(Date.now() + 30 * 24 * 3600 * 1000);
  });

  test('footer shows the hard limit and the idle limit', async ({ page }) => {
    test.setTimeout(120000);
    testUser = await generateTestUser();
    await registerAndLogin(page, testUser);

    const timer = page.getByTestId('session-timer');
    await expect(timer).toBeVisible({ timeout: 10000 });
    // Hard limit countdown plus its explanatory title.
    await expect(timer).toContainText(/\d+:\d\d/);
    await expect(timer).toHaveAttribute('title', /Session time remaining/);
    const idle = page.getByTestId('session-idle');
    await expect(idle).toBeVisible();
    // Default inactivity limit is 5 minutes; the clock just started.
    await expect(idle).toHaveText(/idle [3-5]:\d\d/);
  });
});
