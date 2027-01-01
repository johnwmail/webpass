/**
 * LUKS-like client-side master-key layer.
 *
 * A random 256-bit account Data Encryption Key (DEK) is generated in the
 * browser. The DEK is wrapped with a key derived from the login password
 * (PBKDF2-SHA256 600k -> AES-256-GCM) and stored on the server as
 * `wrapped_dek`. The DEK seals the sensitive database blobs client-side:
 *
 *   - entry blobs: DEK(AES-256-GCM) around the existing PGP message
 *   - the PGP private key: DEK(AES-256-GCM) around the armored
 *     PGP-passphrase-protected key
 *   - git PAT / SSH key blobs: DEK(AES-256-GCM) around the PGP message
 *
 * Reading entries therefore needs the login password (to unwrap the DEK) and
 * the PGP passphrase (to decrypt the PGP private key and inner PGP message).
 * The server never sees the DEK, the login password is only used for auth, and
 * legacy/API clients without a DEK continue to work with plain PGP blobs.
 */

import {
  deriveKey,
  generateSalt,
  aesGcmEncrypt,
  aesGcmDecrypt,
  arrayBufferToBase64,
  base64ToArrayBuffer,
} from './crypto';

export const WRAPPED_DEK_VERSION = 1;
export const WRAPPED_DEK_KDF = 'pbkdf2-sha256';
export const WRAPPED_DEK_ITERATIONS = 600000;

const BLOB_MAGIC = new Uint8Array([0x57, 0x50, 0x44, 0x31]); // "WPD1"
const STRING_PREFIX = 'WPD1:';
const AAD = new TextEncoder().encode('webpass-dek-v1');

export interface WrappedDekBlob {
  v: number;
  kdf: string;
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function generateDek(): Uint8Array {
  const dek = new Uint8Array(32);
  crypto.getRandomValues(dek);
  return dek;
}

async function importDekKey(dek: Uint8Array): Promise<CryptoKey> {
  if (dek.length !== 32) throw new Error('Invalid data encryption key');
  return crypto.subtle.importKey('raw', dek.buffer as ArrayBuffer, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/** Seal bytes with the account DEK: magic "WPD1" || 12-byte IV || ciphertext. */
export async function sealBytes(data: Uint8Array, dek: Uint8Array): Promise<Uint8Array> {
  const key = await importDekKey(dek);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer, additionalData: AAD.buffer as ArrayBuffer },
    key,
    data.buffer as ArrayBuffer
  );
  return concatBytes(BLOB_MAGIC, iv, new Uint8Array(ciphertext));
}

export function isSealedBytes(data: Uint8Array): boolean {
  return (
    data.length >= BLOB_MAGIC.length + 12 + 16 &&
    BLOB_MAGIC.every((b, i) => data[i] === b)
  );
}

/** Open a DEK-sealed blob. Unsealed (legacy) blobs are returned unchanged by callers. */
export async function openSealedBytes(payload: Uint8Array, dek: Uint8Array): Promise<Uint8Array> {
  if (!isSealedBytes(payload)) throw new Error('Not a sealed blob');
  const key = await importDekKey(dek);
  const iv = payload.slice(BLOB_MAGIC.length, BLOB_MAGIC.length + 12);
  const ciphertext = payload.slice(BLOB_MAGIC.length + 12);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer, additionalData: AAD.buffer as ArrayBuffer },
    key,
    ciphertext.buffer as ArrayBuffer
  );
  return new Uint8Array(plain);
}

/** Seal a UTF-8 string into a server-safe `WPD1:<base64>` string. */
export async function sealString(text: string, dek: Uint8Array): Promise<string> {
  const sealed = await sealBytes(new TextEncoder().encode(text), dek);
  return STRING_PREFIX + arrayBufferToBase64(sealed);
}

export function isSealedString(value: string): boolean {
  return typeof value === 'string' && value.startsWith(STRING_PREFIX);
}

/** Open a `WPD1:` string; legacy plain values are returned unchanged. */
export async function openString(value: string, dek: Uint8Array): Promise<string> {
  if (!isSealedString(value)) return value;
  const bytes = base64ToArrayBuffer(value.slice(STRING_PREFIX.length));
  const plain = await openSealedBytes(bytes, dek);
  return new TextDecoder().decode(plain);
}

export async function wrapDekWithPassword(dek: Uint8Array, password: string): Promise<string> {
  const salt = generateSalt();
  const key = await deriveKey(password, salt, WRAPPED_DEK_ITERATIONS);
  const { ciphertext, iv } = await aesGcmEncrypt(arrayBufferToBase64(dek), key);
  const blob: WrappedDekBlob = {
    v: WRAPPED_DEK_VERSION,
    kdf: WRAPPED_DEK_KDF,
    iterations: WRAPPED_DEK_ITERATIONS,
    salt: arrayBufferToBase64(salt),
    iv: arrayBufferToBase64(iv),
    ciphertext: arrayBufferToBase64(ciphertext),
  };
  return JSON.stringify(blob);
}

export async function unwrapDekWithPassword(wrapped: string, password: string): Promise<Uint8Array> {
  let blob: WrappedDekBlob;
  try {
    blob = JSON.parse(wrapped);
  } catch {
    throw new Error('Invalid wrapped key data');
  }
  if (
    !blob ||
    blob.v !== WRAPPED_DEK_VERSION ||
    blob.kdf !== WRAPPED_DEK_KDF ||
    !Number.isFinite(blob.iterations) ||
    blob.iterations < 100000 ||
    blob.iterations > 10_000_000
  ) {
    throw new Error('Unsupported wrapped key data');
  }
  const salt = base64ToArrayBuffer(blob.salt);
  const iv = base64ToArrayBuffer(blob.iv);
  const ciphertext = base64ToArrayBuffer(blob.ciphertext);
  const key = await deriveKey(password, salt, blob.iterations);
  let b64: string;
  try {
    b64 = await aesGcmDecrypt(ciphertext, iv, key);
  } catch {
    throw new Error('Wrong login password');
  }
  const dek = base64ToArrayBuffer(b64);
  if (dek.length !== 32) throw new Error('Invalid data encryption key');
  return dek;
}
