import type { PrivateKey } from 'openpgp';

export type { PrivateKey };

let openpgpLoad: Promise<typeof import('openpgp')> | null = null;

async function getOpenPGP() {
  if (!openpgpLoad) {
    openpgpLoad = import('openpgp');
  }
  return openpgpLoad;
}

/**
 * Private keys are always protected with Argon2id (RFC 9580, AEAD): a memory
 * hard KDF that is far more expensive to brute-force offline than the legacy
 * iterated-and-salted S2K. Keys that still use iterated S2K can be unlocked and
 * upgraded (`upgradeKeyProtection`), but new protection is always Argon2id.
 */
async function argon2Config() {
  if (typeof WebAssembly === 'undefined') {
    throw new Error(
      'Argon2id key protection needs WebAssembly, which is disabled in this browser ' +
        '(for example Lockdown Mode). Enable WebAssembly and try again.'
    );
  }
  const openpgp = await getOpenPGP();
  return { s2kType: openpgp.enums.s2k.argon2, aeadProtect: true } as const;
}

/** Generate new ECC Curve25519 keypair, protected with the passphrase (Argon2id) */
export async function generateKeyPair(passphrase: string, email?: string): Promise<{
  publicKey: string;
  privateKey: string;
  fingerprint: string;
}> {
  const config = await argon2Config();
  const openpgp = await getOpenPGP();
  const userID = email?.trim()
    ? { name: 'WebPass User', email: email.trim().toLowerCase() }
    : { name: 'WebPass User' };
  const { privateKey, publicKey } = await openpgp.generateKey({
    type: 'ecc',
    // openpgp.js 6.3.x only exposes the legacy curve name in its public
    // types/API; v6 curve25519 key generation is not available yet upstream.
    curve: 'curve25519Legacy',
    userIDs: [userID],
    passphrase,
    format: 'armored',
    config,
  });

  const pubKeyObj = await openpgp.readKey({ armoredKey: publicKey });
  const fingerprint = pubKeyObj.getFingerprint().toUpperCase();

  return { publicKey, privateKey, fingerprint };
}

/**
 * Read the email address embedded in a PGP key's primary user ID.
 * Returns null when the key has no email (older WebPass keys).
 */
export async function getKeyEmail(keyData: string | Uint8Array): Promise<string | null> {
  const openpgp = await getOpenPGP();
  const isPrivate =
    typeof keyData === 'string'
      ? keyData.includes('BEGIN PGP PRIVATE KEY')
      : (() => {
          const text = new TextDecoder().decode(keyData.slice(0, 64));
          return text.includes('PRIVATE KEY');
        })();
  const key =
    typeof keyData === 'string'
      ? isPrivate
        ? await openpgp.readPrivateKey({ armoredKey: keyData })
        : await openpgp.readKey({ armoredKey: keyData })
      : isPrivate
        ? await openpgp.readPrivateKey({ binaryKey: keyData })
        : await openpgp.readKey({ binaryKey: keyData });
  for (const uid of key.getUserIDs()) {
    const match = uid.match(/<([^<>\s]+@[^<>\s]+)>/);
    if (match) return match[1].toLowerCase();
  }
  return null;
}

/** Read fingerprint from armored public key */
export async function getFingerprint(armoredPublicKey: string): Promise<string> {
  const openpgp = await getOpenPGP();
  const key = await openpgp.readKey({ armoredKey: armoredPublicKey });
  return key.getFingerprint().toUpperCase();
}

/**
 * Read a private key's fingerprint and public key without decrypting it.
 * Used by the device-transfer import, which must not ask for the PGP passphrase.
 */
export async function getPrivateKeyInfo(
  keyData: string | Uint8Array
): Promise<{ fingerprint: string; publicKey: string }> {
  const openpgp = await getOpenPGP();
  const key =
    typeof keyData === 'string'
      ? await openpgp.readPrivateKey({ armoredKey: keyData })
      : await openpgp.readPrivateKey({ binaryKey: keyData });
  return {
    fingerprint: key.getFingerprint().toUpperCase(),
    publicKey: key.toPublic().armor(),
  };
}

/** Decrypt private key with passphrase */
export async function decryptPrivateKey(
  keyData: string | Uint8Array,
  passphrase: string
): Promise<PrivateKey> {
  const openpgp = await getOpenPGP();
  let privateKey: PrivateKey;

  // Auto-detect format: armored text or binary
  if (typeof keyData === 'string') {
    privateKey = await openpgp.readPrivateKey({ armoredKey: keyData });
  } else if (keyData instanceof Uint8Array) {
    privateKey = await openpgp.readPrivateKey({ binaryKey: keyData });
  } else {
    throw new Error('Invalid key format: must be string (armored) or Uint8Array (binary)');
  }

  return openpgp.decryptKey({ privateKey, passphrase });
}

export type KeyProtection = 'argon2' | 'iterated' | 'unprotected';

/** How the (armored) private key is protected at rest. Does not decrypt it. */
export async function getKeyProtection(keyData: string): Promise<KeyProtection> {
  const openpgp = await getOpenPGP();
  const key = await openpgp.readPrivateKey({ armoredKey: keyData });
  if (key.isDecrypted()) return 'unprotected';
  const s2k = (key as any).keyPacket?.s2k;
  return s2k?.type === 'argon2' ? 'argon2' : 'iterated';
}

/**
 * Re-wrap a passphrase-protected private key with a new passphrase.
 *
 * The key material, fingerprint and public key stay the same; only the
 * at-rest encryption of the private key changes (always Argon2id, so changing
 * the passphrase also upgrades a legacy iterated-S2K key). The server is not
 * involved. Exported keys then need GnuPG 2.5+ or another RFC 9580 tool.
 */
export async function changePrivateKeyPassphrase(
  keyData: string,
  oldPassphrase: string,
  newPassphrase: string
): Promise<string> {
  if (!newPassphrase || newPassphrase.length < 12) {
    throw new Error('New passphrase must be at least 12 characters');
  }
  return rewrapPrivateKey(keyData, oldPassphrase, newPassphrase);
}

/**
 * Upgrade a legacy (iterated S2K) key to Argon2id keeping the same passphrase.
 * Returns the key unchanged if it is already Argon2id-protected.
 */
export async function upgradeKeyProtection(keyData: string, passphrase: string): Promise<string> {
  if ((await getKeyProtection(keyData)) === 'argon2') {
    // Still prove the passphrase is right before reporting success.
    await decryptPrivateKey(keyData, passphrase);
    return keyData;
  }
  return rewrapPrivateKey(keyData, passphrase, passphrase);
}

async function rewrapPrivateKey(
  keyData: string,
  oldPassphrase: string,
  newPassphrase: string
): Promise<string> {
  const config = await argon2Config();
  const openpgp = await getOpenPGP();
  const privateKey = await openpgp.readPrivateKey({ armoredKey: keyData });
  const fingerprint = privateKey.getFingerprint().toUpperCase();

  const decrypted = await openpgp.decryptKey({
    privateKey,
    passphrase: oldPassphrase,
  });
  const reencrypted = await openpgp.encryptKey({
    privateKey: decrypted,
    passphrase: newPassphrase,
    config,
  });
  const armored = reencrypted.armor();

  // Verify the new blob is Argon2id-protected, decrypts with the new passphrase
  // and keeps the fingerprint before it may replace the stored key.
  if ((await getKeyProtection(armored)) !== 'argon2') {
    throw new Error('Could not apply Argon2id protection');
  }
  const check = await openpgp.readPrivateKey({ armoredKey: armored });
  if (check.getFingerprint().toUpperCase() !== fingerprint) {
    throw new Error('Fingerprint changed while changing passphrase');
  }
  const verified = await openpgp.decryptKey({ privateKey: check, passphrase: newPassphrase });
  if (verified.getFingerprint().toUpperCase() !== fingerprint) {
    throw new Error('Could not verify the new passphrase');
  }
  return armored;
}

/**
 * Import and decrypt external private key from file
 *
 * SECURITY: The decrypted key is returned but should NEVER be persisted.
 * Caller must clear it from memory after use (set to null).
 *
 * @param keyData - PGP private key data (armored string or binary Uint8Array)
 * @param passphrase - Passphrase to decrypt the key
 * @returns Decrypted private key (MUST be cleared from memory after use)
 */
export async function importPrivateKey(
  keyData: string | Uint8Array,
  passphrase: string
): Promise<PrivateKey> {
  const openpgp = await getOpenPGP();
  let privateKey: PrivateKey;

  // Auto-detect format: armored text or binary
  if (typeof keyData === 'string') {
    // Armored text format (-----BEGIN PGP PRIVATE KEY BLOCK-----)
    privateKey = await openpgp.readPrivateKey({ armoredKey: keyData });
  } else if (keyData instanceof Uint8Array) {
    // Binary format (OpenPGP binary packets)
    privateKey = await openpgp.readPrivateKey({ binaryKey: keyData });
  } else {
    throw new Error('Invalid key format: must be string (armored) or Uint8Array (binary)');
  }

  // Decrypt with passphrase
  const decryptedKey = await openpgp.decryptKey({ privateKey, passphrase });

  return decryptedKey;
}

/**
 * Best-effort clearing of sensitive data from memory.
 *
 * JavaScript strings and object references cannot be reliably wiped; this
 * function zeroes typed arrays in place and drops the local references. Callers
 * should also set their own references to null.
 */
export function clearSensitiveData(...sensitiveVars: unknown[]): void {
  for (const value of sensitiveVars) {
    if (value instanceof Uint8Array) {
      value.fill(0);
    } else if (value instanceof ArrayBuffer) {
      new Uint8Array(value).fill(0);
    }
  }

  // Suggest garbage collection (if available in environment)
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
  }
}

/** Encrypt text with public key → armored PGP message */
export async function encryptText(
  text: string,
  publicKeyArmored: string
): Promise<string> {
  const openpgp = await getOpenPGP();
  const publicKey = await openpgp.readKey({ armoredKey: publicKeyArmored });
  const message = await openpgp.createMessage({ text });
  const encrypted = await openpgp.encrypt({
    message,
    encryptionKeys: publicKey,
    format: 'armored',
  });
  return encrypted as string;
}

/** Decrypt armored PGP message with decrypted private key */
export async function decryptMessage(
  encrypted: string | Uint8Array,
  privateKey: PrivateKey
): Promise<string> {
  const openpgp = await getOpenPGP();
  if (typeof encrypted === 'string') {
    const message = await openpgp.readMessage({ armoredMessage: encrypted });
    const { data } = await openpgp.decrypt({
      message,
      decryptionKeys: privateKey,
    });
    return data as string;
  } else {
    const message = await openpgp.readMessage({ binaryMessage: encrypted });
    const { data } = await openpgp.decrypt({
      message,
      decryptionKeys: privateKey,
      format: 'utf8',
    });
    return data as string;
  }
}

/**
 * Encrypt text with public key → Uint8Array (binary).
 *
 * With `signingKey` the message is signed first (sign-then-encrypt), so only a
 * holder of the private key can produce an entry that verifies; the server and
 * a Git remote only know the public key and cannot forge or swap entries.
 */
export async function encryptBinary(
  text: string,
  publicKeyArmored: string,
  signingKey?: PrivateKey
): Promise<Uint8Array> {
  const openpgp = await getOpenPGP();
  const publicKey = await openpgp.readKey({ armoredKey: publicKeyArmored });
  const message = await openpgp.createMessage({ text });
  const encrypted = await openpgp.encrypt({
    message,
    encryptionKeys: publicKey,
    ...(signingKey ? { signingKeys: signingKey } : {}),
    format: 'binary',
  });
  return encrypted as Uint8Array;
}

/** Strict signing: the entry carries no signature and strict mode blocks it. */
export class UnsignedEntryError extends Error {
  constructor() {
    super(
      'Blocked by strict signing: this entry is not signed. Run "Sign all entries" ' +
        'in Settings → Entry Signing to sign it (this works with strict mode on).'
    );
    this.name = 'UnsignedEntryError';
  }
}

/** An embedded signature exists but does not verify against the account key. */
export class InvalidSignatureError extends Error {
  constructor() {
    super(
      'Signature check failed: this entry was not written with your key and may have been ' +
        'tampered with (for example on the server or in the Git remote).'
    );
    this.name = 'InvalidSignatureError';
  }
}

export type EntrySignature = 'valid' | 'unsigned';

/**
 * Decrypt a binary PGP message and verify its embedded signature against the
 * account's public key. Unsigned messages are returned as `unsigned` (the
 * caller decides whether that is acceptable); a signature that is present but
 * does not verify throws {@link InvalidSignatureError}.
 *
 * With `requireSignature` (strict signing) an unsigned message throws
 * {@link UnsignedEntryError} instead of being returned.
 */
export async function decryptBinaryVerified(
  encrypted: Uint8Array,
  privateKey: PrivateKey,
  verificationKeyArmored: string,
  options: { requireSignature?: boolean } = {}
): Promise<{ text: string; signature: EntrySignature }> {
  const openpgp = await getOpenPGP();
  const verificationKey = await openpgp.readKey({ armoredKey: verificationKeyArmored });
  let result;
  try {
    const message = await openpgp.readMessage({ binaryMessage: encrypted });
    result = await openpgp.decrypt({
      message,
      decryptionKeys: privateKey,
      verificationKeys: verificationKey,
      format: 'utf8',
    });
  } catch (err: any) {
    if (err.message?.includes('Session key decryption failed')) {
      throw new WrongKeyError(
        'This entry was encrypted with a different key. ' +
        'You need the original private key to decrypt it.'
      );
    }
    throw err;
  }
  if (result.signatures.length === 0) {
    if (options.requireSignature) throw new UnsignedEntryError();
    return { text: result.data as string, signature: 'unsigned' };
  }
  for (const sig of result.signatures) {
    try {
      await sig.verified;
    } catch {
      throw new InvalidSignatureError();
    }
  }
  return { text: result.data as string, signature: 'valid' };
}

/**
 * Sign `text` as an armored OpenPGP cleartext message. Used for small
 * documents (such as the account policy) that must be readable and
 * verifiable without decrypting anything.
 */
export async function signCleartext(text: string, signingKey: PrivateKey): Promise<string> {
  const openpgp = await getOpenPGP();
  const message = await openpgp.createCleartextMessage({ text });
  const signed = await openpgp.sign({ message, signingKeys: signingKey, format: 'armored' });
  return signed as string;
}

/**
 * Verify an armored cleartext message against `verificationKeyArmored` and
 * return the signed text. Throws {@link InvalidSignatureError} when the
 * signature is missing, malformed or made by a different key.
 */
export async function verifyCleartext(
  armored: string,
  verificationKeyArmored: string
): Promise<string> {
  const openpgp = await getOpenPGP();
  const verificationKey = await openpgp.readKey({ armoredKey: verificationKeyArmored });
  let result;
  try {
    const message = await openpgp.readCleartextMessage({ cleartextMessage: armored });
    result = await openpgp.verify({ message, verificationKeys: verificationKey });
  } catch {
    throw new InvalidSignatureError();
  }
  if (result.signatures.length === 0) throw new InvalidSignatureError();
  for (const sig of result.signatures) {
    try {
      await sig.verified;
    } catch {
      throw new InvalidSignatureError();
    }
  }
  return result.data as string;
}

/**
 * Error thrown when decryption fails due to wrong key
 * (entry was encrypted with a different PGP key)
 */
export class WrongKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WrongKeyError';
  }
}

/** Decrypt binary PGP message */
export async function decryptBinary(
  encrypted: Uint8Array,
  privateKey: PrivateKey
): Promise<string> {
  const openpgp = await getOpenPGP();
  try {
    const message = await openpgp.readMessage({ binaryMessage: encrypted });
    const { data } = await openpgp.decrypt({
      message,
      decryptionKeys: privateKey,
    });
    return data as string;
  } catch (err: any) {
    // OpenPGP.js throws "Session key decryption failed" when the key doesn't match
    if (err.message?.includes('Session key decryption failed')) {
      throw new WrongKeyError(
        'This entry was encrypted with a different key. ' +
        'You need the original private key to decrypt it.'
      );
    }
    throw err;
  }
}

/** Encrypt text with a recipient's public key (for encrypt tool) */
export async function encryptForRecipient(
  text: string,
  recipientPublicKeyArmored: string
): Promise<string> {
  return encryptText(text, recipientPublicKeyArmored);
}

// ---------------------------------------------------------------------------
// PBKDF2 + AES-GCM helpers (not used for PAT - PAT uses PGP-only encryption)
// ---------------------------------------------------------------------------

/** Derive AES key from password using PBKDF2 */
export async function deriveKey(password: string, salt: Uint8Array, iterations = 600000): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt.buffer as ArrayBuffer,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/** Generate random salt */
export function generateSalt(): Uint8Array {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  return salt;
}

/** Encrypt data with AES-GCM */
export async function aesGcmEncrypt(
  data: string,
  key: CryptoKey
): Promise<{ ciphertext: Uint8Array; iv: Uint8Array }> {
  const enc = new TextEncoder();
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    key,
    enc.encode(data)
  );

  return { ciphertext: new Uint8Array(ciphertext), iv };
}

/** Decrypt data with AES-GCM */
export async function aesGcmDecrypt(
  ciphertext: Uint8Array,
  iv: Uint8Array,
  key: CryptoKey
): Promise<string> {
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    key,
    ciphertext.buffer as ArrayBuffer
  );

  const dec = new TextDecoder();
  return dec.decode(new Uint8Array(decrypted));
}

/** Encode binary data to base64 string */
export function arrayBufferToBase64(buffer: Uint8Array): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** Decode base64 string to binary */
export function base64ToArrayBuffer(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encrypt PAT with PGP public key (single encryption).
 * Returns: armored PGP message
 */
export async function encryptPAT(
  pat: string,
  publicKeyArmored: string
): Promise<string> {
  return await encryptText(pat, publicKeyArmored);
}

/**
 * Decrypt PAT with PGP private key (single decryption).
 */
export async function decryptPAT(
  encryptedBlob: string,
  privateKey: PrivateKey
): Promise<string> {
  return await decryptMessage(encryptedBlob, privateKey);
}

/**
 * Encrypt SSH private key (+ optional passphrase) with PGP public key.
 * Packs key and passphrase into a JSON blob before encryption.
 */
export async function encryptSSHKey(
  keyPem: string,
  passphrase: string,
  publicKeyArmored: string
): Promise<string> {
  const blob = JSON.stringify({ key: keyPem, passphrase });
  return await encryptText(blob, publicKeyArmored);
}

/**
 * Decrypt SSH private key (+ optional passphrase) with PGP private key.
 */
export async function decryptSSHKey(
  encryptedBlob: string,
  privateKey: PrivateKey
): Promise<{ key: string; passphrase: string }> {
  const decrypted = await decryptMessage(encryptedBlob, privateKey);
  return JSON.parse(decrypted);
}
