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

  it('double-protects an entry: DEK seal + PGP message + PGP passphrase', async () => {
    const kp = await generateKeyPair('pgp-passphrase-123', 'vault@example.com');
    const key = await decryptPrivateKey(kp.privateKey, 'pgp-passphrase-123');
    const { sig, text } = { sig: 'valid' as const, text: 'hunter2' };
    const pgp = await encryptBinary(text, kp.publicKey, key);
    const dek = generateDek();
    const sealed = await sealBytes(pgp, dek);
    expect(isSealedBytes(sealed)).toBe(true);
    const inner = await openSealedBytes(sealed, dek);
    const opened = await decryptBinaryVerified(inner, key, kp.publicKey);
    expect(opened).toEqual({ text, signature: sig });
  }, 60000);
});
