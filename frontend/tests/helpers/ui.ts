import type { Page } from '@playwright/test';

/**
 * Fill the registration TOTP field when the server is in Protected mode.
 * In Open mode the field is not rendered, so skip without waiting for it.
 */
export async function fillRegistrationCode(page: Page, code?: string): Promise<void> {
  const field = page.getByPlaceholder('6-digit code from admin (required)');
  if ((await field.count()) > 0) {
    await field.fill(code || '');
  }
}
