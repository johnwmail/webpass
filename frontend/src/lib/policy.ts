import { session } from './session';
import { sealEntryString, openEntryString } from './entryCrypto';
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
  | { kind: 'missing' }
  /** The policy could not be fetched/verified (network or server error). */
  | { kind: 'unverified'; hadPolicy: boolean };

/** Whether an outcome means the server's policy may have been tampered with. */
export function isPolicyWarning(o: PolicyOutcome): boolean {
  return (
    o.kind === 'invalid' ||
    o.kind === 'rollback' ||
    o.kind === 'missing' ||
    (o.kind === 'unverified' && o.hadPolicy)
  );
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
  if (policy.version === seen) {
    // The signed policy is authoritative. If a server-side settings record
    // was tampered with (e.g. strict mode turned off while policy_strict is
    // still true), re-apply the policy rather than trusting the mirror.
    if (policy.strict) {
      if (account.policyStrict === true && account.strictSigning && account.signEntries) {
        return { kind: 'unchanged' };
      }
      return {
        kind: 'applied',
        strict: true,
        patch: {
          policyVersion: policy.version,
          policyStrict: true,
          strictSigning: true,
          signEntries: true,
        },
      };
    }
    if (account.policyStrict === true) {
      return {
        kind: 'applied',
        strict: false,
        patch: {
          policyVersion: policy.version,
          policyStrict: false,
          strictSigning: false,
        },
      };
    }
    return { kind: 'unchanged' };
  }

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
let inflightFingerprint = '';
let lastFingerprint = '';
let lastAttemptAt = 0;
let lastSuccessAt = 0;

/** Re-check this often while the app stays open (also on tab focus). */
const POLICY_REFRESH_MS = 5 * 60_000;
/** Retry a failed fetch this often (entry opens trigger the retry). */
const POLICY_RETRY_MS = 30_000;

/**
 * Fetch, verify and apply the account policy for the current session.
 *
 * Calls are throttled: a successful check is reused for a few minutes, and a
 * failed one is retried at most every 30 seconds. Network or server errors
 * resolve to `unverified` and keep the local settings; when this device has
 * seen a policy before, that outcome is reported as a warning.
 */
export function syncAccountPolicy(): Promise<PolicyOutcome | null> {
  const fp = session.fingerprint;
  const api = session.api;
  if (!fp || !api) return Promise.resolve(null);

  if (fp !== lastFingerprint) {
    // A different account: never reuse another account's throttle state.
    lastFingerprint = fp;
    lastAttemptAt = 0;
    lastSuccessAt = 0;
  }

  if (inflight && inflightFingerprint === fp) return inflight;

  const now = Date.now();
  if (lastSuccessAt > 0 && now - lastSuccessAt < POLICY_REFRESH_MS) return Promise.resolve(null);
  if (lastAttemptAt > 0 && now - lastAttemptAt < POLICY_RETRY_MS) return Promise.resolve(null);
  lastAttemptAt = now;

  const run = (async (): Promise<PolicyOutcome | null> => {
    let account: Account | null = null;
    try {
      account = await getAccount(fp);
      if (!account) return null;
      const server = await api.getPolicy();
      const policy = server.policy ? await openEntryString(server.policy) : null;
      const outcome = await evaluatePolicy(account, { version: server.version, policy });
      if (outcome.kind === 'applied') {
        // Merge into a fresh copy so a concurrent settings change is not lost,
        // and never move policyVersion backwards if another tab published.
        const fresh = (await getAccount(fp)) ?? account;
        const patchedVersion = outcome.patch.policyVersion ?? 0;
        if (patchedVersion > (fresh.policyVersion ?? 0)) {
          await saveAccount({ ...fresh, ...outcome.patch });
        }
      }
      if (session.fingerprint === fp) lastSuccessAt = Date.now();
      return outcome;
    } catch {
      return { kind: 'unverified', hadPolicy: (account?.policyVersion ?? 0) > 0 };
    }
  })();

  inflightFingerprint = fp;
  inflight = run.finally(() => {
    if (inflightFingerprint === fp) inflight = null;
  });
  return run;
}

/**
 * Make sure an entry is checked against a recent policy before it is opened.
 * Starts a throttled sync if the last one is stale or failed, and waits (up to
 * `timeoutMs`) for it so a slow server cannot delay the UI indefinitely.
 */
export async function awaitPolicySync(timeoutMs = 3000): Promise<void> {
  const fp = session.fingerprint;
  const current = inflight && inflightFingerprint === fp ? inflight : null;
  const pending = current ?? syncAccountPolicy();
  if (!pending) return;
  await Promise.race([pending, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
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
      await api.putPolicy(version, await sealEntryString(signed));
      return version;
    } catch (e) {
      if (e instanceof PolicyConflictError && attempt === 0) continue;
      throw e;
    }
  }
}
