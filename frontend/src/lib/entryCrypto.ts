import { session } from './session';
import {
  sealBytes,
  openSealedBytes,
  isSealedBytes,
  sealString,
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

/** Seal an entry blob with the account DEK (legacy accounts without a DEK pass through). */
export async function sealEntryBlob(data: Uint8Array): Promise<Uint8Array> {
  const dek = session.getDek();
  return dek ? sealBytes(data, dek) : data;
}

/** Open a DEK-sealed entry blob; legacy plain PGP blobs pass through. */
export async function openEntryBlob(data: Uint8Array): Promise<Uint8Array> {
  if (!isSealedBytes(data)) return data;
  return openSealedBytes(data, requireDek());
}

/**
 * Seal a string value (e.g. an encrypted git PAT/SSH key) with the account DEK.
 * Legacy accounts without a DEK keep the old value format.
 */
export async function sealEntryString(value: string): Promise<string> {
  const dek = session.getDek();
  return dek ? sealString(value, dek) : value;
}

/** Open a DEK-sealed string; legacy plain/armored values pass through. */
export async function openEntryString(value: string): Promise<string> {
  if (!isSealedString(value)) return value;
  return openString(value, requireDek());
}
