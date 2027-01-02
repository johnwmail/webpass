import type { Account } from '../types';
import { session } from './session';
import { openEntryString } from './entryCrypto';

/**
 * Account "storage" is memory-only. There is no IndexedDB, localStorage or
 * sessionStorage persistence: the account record (including the wrapped
 * private key) lives in the active session object and is restored from the
 * server with GET /api/session after a reload. These helpers keep call sites
 * small while enforcing that invariant.
 */

export async function saveAccount(account: Account): Promise<void> {
  const prev = session.account;
  session.setAccount(account);
  const api = session.api;
  if (!api || !api.authenticated) return;
  if (prev && prev.fingerprint !== account.fingerprint) return;

  try {
    if (!prev || prev.privateKey !== account.privateKey) {
      await api.updateKey(await session.sealPrivateKeyForUpload(account.privateKey));
    }

    const changed =
      !prev ||
      (prev.label || '') !== (account.label || '') ||
      !!prev.signEntries !== !!account.signEntries ||
      !!prev.strictSigning !== !!account.strictSigning ||
      (prev.policyVersion ?? 0) !== (account.policyVersion ?? 0) ||
      !!prev.policyStrict !== !!account.policyStrict;
    if (changed) {
      const data = await api.updateSettings({
        label: account.label || '',
        sign_entries: !!account.signEntries,
        strict_signing: !!account.strictSigning,
        policy_version: account.policyVersion ?? 0,
        policy_strict: !!account.policyStrict,
      });
      let label = account.label;
      if (data.label) {
        label = await openEntryString(data.label);
      }
      session.setAccount({
        ...account,
        label: label || undefined,
        signEntries: !!data.sign_entries,
        strictSigning: !!data.strict_signing,
        policyVersion: data.policy_version ?? 0,
        policyStrict: !!data.policy_strict,
      });
    }
  } catch (err) {
    if (prev) session.setAccount(prev);
    throw err;
  }
}

export async function getAccount(fingerprint?: string): Promise<Account | null> {
  const account = session.account;
  if (!account) return null;
  if (fingerprint && account.fingerprint !== fingerprint) return null;
  return account;
}

export async function getPublicKey(fingerprint?: string): Promise<string | null> {
  if (fingerprint && session.account?.fingerprint !== fingerprint) return null;
  return session.account?.publicKey ?? session.publicKey ?? null;
}

export async function getStoredPrivateKey(fingerprint?: string): Promise<string | null> {
  if (fingerprint && session.account?.fingerprint !== fingerprint) return null;
  return session.account?.privateKey ?? null;
}
