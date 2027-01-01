import type { Account } from '../types';
import { session } from './session';
import { sealEntryString, openEntryString } from './entryCrypto';

/**
 * Account "storage" is memory-only. There is no IndexedDB, localStorage or
 * sessionStorage persistence: the account record (including the wrapped
 * private key) lives in the active session object and is restored from the
 * server with GET /api/session after a reload. These helpers keep the existing
 * call sites small while enforcing that invariant.
 */

export async function saveAccount(account: Account): Promise<void> {
  const prev = session.account;
  session.setAccount(account);
  const api = session.api;
  if (!api || !api.authenticated) return;
  if (prev && prev.fingerprint !== account.fingerprint) return;

  try {
    if (!prev || prev.privateKey !== account.privateKey) {
      await api.updateKey(await session.sealPrivateKeyForUpload(account.privateKey));
    }

    const changed =
      !prev ||
      (prev.label || '') !== (account.label || '') ||
      !!prev.signEntries !== !!account.signEntries ||
      !!prev.strictSigning !== !!account.strictSigning ||
      (prev.policyVersion ?? 0) !== (account.policyVersion ?? 0) ||
      !!prev.policyStrict !== !!account.policyStrict;
    if (changed) {
      const sealedLabel = account.label ? await sealEntryString(account.label) : '';
      const data = await api.updateSettings({
        label: sealedLabel,
        sign_entries: !!account.signEntries,
        strict_signing: !!account.strictSigning,
        policy_version: account.policyVersion ?? 0,
        policy_strict: !!account.policyStrict,
      });
      // Keep the in-memory record in sync with server-normalized values.
      let label = account.label;
      if (data.label) {
        label = await openEntryString(data.label);
      }
      session.setAccount({
        ...account,
        label: label || undefined,
        signEntries: !!data.sign_entries,
        strictSigning: !!data.strict_signing,
        policyVersion: data.policy_version ?? 0,
        policyStrict: !!data.policy_strict,
      });
    }
  } catch (err) {
    // Roll back the in-memory record if the server rejected the update.
    if (prev) session.setAccount(prev);
    throw err;
  }
}

export async function getAccount(fingerprint?: string): Promise<Account | null> {
  const account = session.account;
  if (!account) return null;
  if (fingerprint && account.fingerprint !== fingerprint) return null;
  return account;
}

export async function listAccounts(): Promise<Account[]> {
  return session.account ? [session.account] : [];
}

export async function deleteAccount(fingerprint: string): Promise<void> {
  if (session.account?.fingerprint === fingerprint) {
    session.clear();
  }
}

export async function getPublicKey(fingerprint?: string): Promise<string | null> {
  if (fingerprint && session.account?.fingerprint !== fingerprint) return null;
  return session.account?.publicKey ?? session.publicKey ?? null;
}

export async function getStoredPrivateKey(fingerprint?: string): Promise<string | null> {
  if (fingerprint && session.account?.fingerprint !== fingerprint) return null;
  return session.account?.privateKey ?? null;
}

export async function savePublicKey(_fingerprint: string, publicKey: string): Promise<void> {
  if (session.account) session.setAccount({ ...session.account, publicKey });
}

export async function savePrivateKey(_fingerprint: string, privateKey: string): Promise<void> {
  if (session.account) session.setAccount({ ...session.account, privateKey });
}

// --- AES-GCM encryption with PBKDF2 (legacy helpers; no persistence) ---

// OWASP-recommended PBKDF2-HMAC-SHA256 iteration count for new data.
export const PBKDF2_ITERATIONS = 600000;
// Previous releases used 100k; kept for decrypting existing data.
export const LEGACY_PBKDF2_ITERATIONS = 100000;

function bufToBase64(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

function base64ToBuf(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export async function deriveAESKey(
  password: string,
  salt: Uint8Array,
  iterations: number = PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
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

export async function aesEncrypt(
  data: string,
  password: string,
  iterations: number = PBKDF2_ITERATIONS
): Promise<{ encrypted: string; salt: string; iv: string }> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAESKey(password, salt, iterations);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(data)
  );
  return {
    encrypted: bufToBase64(encrypted),
    salt: bufToBase64(salt.buffer as ArrayBuffer),
    iv: bufToBase64(iv.buffer as ArrayBuffer),
  };
}

export async function aesDecrypt(
  encrypted: string,
  password: string,
  salt: string,
  iv: string,
  iterations: number = PBKDF2_ITERATIONS
): Promise<string> {
  const saltBuf = base64ToBuf(salt);
  const ivBuf = base64ToBuf(iv);
  const key = await deriveAESKey(password, new Uint8Array(saltBuf), iterations);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivBuf },
    key,
    base64ToBuf(encrypted)
  );
  return new TextDecoder().decode(decrypted);
}

/**
 * Decrypt data that may have been encrypted with the previous (100k) iteration
 * count. Returns whether a legacy parameter set was used.
 */
export async function aesDecryptWithFallback(
  encrypted: string,
  password: string,
  salt: string,
  iv: string
): Promise<{ plaintext: string; usedLegacyIterations: boolean }> {
  try {
    return {
      plaintext: await aesDecrypt(encrypted, password, salt, iv, PBKDF2_ITERATIONS),
      usedLegacyIterations: false,
    };
  } catch {
    return {
      plaintext: await aesDecrypt(encrypted, password, salt, iv, LEGACY_PBKDF2_ITERATIONS),
      usedLegacyIterations: true,
    };
  }
}
