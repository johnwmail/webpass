import { session } from './session';
import {
  openSealedBytes,
  isSealedBytes,
  openString,
  isSealedString,
} from './vault';

export class VaultLockedError extends Error {
  constructor() {
    super('Vault is locked. Unlock it with your login password to continue.');
    this.name = 'VaultLockedError';
  }
}

function requireDek(): Uint8Array {
  const dek = session.getDek();
  if (!dek) throw new VaultLockedError();
  return dek;
}

/**
 * Entries are stored as raw PGP messages encrypted to the account public key.
 * The DEK protects the PGP private key itself (double protection); without
 * that key, raw PGP entries are useless to an attacker.
 *
 * Kept as async pass-throughs for call sites and to preserve compatibility
 * with entries created by an earlier DEK-outer-envelope build.
 */
export async function sealEntryBlob(data: Uint8Array): Promise<Uint8Array> {
  return data;
}

/** Open an entry blob; legacy `WPD1`-sealed blobs are unwrapped, raw PGP passes through. */
export async function openEntryBlob(data: Uint8Array): Promise<Uint8Array> {
  if (!isSealedBytes(data)) return data;
  return openSealedBytes(data, requireDek());
}

/**
 * Git credentials, labels and policies are raw PGP/signed/plain values again;
 * legacy `WPD1:` strings are still opened with the DEK if present.
 */
export async function sealEntryString(value: string): Promise<string> {
  return value;
}

/** Open a legacy DEK-sealed string; raw/legacy plain values pass through. */
export async function openEntryString(value: string): Promise<string> {
  if (!isSealedString(value)) return value;
  return openString(value, requireDek());
}
