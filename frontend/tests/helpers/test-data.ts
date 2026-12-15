/**
 * Test data generators for E2E tests.
 */

import * as crypto from 'crypto';

export interface TestUser {
  fingerprint: string;
  password: string;
  publicKey: string;
  privateKey?: string;
  email?: string;
  registrationCode?: string;
}

/**
 * Generate a random test user with a valid TOTP registration code (Protected Mode).
 */
export async function generateTestUser(overrides?: Partial<TestUser>): Promise<TestUser> {
  const suffix = crypto.randomBytes(8).toString('hex');

  // Generate valid TOTP code for Protected Mode
  const otpauth = await import('otpauth');
  const totp = new otpauth.TOTP({
    algorithm: 'SHA1',
    digits: 6,
    period: 3600, // 1 hour - same as server config
    secret: otpauth.Secret.fromBase32('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'),
  });
  const registrationCode = totp.generate();

  return {
    fingerprint: `test-fp-${suffix}`,
    password: `test-password-${suffix}`,
    publicKey: `test-public-key-${suffix}`,
    email: `test-${suffix}@example.com`,
    registrationCode,
    ...overrides,
  };
}
