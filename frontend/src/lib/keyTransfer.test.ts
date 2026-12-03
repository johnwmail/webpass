import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPair } from './crypto';
import {
  encryptKeyTransfer,
  decryptKeyTransfer,
  inspectPrivateKey,
  computePairingProof,
  parseTransferHash,
  generateLinkSecret,
  generateApprovalSecret,
  hashApprovalSecret,
  KEY_TRANSFER_ITERATIONS,
  MIN_PAIRING_CODE_LENGTH,
} from './keyTransfer';

describe('key transfer envelope', () => {
  let privateKey: string;
  let fingerprint: string;
  const pairingCode = 'temporary-pairing-code';
  const linkSecret = generateLinkSecret();

  beforeAll(async () => {
    const kp = await generateKeyPair('test-pgp-passphrase');
    privateKey = kp.privateKey;
    fingerprint = kp.fingerprint;
  }, 60000);

  it('round-trips the passphrase-protected private key', async () => {
    const envelope = await encryptKeyTransfer(privateKey, pairingCode, linkSecret, fingerprint);
    expect(envelope.version).toBe(2);
    expect(envelope.kdf).toBe('pbkdf2-sha256');
    expect(envelope.iterations).toBe(KEY_TRANSFER_ITERATIONS);
    expect(envelope.fingerprint).toBe(fingerprint);
    expect(envelope.ciphertext).not.toContain('BEGIN PGP');

    const restored = await decryptKeyTransfer(envelope, pairingCode, linkSecret, fingerprint);
    expect(restored).toBe(privateKey);

    const info = await inspectPrivateKey(restored);
    expect(info.fingerprint).toBe(fingerprint);
  });

  it('rejects a wrong pairing code', async () => {
    const envelope = await encryptKeyTransfer(privateKey, pairingCode, linkSecret, fingerprint);
    await expect(decryptKeyTransfer(envelope, 'wrong-code', linkSecret, fingerprint)).rejects.toThrow();
  });

  it('rejects a tampered ciphertext', async () => {
    const envelope = await encryptKeyTransfer(privateKey, pairingCode, linkSecret, fingerprint);
    const bytes = atob(envelope.ciphertext);
    const tampered = `${bytes.slice(0, -1)}${bytes.slice(-1) === 'A' ? 'B' : 'A'}`;
    await expect(
      decryptKeyTransfer({ ...envelope, ciphertext: btoa(tampered) }, pairingCode, linkSecret, fingerprint)
    ).rejects.toThrow();
  });

  it('rejects a fingerprint mismatch', async () => {
    const envelope = await encryptKeyTransfer(privateKey, pairingCode, linkSecret, fingerprint);
    await expect(decryptKeyTransfer(envelope, pairingCode, linkSecret, 'OTHERFINGERPRINT')).rejects.toThrow();
  });

  it('rejects a different fingerprint in the envelope (AAD binding)', async () => {
    const envelope = await encryptKeyTransfer(privateKey, pairingCode, linkSecret, fingerprint);
    await expect(
      decryptKeyTransfer({ ...envelope, fingerprint: 'OTHERFINGERPRINT' }, pairingCode, linkSecret, 'OTHERFINGERPRINT')
    ).rejects.toThrow();
  });

  it('needs the link secret as well as the pairing code', async () => {
    const envelope = await encryptKeyTransfer(privateKey, pairingCode, linkSecret, fingerprint);
    await expect(
      decryptKeyTransfer(envelope, pairingCode, generateLinkSecret(), fingerprint)
    ).rejects.toThrow();
    await expect(decryptKeyTransfer(envelope, pairingCode, 'short', fingerprint)).rejects.toThrow(/link/i);
  });

  it('rejects legacy v1 envelopes', async () => {
    const envelope = await encryptKeyTransfer(privateKey, pairingCode, linkSecret, fingerprint);
    await expect(
      decryptKeyTransfer({ ...envelope, version: 1 } as unknown as typeof envelope, pairingCode, linkSecret, fingerprint)
    ).rejects.toThrow(/version/i);
  });

  it('rejects weak KDF parameters', async () => {
    const envelope = await encryptKeyTransfer(privateKey, pairingCode, linkSecret, fingerprint);
    await expect(
      decryptKeyTransfer({ ...envelope, iterations: 1000 }, pairingCode, linkSecret, fingerprint)
    ).rejects.toThrow();
  });
});

describe('pairing proof', () => {
  it('is deterministic and depends on every input', async () => {
    const kp = await generateKeyPair('test-pgp-passphrase');
    const secret = generateLinkSecret();
    const envelope = await encryptKeyTransfer(kp.privateKey, 'pairing-code', secret, kp.fingerprint);
    const proof = (code: string, sec: string, challenge: string) =>
      computePairingProof(code, sec, envelope.salt, challenge, kp.fingerprint);

    const first = await proof('pairing-code', secret, 'challenge-1');
    expect(first).toBe(await proof('pairing-code', secret, 'challenge-1'));
    expect(first).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(atob(first).length).toBe(32);

    expect(await proof('other-code', secret, 'challenge-1')).not.toBe(first);
    expect(await proof('pairing-code', generateLinkSecret(), 'challenge-1')).not.toBe(first);
    expect(await proof('pairing-code', secret, 'challenge-2')).not.toBe(first);
  }, 60000);

  it('uses a key that is independent of the encryption key', async () => {
    // The proof must not be usable to decrypt: it is an HMAC under a
    // separate HKDF output, so it cannot equal anything in the envelope.
    const kp = await generateKeyPair('test-pgp-passphrase');
    const secret = generateLinkSecret();
    const envelope = await encryptKeyTransfer(kp.privateKey, 'pairing-code', secret, kp.fingerprint);
    const proof = await computePairingProof('pairing-code', secret, envelope.salt, 'c', kp.fingerprint);
    expect(envelope.ciphertext).not.toContain(proof);
  }, 60000);
});

describe('transfer secrets', () => {
  it('generates URL-safe random link and approval secrets', () => {
    const a = generateLinkSecret();
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(generateLinkSecret()).not.toBe(a);
    const b = generateApprovalSecret();
    expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateApprovalSecret()).not.toBe(b);
  });

  it('hashes the approval secret to base64 SHA-256 (matches the server)', async () => {
    // sha256("abc") = ba7816bf...15ad
    expect(await hashApprovalSecret('abc')).toBe('ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=');
  });
});

describe('transfer link parsing', () => {
  const page = 'https://pass.example.com';
  const token = 'A'.repeat(43);
  const secret = 'B'.repeat(22);
  const link = (api: string, fp = 'ABCDEF0123', t = token, k = secret) =>
    `#/transfer?api=${encodeURIComponent(api)}&fp=${encodeURIComponent(fp)}&t=${encodeURIComponent(t)}&k=${encodeURIComponent(k)}`;

  it('accepts a well-formed link and normalizes the server URL', () => {
    expect(parseTransferHash(link('https://pass.example.com/api/?x=1#y'), page)).toEqual({
      apiUrl: 'https://pass.example.com/api',
      fingerprint: 'ABCDEF0123',
      token,
      secret,
    });
  });

  it('rejects unsafe server URLs', () => {
    for (const api of [
      'javascript:alert(1)',
      'data:text/html,x',
      '/relative',
      'https://user:pw@pass.example.com',
      'http://pass.example.com', // plain http to a non-loopback host
      '',
    ]) {
      expect(parseTransferHash(link(api), page), api).toBeNull();
    }
  });

  it('allows http only for the page origin or loopback', () => {
    expect(parseTransferHash(link('http://localhost:18080'), page)?.apiUrl).toBe('http://localhost:18080');
    expect(parseTransferHash(link('http://pass.lan:8080'), 'http://pass.lan:8080')?.apiUrl).toBe('http://pass.lan:8080');
  });

  it('rejects malformed fingerprints and tokens', () => {
    expect(parseTransferHash(link(page, '../etc'), page)).toBeNull();
    expect(parseTransferHash(link(page, 'a/b'), page)).toBeNull();
    expect(parseTransferHash(link(page, 'ABC', 'short'), page)).toBeNull();
    expect(parseTransferHash('#/other', page)).toBeNull();
  });

  it('requires a well-formed link secret (v1 links without k are rejected)', () => {
    expect(parseTransferHash(link(page, 'ABC', token, ''), page)).toBeNull();
    expect(parseTransferHash(link(page, 'ABC', token, 'short'), page)).toBeNull();
    expect(parseTransferHash(link(page, 'ABC', token, 'B'.repeat(23)), page)).toBeNull();
    expect(parseTransferHash(link(page, 'ABC', token, '!'.repeat(22)), page)).toBeNull();
    const legacy = `#/transfer?api=${encodeURIComponent(page)}&fp=ABC&t=${token}`;
    expect(parseTransferHash(legacy, page)).toBeNull();
  });

  it('exposes a minimum pairing code length', () => {
    expect(MIN_PAIRING_CODE_LENGTH).toBeGreaterThanOrEqual(8);
  });
});
