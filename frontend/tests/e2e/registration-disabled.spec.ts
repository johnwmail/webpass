/**
 * Registration E2E tests - Disabled Mode (registration not allowed).
 *
 * Disabled Mode: REGISTRATION_ENABLED=false.
 * The setup flow reads the server registration mode and blocks the user with a
 * clear "Registration is disabled" message before any account is created.
 *
 * @tags @disabled @registration
 */

import { test, expect } from '@playwright/test';

test.describe('Registration - Disabled Mode', () => {
  test('setup UI is blocked when registration is disabled', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /Get Started/i }).click();
    await page.waitForSelector('input[type="url"]', { timeout: 5000 });
    await expect(page.getByRole('button', { name: /Next/i }).first()).toBeEnabled();
    await page.getByRole('button', { name: /Next/i }).first().click();

    // The UI checks the server registration mode and refuses to continue.
    await expect(page.getByText('Registration is disabled')).toBeVisible({ timeout: 10000 });
    await expect(page.getByPlaceholder('Choose a strong password')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Complete Setup/i })).toHaveCount(0);
  });
});
