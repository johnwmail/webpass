import { describe, it, expect, beforeAll, vi } from 'vitest';
import {
  generateKeyPair,
  decryptPrivateKey,
  encryptBinary,
  decryptBinaryVerified,
} from './crypto';

// The import flow extracts files from a tar.gz; feed it entries directly so the
// test only exercises the re-encryption/signing step.
const state = vi.hoisted(() => ({
  entries: [] as { path: string; content: Uint8Array }[],
}));

vi.mock('./tar', () => ({
  extractTarGz: async () => state.entries,
}));

import { processImport } from './import';

const archive = () => new File([new Uint8Array([0x1f, 0x8b])], 'store.tar.gz');

const decodeBase64 = (b64: string): Uint8Array =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

describe('processImport signing', () => {
  let kp: { publicKey: string; privateKey: string; fingerprint: string };
  let key: Awaited<ReturnType<typeof decryptPrivateKey>>;

  beforeAll(async () => {
    kp = await generateKeyPair('import-pass');
    key = await decryptPrivateKey(kp.privateKey, 'import-pass');
  }, 60000);

  it('re-signs imported entries when a signing key is given', async () => {
    const plaintext = 'hunter2\nsome notes';
    // The source entry is unsigned (a legacy vault).
    state.entries = [{ path: 'demo/legacy', content: await encryptBinary(plaintext, kp.publicKey) }];

    const entries = await processImport(archive(), key, kp.publicKey, undefined, key);
    expect(entries).toHaveLength(1);
    expect(entries[0].path).toBe('demo/legacy');

    const result = await decryptBinaryVerified(decodeBase64(entries[0].content), key, kp.publicKey);
    expect(result).toEqual({ text: plaintext, signature: 'valid' });
  });

  it('keeps imported entries unsigned when signing is off', async () => {
    state.entries = [{ path: 'demo/legacy', content: await encryptBinary('hunter2', kp.publicKey) }];

    const entries = await processImport(archive(), key, kp.publicKey);
    const result = await decryptBinaryVerified(decodeBase64(entries[0].content), key, kp.publicKey);

    expect(result.signature).toBe('unsigned');
    expect(result.text).toBe('hunter2');
  });
});
