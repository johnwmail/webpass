import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPair, decryptPrivateKey, signCleartext } from './crypto';
import {
  signPolicy,
  verifyPolicy,
  evaluatePolicy,
  isPolicyWarning,
  InvalidPolicyError,
} from './policy';
import type { Account } from '../types';

describe('account policy', () => {
  let kp: { publicKey: string; privateKey: string; fingerprint: string };
  let key: Awaited<ReturnType<typeof decryptPrivateKey>>;
  let other: { publicKey: string; privateKey: string; fingerprint: string };
  let otherKey: Awaited<ReturnType<typeof decryptPrivateKey>>;

  const account = (extra: Partial<Account> = {}): Account => ({
    fingerprint: kp.fingerprint,
    email: 'policy@example.com',
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    ...extra,
  });

  beforeAll(async () => {
    kp = await generateKeyPair('policy-pass');
    key = await decryptPrivateKey(kp.privateKey, 'policy-pass');
    other = await generateKeyPair('other-pass');
    otherKey = await decryptPrivateKey(other.privateKey, 'other-pass');
  }, 60000);

  describe('signPolicy / verifyPolicy', () => {
    it('round-trips a signed policy', async () => {
      const signed = await signPolicy(key, kp.fingerprint, 3, true);
      expect(await verifyPolicy(signed, kp.publicKey, kp.fingerprint)).toEqual({
        version: 3,
        strict: true,
      });
    });

    it('rejects a policy signed by a different key', async () => {
      const forged = await signPolicy(otherKey, kp.fingerprint, 1, false);
      await expect(verifyPolicy(forged, kp.publicKey, kp.fingerprint)).rejects.toBeInstanceOf(
        InvalidPolicyError
      );
    });

    it('rejects a policy replayed from another account', async () => {
      // Genuinely signed by this key, but bound to a different fingerprint.
      const signed = await signPolicy(key, 'some-other-account', 1, true);
      await expect(verifyPolicy(signed, kp.publicKey, kp.fingerprint)).rejects.toThrow(
        /another account/
      );
    });

    it('rejects tampered text', async () => {
      const signed = await signPolicy(key, kp.fingerprint, 2, true);
      const tampered = signed.replace('"strict":true', '"strict":false');
      expect(tampered).not.toBe(signed);
      await expect(verifyPolicy(tampered, kp.publicKey, kp.fingerprint)).rejects.toBeInstanceOf(
        InvalidPolicyError
      );
    });

    it('rejects garbage and unsigned text', async () => {
      await expect(verifyPolicy('not a policy', kp.publicKey, kp.fingerprint)).rejects.toBeInstanceOf(
        InvalidPolicyError
      );
    });

    it('rejects a signed document that is not a policy', async () => {
      const wrongType = await signCleartext(
        JSON.stringify({ type: 'something-else', fingerprint: kp.fingerprint, version: 1, strict: true }),
        key
      );
      await expect(verifyPolicy(wrongType, kp.publicKey, kp.fingerprint)).rejects.toThrow(/document type/);

      const badVersion = await signCleartext(
        JSON.stringify({ type: 'webpass-account-policy', fingerprint: kp.fingerprint, version: 0, strict: true }),
        key
      );
      await expect(verifyPolicy(badVersion, kp.publicKey, kp.fingerprint)).rejects.toThrow(/version/);

      const badStrict = await signCleartext(
        JSON.stringify({ type: 'webpass-account-policy', fingerprint: kp.fingerprint, version: 1, strict: 'yes' }),
        key
      );
      await expect(verifyPolicy(badStrict, kp.publicKey, kp.fingerprint)).rejects.toThrow(/strict/);
    });
  });

  describe('evaluatePolicy', () => {
    it('does nothing when there is no policy and none was seen', async () => {
      expect(await evaluatePolicy(account(), { version: 0, policy: null })).toEqual({ kind: 'none' });
    });

    it('applies a newer strict policy: strict and signing on, version recorded', async () => {
      const signed = await signPolicy(key, kp.fingerprint, 1, true);
      const out = await evaluatePolicy(account(), { version: 1, policy: signed });
      expect(out).toEqual({
        kind: 'applied',
        strict: true,
        patch: { policyVersion: 1, policyStrict: true, strictSigning: true, signEntries: true },
      });
      expect(isPolicyWarning(out)).toBe(false);
    });

    it('treats the version already applied as unchanged', async () => {
      const signed = await signPolicy(key, kp.fingerprint, 2, true);
      const out = await evaluatePolicy(
        account({ policyVersion: 2, policyStrict: true, strictSigning: true, signEntries: true }),
        { version: 2, policy: signed }
      );
      expect(out).toEqual({ kind: 'unchanged' });
    });

    it('re-applies strict mode if the server-side settings mirror was tampered with', async () => {
      const signed = await signPolicy(key, kp.fingerprint, 2, true);
      const out = await evaluatePolicy(
        account({ policyVersion: 2, policyStrict: true, strictSigning: false, signEntries: false }),
        { version: 2, policy: signed }
      );
      expect(out).toEqual({
        kind: 'applied',
        strict: true,
        patch: { policyVersion: 2, policyStrict: true, strictSigning: true, signEntries: true },
      });
    });

    it('lifts only what a policy turned on when a newer non-strict policy arrives', async () => {
      const signed = await signPolicy(key, kp.fingerprint, 3, false);
      const out = await evaluatePolicy(
        account({ policyVersion: 2, policyStrict: true, strictSigning: true, signEntries: true }),
        { version: 3, policy: signed }
      );
      expect(out).toEqual({
        kind: 'applied',
        strict: false,
        patch: { policyVersion: 3, policyStrict: false, strictSigning: false },
      });
    });

    it('does not clear a local strict choice that no policy set', async () => {
      const signed = await signPolicy(key, kp.fingerprint, 1, false);
      const out = await evaluatePolicy(account({ strictSigning: true }), { version: 1, policy: signed });
      expect(out).toEqual({
        kind: 'applied',
        strict: false,
        patch: { policyVersion: 1, policyStrict: false },
      });
    });

    it('refuses a rollback to an older signed policy', async () => {
      const old = await signPolicy(key, kp.fingerprint, 1, false);
      const out = await evaluatePolicy(account({ policyVersion: 2, policyStrict: true }), {
        version: 1,
        policy: old,
      });
      expect(out).toEqual({ kind: 'rollback' });
      expect(isPolicyWarning(out)).toBe(true);
    });

    it('refuses an old signed policy passed off under a newer version number', async () => {
      const old = await signPolicy(key, kp.fingerprint, 1, false);
      const out = await evaluatePolicy(account({ policyVersion: 2, policyStrict: true }), {
        version: 99,
        policy: old,
      });
      expect(out).toEqual({ kind: 'invalid' });
    });

    it('ignores a forged policy', async () => {
      const forged = await signPolicy(otherKey, kp.fingerprint, 5, false);
      const out = await evaluatePolicy(account({ policyVersion: 2, policyStrict: true }), {
        version: 5,
        policy: forged,
      });
      expect(out).toEqual({ kind: 'invalid' });
      expect(isPolicyWarning(out)).toBe(true);
    });

    it('warns when the server drops a policy this device has seen', async () => {
      const out = await evaluatePolicy(account({ policyVersion: 2, policyStrict: true }), {
        version: 0,
        policy: null,
      });
      expect(out).toEqual({ kind: 'missing' });
      expect(isPolicyWarning(out)).toBe(true);
    });
  });
});
