import type { Page } from '@playwright/test';

/**
 * Fill the optional registration TOTP field when a code is available.
 * The field is always rendered; an open server simply ignores it.
 */
export async function fillRegistrationCode(page: Page, code?: string): Promise<void> {
  if (!code) return;
  await page.getByPlaceholder('6-digit code from admin (if required)').fill(code);
}
