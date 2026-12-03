import { getPrivateKeyInfo } from './crypto';

/**
 * Client-encrypted PGP key transfer envelope (protocol v2).
 *
 * The private key is already protected by the PGP passphrase; this module adds
 * an outer layer. Its key is derived from TWO secrets:
 *   - the pairing code the user types on both devices (low entropy), and
 *   - a random link secret carried in the URL fragment of the transfer link
 *     (high entropy; browsers never send fragments to servers).
 * so a server operator (or anyone who copies the ciphertext) cannot brute-force
 * the pairing code offline. PBKDF2 output is split with HKDF into separate
 * encryption and proof keys. Neither secret, nor the PGP passphrase, is ever
 * sent to the server.
 *
 * A third secret, the approval secret, stays on the source device; only its
 * SHA-256 is uploaded, and approve/deny must present it.
 */
export interface KeyTransferEnvelope {
  version: 2;
  kdf: 'pbkdf2-sha256';
  iterations: number;
  salt: string;
  nonce: string;
  ciphertext: string;
  fingerprint: string;
}

export const KEY_TRANSFER_VERSION = 2;
export const KEY_TRANSFER_KDF = 'pbkdf2-sha256';
export const KEY_TRANSFER_ITERATIONS = 600000;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const LINK_SECRET_BYTES = 16;
const APPROVAL_SECRET_BYTES = 32;
const LINK_SECRET_RE = /^[A-Za-z0-9_-]{22}$/;

const INFO_ENCRYPT = 'webpass-key-transfer-v2 encrypt';
const INFO_PROOF = 'webpass-key-transfer-v2 proof';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Random link secret (22 URL-safe chars) placed in the link's URL fragment. */
export function generateLinkSecret(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(LINK_SECRET_BYTES)));
}

/** Random approval secret; never leaves the source device (only its hash does). */
export function generateApprovalSecret(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(APPROVAL_SECRET_BYTES)));
}

/** Base64 SHA-256 of the approval secret, as uploaded when creating a transfer. */
export async function hashApprovalSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return toBase64(new Uint8Array(digest));
}

function additionalData(fingerprint: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`webpass-key-transfer-v2:${fingerprint}`);
}

function assertLinkSecret(linkSecret: string): void {
  if (!LINK_SECRET_RE.test(linkSecret)) throw new Error('Invalid transfer link');
}

interface TransferKeys {
  encryption: CryptoKey;
  proof: CryptoKey;
}

/**
 * PBKDF2(pairing code + link secret) -> HKDF -> independent AES-GCM and HMAC
 * keys, so the proof key is never the encryption key.
 */
async function deriveKeys(
  pairingCode: string,
  linkSecret: string,
  salt: Uint8Array,
  iterations: number
): Promise<TransferKeys> {
  assertLinkSecret(linkSecret);
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`${pairingCode}\u0000${linkSecret}`),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const master = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt.buffer as ArrayBuffer, iterations, hash: 'SHA-256' },
    material,
    256
  );
  const hkdf = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  const derive = (info: string) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: salt.buffer as ArrayBuffer,
    info: new TextEncoder().encode(info),
  });
  const encryption = await crypto.subtle.deriveKey(
    derive(INFO_ENCRYPT),
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  const proof = await crypto.subtle.deriveKey(
    derive(INFO_PROOF),
    hkdf,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign']
  );
  return { encryption, proof };
}

/** Encrypt the armored, passphrase-protected private key. */
export async function encryptKeyTransfer(
  privateKeyArmored: string,
  pairingCode: string,
  linkSecret: string,
  fingerprint: string
): Promise<KeyTransferEnvelope> {
  if (!pairingCode) throw new Error('Pairing code is required');
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const keys = await deriveKeys(pairingCode, linkSecret, salt, KEY_TRANSFER_ITERATIONS);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce.buffer as ArrayBuffer, additionalData: additionalData(fingerprint) },
    keys.encryption,
    new TextEncoder().encode(privateKeyArmored)
  );
  return {
    version: KEY_TRANSFER_VERSION,
    kdf: KEY_TRANSFER_KDF,
    iterations: KEY_TRANSFER_ITERATIONS,
    salt: toBase64(salt),
    nonce: toBase64(nonce),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
    fingerprint,
  };
}

/** Decrypt the envelope and verify that the key belongs to the expected account. */
export async function decryptKeyTransfer(
  envelope: KeyTransferEnvelope,
  pairingCode: string,
  linkSecret: string,
  fingerprint: string
): Promise<string> {
  if (envelope.version !== KEY_TRANSFER_VERSION) {
    throw new Error('Unsupported transfer envelope version. Update both devices and create a new link.');
  }
  if (envelope.kdf !== KEY_TRANSFER_KDF) {
    throw new Error('Unsupported transfer encryption');
  }
  if (envelope.iterations < KEY_TRANSFER_ITERATIONS) {
    throw new Error('Transfer encryption parameters are too weak');
  }
  if (envelope.fingerprint !== fingerprint) {
    throw new Error('Transfer does not belong to this account');
  }

  const salt = fromBase64(envelope.salt);
  const nonce = fromBase64(envelope.nonce);
  const ciphertext = fromBase64(envelope.ciphertext);
  if (salt.length !== SALT_BYTES || nonce.length !== NONCE_BYTES || ciphertext.length === 0) {
    throw new Error('Invalid transfer envelope');
  }

  const keys = await deriveKeys(pairingCode, linkSecret, salt, envelope.iterations);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce.buffer as ArrayBuffer, additionalData: additionalData(fingerprint) },
    keys.encryption,
    ciphertext.buffer as ArrayBuffer
  );
  const armoredPrivateKey = new TextDecoder().decode(plaintext);

  const info = await getPrivateKeyInfo(armoredPrivateKey);
  if (info.fingerprint !== fingerprint) {
    throw new Error('Restored key does not match this account');
  }
  return armoredPrivateKey;
}

/** Public key + fingerprint for an imported private key (no decryption). */
export async function inspectPrivateKey(
  armoredPrivateKey: string
): Promise<{ fingerprint: string; publicKey: string }> {
  return getPrivateKeyInfo(armoredPrivateKey);
}

/**
 * Compute the pairing proof (HMAC with the dedicated proof key). The target
 * device sends it with the approval request; the source device verifies it
 * locally with the same pairing code and link secret. The server only relays
 * the proof and never learns either secret.
 */
export async function computePairingProof(
  pairingCode: string,
  linkSecret: string,
  saltBase64: string,
  challenge: string,
  fingerprint: string
): Promise<string> {
  const salt = fromBase64(saltBase64);
  if (salt.length !== SALT_BYTES) throw new Error('Invalid pairing salt');
  const keys = await deriveKeys(pairingCode, linkSecret, salt, KEY_TRANSFER_ITERATIONS);
  const signature = await crypto.subtle.sign(
    'HMAC',
    keys.proof,
    new TextEncoder().encode(`${challenge}:${fingerprint}`)
  );
  return toBase64(new Uint8Array(signature));
}

/** Pairing code minimum; it is combined with the high-entropy link secret. */
export const MIN_PAIRING_CODE_LENGTH = 8;

export interface TransferLink {
  apiUrl: string;
  fingerprint: string;
  token: string;
  /** Random link secret from the URL fragment (never sent to the server). */
  secret: string;
}

const FINGERPRINT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TRANSFER_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Normalize the server URL from a transfer link. Only absolute https URLs
 * (or http to this page's origin / loopback) without credentials are
 * accepted; query and fragment are dropped.
 */
export function normalizeTransferApiUrl(raw: string, pageOrigin: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (u.protocol !== 'https:') {
    if (u.protocol !== 'http:') return null;
    if (u.origin !== pageOrigin && !LOOPBACK_HOSTS.has(u.hostname)) return null;
  }
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

/** Parse `#/transfer?api=...&fp=...&t=...&k=...`; returns null if anything is malformed. */
export function parseTransferHash(hash: string, pageOrigin: string): TransferLink | null {
  if (!hash.startsWith('#/transfer')) return null;
  const queryIndex = hash.indexOf('?');
  const params = new URLSearchParams(queryIndex >= 0 ? hash.slice(queryIndex + 1) : '');
  const fingerprint = params.get('fp') || '';
  const token = params.get('t') || '';
  const secret = params.get('k') || '';
  const apiUrl = normalizeTransferApiUrl(params.get('api') || '', pageOrigin);
  if (!apiUrl || !FINGERPRINT_RE.test(fingerprint) || fingerprint.includes('..')) return null;
  if (!TRANSFER_TOKEN_RE.test(token) || !LINK_SECRET_RE.test(secret)) return null;
  return { apiUrl, fingerprint, token, secret };
}
