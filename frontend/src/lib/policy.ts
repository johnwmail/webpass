import { session } from './session';
import { getAccount, saveAccount } from './storage';
import { signCleartext, verifyCleartext, type PrivateKey } from './crypto';
import { PolicyConflictError } from './api';
import type { Account } from '../types';

/**
 * Account-wide policy ("enforce strict signing on all my devices").
 *
 * The policy is a tiny JSON document signed with the account's PGP private key
 * (OpenPGP cleartext signature) and stored by the server as an opaque blob. The
 * server can neither read a secret from it nor forge one. Every device verifies
 * the signature against the account public key, checks that it is bound to this
 * account, and only accepts a version newer than the highest one it has seen
 * (`Account.policyVersion`), so the server cannot roll a device back to an
 * older policy. A device that has never seen a policy cannot detect a rollback
 * to an older signed one (the same trust-on-first-use limit as before).
 */

const POLICY_TYPE = 'webpass-account-policy';

export interface AccountPolicy {
  version: number;
  strict: boolean;
}

/** The blob is not a valid policy for this account (bad signature, wrong account, malformed). */
export class InvalidPolicyError extends Error {
  constructor(reason: string) {
    super(`Invalid account policy: ${reason}`);
    this.name = 'InvalidPolicyError';
  }
}

export async function signPolicy(
  key: PrivateKey,
  fingerprint: string,
  version: number,
  strict: boolean
): Promise<string> {
  const payload = {
    type: POLICY_TYPE,
    fingerprint,
    version,
    strict,
    issued: new Date().toISOString(),
  };
  return signCleartext(JSON.stringify(payload), key);
}

export async function verifyPolicy(
  signed: string,
  publicKeyArmored: string,
  fingerprint: string
): Promise<AccountPolicy> {
  let text: string;
  try {
    text = await verifyCleartext(signed, publicKeyArmored);
  } catch {
    throw new InvalidPolicyError('signature check failed');
  }
  let p: any;
  try {
    p = JSON.parse(text);
  } catch {
    throw new InvalidPolicyError('not JSON');
  }
  if (!p || p.type !== POLICY_TYPE) throw new InvalidPolicyError('wrong document type');
  // Bound to the account so a policy cannot be replayed from another account.
  if (p.fingerprint !== fingerprint) throw new InvalidPolicyError('belongs to another account');
  if (!Number.isSafeInteger(p.version) || p.version < 1) throw new InvalidPolicyError('bad version');
  if (typeof p.strict !== 'boolean') throw new InvalidPolicyError('bad strict flag');
  return { version: p.version, strict: p.strict };
}

export type PolicyOutcome =
  /** No policy on the server and none seen before. */
  | { kind: 'none' }
  /** Nothing newer than what this device already applied. */
  | { kind: 'unchanged' }
  /** A newer verified policy; `patch` is to be merged into the stored account. */
  | { kind: 'applied'; strict: boolean; patch: Partial<Account> }
  /** The server's policy failed verification and was ignored. */
  | { kind: 'invalid' }
  /** The server's policy is older than one this device has already seen. */
  | { kind: 'rollback' }
  /** This device has seen a policy, but the server has none any more. */
  | { kind: 'missing' };

/** Whether an outcome means the server's policy may have been tampered with. */
export function isPolicyWarning(o: PolicyOutcome): boolean {
  return o.kind === 'invalid' || o.kind === 'rollback' || o.kind === 'missing';
}

/**
 * Decide what a device should do with the policy the server returned. Pure
 * apart from signature verification; never weakens the device's settings on a
 * bad, old or missing policy.
 */
export async function evaluatePolicy(
  account: Account,
  server: { version: number; policy: string | null }
): Promise<PolicyOutcome> {
  const seen = account.policyVersion ?? 0;
  if (!server.policy) return seen > 0 ? { kind: 'missing' } : { kind: 'none' };

  let policy: AccountPolicy;
  try {
    policy = await verifyPolicy(server.policy, account.publicKey, account.fingerprint);
  } catch {
    return { kind: 'invalid' };
  }
  // The version the server reports must match the signed one.
  if (policy.version !== server.version) return { kind: 'invalid' };
  if (policy.version < seen) return { kind: 'rollback' };
  if (policy.version === seen) return { kind: 'unchanged' };

  const patch: Partial<Account> = {
    policyVersion: policy.version,
    policyStrict: policy.strict,
  };
  if (policy.strict) {
    // Strict mode needs signing, otherwise this device's own saves would be blocked.
    patch.strictSigning = true;
    patch.signEntries = true;
  } else if (account.policyStrict === true) {
    // The policy was lifted by its owner; only undo what a policy turned on.
    patch.strictSigning = false;
  }
  return { kind: 'applied', strict: policy.strict, patch };
}

let inflight: Promise<PolicyOutcome | null> | null = null;

/**
 * Fetch, verify and apply the account policy for the current session. Network
 * or server errors keep the local settings and resolve to null.
 */
export function syncAccountPolicy(): Promise<PolicyOutcome | null> {
  const run = (async (): Promise<PolicyOutcome | null> => {
    const fp = session.fingerprint;
    const api = session.api;
    if (!fp || !api) return null;
    try {
      const account = await getAccount(fp);
      if (!account) return null;
      const outcome = await evaluatePolicy(account, await api.getPolicy());
      if (outcome.kind === 'applied') {
        // Merge into a fresh copy so a concurrent settings change is not lost.
        const fresh = (await getAccount(fp)) ?? account;
        await saveAccount({ ...fresh, ...outcome.patch });
      }
      return outcome;
    } catch {
      return null;
    }
  })();
  inflight = run;
  return run;
}

/**
 * Wait (briefly) for the policy sync started after login, so an entry opened
 * right away is checked against the latest policy.
 */
export async function awaitPolicySync(timeoutMs = 3000): Promise<void> {
  if (!inflight) return;
  await Promise.race([inflight, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
}

/**
 * Sign and upload a new policy. The version is one above the highest version
 * this device has seen or the server holds; a concurrent update is retried
 * once. Returns the published version.
 */
export async function publishPolicy(
  account: Account,
  key: PrivateKey,
  strict: boolean
): Promise<number> {
  const api = session.api;
  if (!api) throw new Error('Not logged in');
  for (let attempt = 0; ; attempt++) {
    const server = await api.getPolicy();
    const version = Math.max(account.policyVersion ?? 0, server.version) + 1;
    const signed = await signPolicy(key, account.fingerprint, version, strict);
    try {
      await api.putPolicy(version, signed);
      return version;
    } catch (e) {
      if (e instanceof PolicyConflictError && attempt === 0) continue;
      throw e;
    }
  }
}
