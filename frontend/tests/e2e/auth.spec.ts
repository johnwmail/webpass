/**
 * Authentication E2E tests.
 * Tests user registration, login, 2FA setup, and logout flows.
 */

import { test, expect } from '@playwright/test';
import { generateTestUser } from '../helpers/test-data';
import { fillRegistrationCode } from '../helpers/ui';
import type { TestUser } from '../helpers/api';
import { apiDeleteAccount } from '../helpers/api';
import { registerAndLogin } from '../helpers/registration';

test.describe('Authentication', () => {
  let testUser: TestUser;

  test.afterEach(async () => {
    // Cleanup: Delete test account after each test
    if (testUser) {
      await apiDeleteAccount(testUser).catch(() => {
        // Ignore cleanup errors
      });
    }
  });

  test('register new user', async ({ page }) => {
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;

    // Go to the app
    await page.goto('/');

    // Click "Get Started" or "Setup" button
    await page.getByRole('button', { name: /Get Started|Setup/i }).click();

    // Step 1: API Server - use default URL, click Next
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    // Step 2: Set login password
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
    await page.getByPlaceholder('Confirm your password').fill(testUser.password);
    await fillRegistrationCode(page, testUser.registrationCode);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('PGP Key', { exact: false }).waitFor({ timeout: 5000 });

    // Step 3: Generate PGP key
    await page.getByPlaceholder('Choose a PGP passphrase').fill(pgpPassphrase);
    await page.getByPlaceholder('Confirm your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: /Generate Keypair/i }).click();

    // Wait for key generation
    await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });

    // Click Next to complete setup
    await page.getByRole('button', { name: /Next/i }).last().click();

    // Wait for 2FA step or completion
    await page.getByText('Enable 2FA', { exact: false }).waitFor({ timeout: 10000 });

    // Skip 2FA - look for skip button or it might auto-skip
    const skipButton = page.getByRole('button', { name: /Skip/i });
    if (await skipButton.isVisible()) {
      await skipButton.click();
    }

    // Wait for step 4 confirmation screen
    await page.getByText('Step 4 of 4', { exact: false }).waitFor({ timeout: 10000 });

    // Click "Complete Setup" button
    await page.getByRole('button', { name: /Complete Setup/i }).click();

    // Setup authenticates the new account and opens the main app directly.
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 20000 });
    // Zero client persistence: no account data is written to browser storage.
    const stored = await page.evaluate(async () => ({
      local: localStorage.length,
      session: sessionStorage.length,
      dbs: (indexedDB.databases ? (await indexedDB.databases()).length : 0),
    }));
    expect(stored).toEqual({ local: 0, session: 0, dbs: 0 });
  });

  test('login with correct password', async ({ page }) => {
    const testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;

    // First, register via UI
    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    
    // Step 1: API Server
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    // Step 2: Password
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
    await page.getByPlaceholder('Confirm your password').fill(testUser.password);
    await fillRegistrationCode(page, testUser.registrationCode);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('PGP Key', { exact: false }).waitFor({ timeout: 5000 });

    // Step 3: PGP Key
    await page.getByPlaceholder('Choose a PGP passphrase').fill(pgpPassphrase);
    await page.getByPlaceholder('Confirm your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: /Generate Keypair/i }).click();
    await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Next/i }).last().click();
    
    // Step 4: 2FA - skip and complete
    await page.getByText('Enable 2FA', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Complete Setup/i }).click();
    
    // Setup leaves the user logged in; log out to test email/password login.
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: /Lock Session/i }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });

    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Enter your login password').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByPlaceholder('Enter your login password').fill(testUser.password);
    await page.getByRole('button', { name: /Login/i }).click();

    // Wait for successful login - should show MainApp with "Select an entry" message
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });
    await expect(page.getByText('Select an entry or create a new one')).toBeVisible();
  });

  test('login with wrong password', async ({ page }) => {
    const testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;

    // First, register via UI
    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    // Step 2: Password
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
    await page.getByPlaceholder('Confirm your password').fill(testUser.password);
    await fillRegistrationCode(page, testUser.registrationCode);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('PGP Key', { exact: false }).waitFor({ timeout: 5000 });

    // Step 3: PGP Key
    await page.getByPlaceholder('Choose a PGP passphrase').fill(pgpPassphrase);
    await page.getByPlaceholder('Confirm your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: /Generate Keypair/i }).click();
    await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Next/i }).last().click();
    await page.getByText('Enable 2FA', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Complete Setup/i }).click();
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: /Lock Session/i }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });

    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');

    // Enter wrong password
    await page.getByPlaceholder('Enter your login password').fill('wrong-password-12345');
    await page.getByRole('button', { name: /Login/i }).click();

    // Wait for error message
    await page.getByText(/Wrong password|Login failed/i).waitFor({ timeout: 5000 });
    await expect(page.getByText(/Wrong password|Login failed/i)).toBeVisible();
  });

  test('setup 2FA during registration', async ({ page }) => {
    test.setTimeout(180000);
    const testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;

    // Go to the app
    await page.goto('/');
    await page.getByRole('button', { name: /Get Started|Setup/i }).click();

    // Step 1: API Server
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });

    // Step 2: Set login password
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
    await page.getByPlaceholder('Confirm your password').fill(testUser.password);
    await fillRegistrationCode(page, testUser.registrationCode);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByText('PGP Key', { exact: false }).waitFor({ timeout: 5000 });

    // Step 3: Generate PGP key
    await page.getByPlaceholder('Choose a PGP passphrase').fill(pgpPassphrase);
    await page.getByPlaceholder('Confirm your PGP passphrase').fill(pgpPassphrase);
    await page.getByRole('button', { name: /Generate Keypair/i }).click();
    await page.getByText('Key ready!', { exact: false }).waitFor({ timeout: 10000 });

    // Complete setup
    await page.getByRole('button', { name: /Next/i }).last().click();

    // Step 4: 2FA setup screen appears
    await page.getByText('Enable 2FA', { exact: false }).waitFor({ timeout: 10000 });

    // Verify QR code is displayed
    await expect(page.locator('canvas')).toBeVisible();

    // Verify secret is displayed
    const secretElement = page.locator('.totp-secret');
    await expect(secretElement).toBeVisible();
    
    // Extract the TOTP secret (remove spaces)
    const secretText = await secretElement.textContent();
    const totpSecret = secretText?.replace(/\s/g, '') || '';
    expect(totpSecret.length).toBeGreaterThan(10);

    // Generate a valid TOTP code using the secret
    const otpauth = await import('otpauth');
    const totp = new otpauth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: otpauth.Secret.fromBase32(totpSecret),
    });
    const totpCode = totp.generate();

    // Enter the TOTP code
    await page.getByPlaceholder('6-digit code').fill(totpCode);

    // Click verify button
    await page.getByRole('button', { name: /Verify/i }).click();

    // Wait for TOTP confirmation (session rotates on the server).
    await page.getByText(/2FA is enabled/i).waitFor({ timeout: 10000 });

    // Click "Complete Setup" to finish registration
    await page.getByRole('button', { name: /Complete Setup/i }).click();

    // Setup opens the main app; log out to test email + password + 2FA login.
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: /Lock Session/i }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Enter your login password').fill(testUser.password);
    await page.getByRole('button', { name: /Login/i }).click();

    // 2FA code input should appear
    await page.getByPlaceholder('6-digit code').waitFor({ timeout: 5000 });
    await expect(page.getByPlaceholder('6-digit code')).toBeVisible();
    // Focus should move to the 2FA field so the code can be typed directly.
    await expect(page.getByPlaceholder('6-digit code')).toBeFocused();

    // Generate a new TOTP code (codes expire every 30 seconds)
    const totpCode2 = totp.generate();

    // Enter TOTP code
    await page.getByPlaceholder('6-digit code').fill(totpCode2);
    await page.getByRole('button', { name: /Verify/i }).click();

    // Should login successfully and show main app
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });
    await expect(page.getByText('Select an entry or create a new one')).toBeVisible();

    // Settings must reflect the enabled state (server-driven, not session state).
    await page.getByRole('button', { name: /Settings/i }).click();
    await expect(page.getByTestId('totp-enabled-notice')).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Enable 2FA/ })).toHaveCount(0);

    // Closing and reopening Settings refetches the status from the server.
    await page.getByRole('button', { name: '✕' }).first().click();
    await page.getByRole('button', { name: /Settings/i }).click();
    await expect(page.getByTestId('totp-enabled-notice')).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Enable 2FA/ })).toHaveCount(0);

    // Disable 2FA with the login password and an unused authenticator code.
    // The login code was already claimed; wait for a fresh time step so replay
    // protection does not reject the disable request.
    await page.waitForTimeout(30000 - (Date.now() % 30000) + 1000);
    await page.getByTestId('disable-2fa').click();
    await page.getByPlaceholder('Enter login password').fill(testUser.password);
    await page.getByPlaceholder('6-digit code or recovery code').fill(totp.generate());
    await page.getByTestId('confirm-disable-2fa').click();
    await expect(page.getByRole('button', { name: /Enable 2FA/ })).toBeVisible({ timeout: 15000 });

    // 2FA is really off: locking and logging in no longer asks for a code.
    await page.getByRole('button', { name: '✕' }).first().click();
    await page.getByRole('button', { name: /Lock Session/i }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Enter your login password').fill(testUser.password);
    await page.getByRole('button', { name: /Login/i }).click();
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });
    await expect(page.getByPlaceholder('6-digit code')).toHaveCount(0);
  });

  test('login with a 2FA recovery code consumes it', async ({ page }) => {
    test.setTimeout(180000);
    testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;

    // Register without 2FA first.
    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Choose a strong password').fill(testUser.password);
    await page.getByPlaceholder('Confirm your password').fill(testUser.password);
    const regCodeField = page.getByPlaceholder('6-digit code from admin (if required)');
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
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 20000 });

    // Enable 2FA through the same API the Settings UI uses to get recovery codes.
    const secret = await page.evaluate(async (pwd) => {
      const api = (window as any).__webpass.session.api;
      return (await api.setupTOTP(pwd)).secret as string;
    }, testUser.password);
    const otpauth = await import('otpauth');
    const totp = new otpauth.TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: otpauth.Secret.fromBase32(secret),
    });
    const recoveryCodes: string[] = await page.evaluate(async ({ secret, code, pwd }) => {
      const session = (window as any).__webpass.session;
      const result = await session.api.confirmTOTP(secret, code, pwd);
      session.updateSession({ expiresAt: result.expires_at });
      return result.recovery_codes || [];
    }, { secret, code: totp.generate(), pwd: testUser.password });
    expect(recoveryCodes.length).toBeGreaterThan(0);

    // Lock and log in using the first recovery code.
    await page.getByRole('button', { name: 'Lock Session' }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Enter your login password').fill(testUser.password);
    await page.getByRole('button', { name: /Login/i }).click();
    await page.getByPlaceholder('6-digit code').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    const recoveryInput = page.getByPlaceholder('XXXX-XXXX-XXXX-XXXX');
    await recoveryInput.waitFor({ timeout: 5000 });
    await recoveryInput.fill(recoveryCodes[0] || '');
    await expect(recoveryInput).toHaveValue(recoveryCodes[0] || '');
    await page.getByRole('button', { name: /Verify/i }).click();
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 10000 });

    // The same recovery code is single-use and must now be rejected.
    await page.getByRole('button', { name: 'Lock Session' }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
    await page.getByPlaceholder('Enter your login password').fill(testUser.password);
    await page.getByRole('button', { name: /Login/i }).click();
    await page.getByPlaceholder('6-digit code').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    const recoveryInput2 = page.getByPlaceholder('XXXX-XXXX-XXXX-XXXX');
    await recoveryInput2.waitFor({ timeout: 5000 });
    await recoveryInput2.fill(recoveryCodes[0] || '');
    await expect(recoveryInput2).toHaveValue(recoveryCodes[0] || '');
    await page.getByRole('button', { name: /Verify/i }).click();
    await expect(page.locator('.error-msg')).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Select an entry or create a new one')).toHaveCount(0);
  });

  test('logout and session cleanup', async ({ page }) => {
    const testUser = await generateTestUser();
    const pgpPassphrase = `pgp-pass-${Date.now()}`;

    // Register and login
    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await page.getByRole('button', { name: /Next/i }).first().click();
    await page.getByText('Choose Password', { exact: false }).waitFor({ timeout: 5000 });
    await page.getByPlaceholder('you@example.com').fill(testUser.email || '');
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
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 20000 });

    // Open settings
    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 5000 });

    // Close settings modal by clicking the X button
    await page.getByRole('button', { name: '✕' }).click();
    await page.waitForSelector('.modal-overlay', { state: 'hidden', timeout: 5000 });
    
    // Click lock session button in the main header
    await page.getByRole('button', { name: 'Lock Session' }).click();

    // Should redirect to welcome screen
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
    await expect(page.getByText('Zero-knowledge password manager')).toBeVisible();

    // Verify session memory was cleared and login is required again.
    await expect(page.getByPlaceholder('you@example.com')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__webpass.session.isActive())).toBe(false);
  });

  test('login with account name is case-insensitive', async ({ page }) => {
    testUser = await generateTestUser();
    const accountName = `vault-login-${Date.now()}`;
    await registerAndLogin(page, testUser);

    await page.getByRole('button', { name: /Settings/i }).click();
    await page.getByText('Settings', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: /Edit account name/i }).click();
    await page.getByPlaceholder('Enter account name').fill(accountName);
    await page.getByRole('button', { name: '✓' }).click();
    await page.getByText('Account name updated').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '✕' }).click();
    await page.waitForSelector('.modal-overlay', { state: 'hidden', timeout: 5000 });

    await page.getByRole('button', { name: 'Lock Session' }).click();
    await page.getByRole('heading', { name: 'WebPass' }).waitFor({ timeout: 10000 });
    await page.getByPlaceholder('you@example.com').fill(accountName.toUpperCase());
    await page.getByPlaceholder('Enter your login password').fill(testUser.password);
    await page.getByRole('button', { name: /Login/i }).click();
    await page.getByText('Select an entry or create a new one').waitFor({ timeout: 20000 });
  });

});
