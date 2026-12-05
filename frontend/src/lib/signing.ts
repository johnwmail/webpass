import type { Account } from '../types';

/**
 * Entry signing is on when this device signs new entries, or when it is in
 * strict mode.
 *
 * Strict mode implies signing: a device that blocks unsigned entries but does
 * not sign its own saves would immediately lock itself out. Treating both
 * flags as one keeps that invariant even if a stale or hand-edited account
 * record only carries `strictSigning`.
 */
export function isSigningEnabled(
  account: Pick<Account, 'signEntries' | 'strictSigning'> | null | undefined
): boolean {
  return !!(account && (account.signEntries || account.strictSigning));
}
