import { session } from './session';
import { openEntryBlob } from './entryCrypto';
import { createTarGz, type TarEntry } from './tar';

/**
 * Export all entries client-side as a pass-compatible .tar.gz.
 *
 * Database blobs are sealed with the account DEK; the export unwraps that
 * layer so the resulting .gpg files are the original PGP messages (readable
 * with the exported private key / gpg / pass).
 */
export async function exportAllEntries(): Promise<Blob> {
  if (!session.api) throw new Error('Not logged in');
  const list = await session.api.listEntries();
  const entries: TarEntry[] = [];
  for (const meta of list) {
    const raw = await session.api.getEntry(meta.path);
    const inner = await openEntryBlob(raw);
    entries.push({ path: meta.path, content: inner });
  }
  const gz = createTarGz(entries);
  return new Blob([gz as BlobPart], { type: 'application/gzip' });
}
