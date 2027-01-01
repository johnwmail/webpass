import { describe, it, expect } from 'vitest';
import {
  generateDek,
  wrapDekWithPassword,
  unwrapDekWithPassword,
  sealBytes,
  openSealedBytes,
  isSealedBytes,
  sealString,
  openString,
  isSealedString,
} from './vault';
import { decryptBinaryVerified, encryptBinary, generateKeyPair, decryptPrivateKey } from './crypto';

describe('LUKS-like master key (DEK)', () => {
  it('wraps and unwraps a random DEK with the login password', async () => {
    const dek = generateDek();
    expect(dek.length).toBe(32);
    const wrapped = await wrapDekWithPassword(dek, 'login-password-123');
    const parsed = JSON.parse(wrapped);
    expect(parsed.v).toBe(1);
    expect(parsed.kdf).toBe('pbkdf2-sha256');
    expect(await unwrapDekWithPassword(wrapped, 'login-password-123')).toEqual(dek);
  }, 30000);

  it('rejects a wrong login password', async () => {
    const dek = generateDek();
    const wrapped = await wrapDekWithPassword(dek, 'right-password-123');
    await expect(unwrapDekWithPassword(wrapped, 'wrong-password-123')).rejects.toThrow(
      /wrong login password/i
    );
  }, 30000);

  it('seals and opens bytes with the DEK and rejects tampering', async () => {
    const dek = generateDek();
    const data = new TextEncoder().encode('secret entry payload');
    const sealed = await sealBytes(data, dek);
    expect(isSealedBytes(sealed)).toBe(true);
    expect(await openSealedBytes(sealed, dek)).toEqual(data);

    const tampered = sealed.slice();
    tampered[tampered.length - 1] ^= 0xff;
    await expect(openSealedBytes(tampered, dek)).rejects.toThrow();

    const otherDek = generateDek();
    await expect(openSealedBytes(sealed, otherDek)).rejects.toThrow();
  });

  it('seals and opens strings, passing legacy values through', async () => {
    const dek = generateDek();
    const sealed = await sealString('hello', dek);
    expect(isSealedString(sealed)).toBe(true);
    expect(await openString(sealed, dek)).toBe('hello');
    expect(await openString('legacy-plaintext', dek)).toBe('legacy-plaintext');
  });

  it('double-protects the PGP private key: DEK seal + PGP passphrase', async () => {
    const kp = await generateKeyPair('pgp-passphrase-123', 'vault@example.com');
    const dek = generateDek();
    const sealedKey = await sealString(kp.privateKey, dek);
    expect(isSealedString(sealedKey)).toBe(true);
    // An attacker with the DB blob but the wrong DEK password cannot get the key.
    const wrongDek = generateDek();
    await expect(openString(sealedKey, wrongDek)).rejects.toThrow();
    // With the DEK the blob is still a PGP-passphrase-protected private key.
    const innerArmored = await openString(sealedKey, dek);
    const key = await decryptPrivateKey(innerArmored, 'pgp-passphrase-123');
    const pgp = await encryptBinary('hunter2', kp.publicKey, key);
    const opened = await decryptBinaryVerified(pgp, key, kp.publicKey);
    expect(opened).toEqual({ text: 'hunter2', signature: 'valid' });
  }, 60000);
});
