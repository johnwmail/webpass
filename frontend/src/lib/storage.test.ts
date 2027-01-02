import { describe, it, expect, beforeEach } from 'vitest';
import type { Account } from '../types';
import { session } from './session';
import { saveAccount, getAccount, getPublicKey, getStoredPrivateKey } from './storage';

describe('In-memory Account store (no persistent client storage)', () => {
  const mockAccount: Account = {
    fingerprint: 'abc123',
    email: 'user@example.com',
    privateKey: '-----BEGIN PGP PRIVATE KEY BLOCK-----\ntest\n-----END PGP PRIVATE KEY BLOCK-----',
    publicKey: '-----BEGIN PGP PUBLIC KEY BLOCK-----\ntest\n-----END PGP PUBLIC KEY BLOCK-----',
    label: 'Test Account',
  };

  beforeEach(() => {
    session.clear();
  });

  it('saves and retrieves an account in memory', async () => {
    await saveAccount(mockAccount);
    expect(await getAccount('abc123')).toEqual(mockAccount);
  });

  it('returns null for non-existent account', async () => {
    expect(await getAccount('nonexistent')).toBeNull();
  });

  it('updates an existing account in memory', async () => {
    await saveAccount(mockAccount);
    await saveAccount({ ...mockAccount, label: 'Updated' });
    expect((await getAccount('abc123'))?.label).toBe('Updated');
  });

  it('reads public and private keys of the active account only', async () => {
    await saveAccount(mockAccount);
    expect(await getPublicKey('abc123')).toBe(mockAccount.publicKey);
    expect(await getStoredPrivateKey('abc123')).toBe(mockAccount.privateKey);
    expect(await getPublicKey('other')).toBeNull();
    expect(await getStoredPrivateKey('other')).toBeNull();
  });
});
