import { useState, useRef } from 'preact/hooks';
import { session } from '../lib/session';
import { getAccount } from '../lib/storage';
import { openEntryBlob, sealEntryBlob } from '../lib/entryCrypto';
import {
  importPrivateKey,
  decryptBinary,
  decryptPrivateKey,
  encryptBinary,
  clearSensitiveData,
  type PrivateKey,
} from '../lib/crypto';
import { isSigningEnabled } from '../lib/signing';
import { PassphrasePrompt } from './PassphrasePrompt';
import type { Account } from '../types';
import { Lock, Key, Save } from 'lucide-preact';

interface Props {
  entryPath: string;
  onReencryptComplete: () => void;
  onCancel: () => void;
}

interface PendingSave {
  account: Account;
  plaintext: string;
}

export function ReencryptDialog({ entryPath, onReencryptComplete, onCancel }: Props) {
  const [privateKeyFile, setPrivateKeyFile] = useState<File | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState('');
  const [showSignPrompt, setShowSignPrompt] = useState(false);
  // Holds the decrypted entry while the account key is unlocked for signing.
  const pendingRef = useRef<PendingSave | null>(null);

  const saveReencrypted = async (pending: PendingSave, signingKey?: PrivateKey) => {
    const api = session.api;
    if (!api) throw new Error('Not logged in');

    // Re-encrypt with the current account key; with entry signing enabled this
    // also signs, so the entry is not left unsigned (and blocked in strict mode).
    const reencrypted = await encryptBinary(pending.plaintext, pending.account.publicKey, signingKey);

    await api.putEntry(entryPath, await sealEntryBlob(reencrypted));

    clearSensitiveData(pending.plaintext);
    pendingRef.current = null;
    onReencryptComplete();
  };

  const handleReencrypt = async () => {
    if (!privateKeyFile) {
      setError('Please select the private key file');
      return;
    }

    setProcessing(true);
    setError('');

    let importedPrivateKey: PrivateKey | null = null;

    try {
      const fp = session.fingerprint;
      if (!fp || !session.api) throw new Error('Not logged in');

      // Step 1: Read private key file
      const privateKeyArmored = await readFileAsText(privateKeyFile);

      // Step 2: Decrypt with imported private key
      importedPrivateKey = await importPrivateKey(privateKeyArmored, passphrase);

      // Step 3: Fetch encrypted entry from server and unwrap the DEK layer
      const rawBlob = await session.api.getEntry(entryPath);
      const encryptedBlob = await openEntryBlob(rawBlob);

      // Step 4: Decrypt with imported key
      const plaintext = await decryptBinary(encryptedBlob, importedPrivateKey);

      // The original key material is no longer needed once the entry is open.
      clearSensitiveData(importedPrivateKey, passphrase);
      setPassphrase('');
      importedPrivateKey = null;

      // Step 5: Re-encrypt (and sign) with the current account's key
      const account = await getAccount(fp);
      if (!account) throw new Error('Account not found');

      const pending: PendingSave = { account, plaintext };

      if (isSigningEnabled(account)) {
        const cached = session.getCachedPrivateKey();
        if (!cached) {
          // Ask for the account passphrase before writing an unsigned entry.
          pendingRef.current = pending;
          setShowSignPrompt(true);
          setProcessing(false);
          return;
        }
        await saveReencrypted(pending, cached);
      } else {
        await saveReencrypted(pending);
      }
    } catch (e: any) {
      setError(e.message || 'Re-encryption failed');
      clearSensitiveData(importedPrivateKey, passphrase);
    }

    setProcessing(false);
  };

  const handleSignPassphrase = async (accountPassphrase: string) => {
    setShowSignPrompt(false);
    const pending = pendingRef.current;
    if (!pending) return;

    setProcessing(true);
    setError('');

    let key: PrivateKey;
    try {
      key = await decryptPrivateKey(pending.account.privateKey, accountPassphrase);
    } catch {
      setError('Invalid PGP passphrase. Entry signing is enabled, so the entry cannot be saved unsigned.');
      setProcessing(false);
      return;
    }

    session.setCachedPrivateKey(key);
    try {
      await saveReencrypted(pending, key);
    } catch (e: any) {
      setError(e?.message || 'Re-encryption failed');
    }

    setProcessing(false);
  };

  const cancelSigning = () => {
    setShowSignPrompt(false);
    const pending = pendingRef.current;
    if (pending) clearSensitiveData(pending.plaintext);
    pendingRef.current = null;
    setError(
      'Entry signing is enabled but your PGP key stayed locked, so the entry was not re-encrypted. Unlock the key and try again.'
    );
  };

  const handleCancel = () => {
    // Clear any sensitive data
    clearSensitiveData(passphrase);
    setPassphrase('');
    onCancel();
  };

  return (
    <div class="modal-overlay">
      <div class="modal reencrypt-dialog">
        <div class="modal-header">
          <Lock size={24} />
          <h3>Entry Encrypted with Different Key</h3>
        </div>

        <div class="modal-content">
          <p class="info-text">
            This entry was encrypted with a different PGP key than your current account.
            To decrypt it, provide the original private key that was used to encrypt this entry.
          </p>

          <div class="info-box">
            <strong>What will happen:</strong>
            <ol>
              <li>Entry will be decrypted with the original private key</li>
              <li>Re-encrypted with your current account's public key</li>
              <li>Saved back to the server</li>
              <li>Original private key will be cleared from memory</li>
            </ol>
          </div>

          <div class="field">
            <label class="label">
              <Key size={14} style={{ marginRight: '6px' }} />
              Original Private Key File
            </label>
            <input
              type="file"
              accept=".asc,.gpg,.pgp"
              onChange={(e) => setPrivateKeyFile((e.target as HTMLInputElement).files?.[0] || null)}
            />
            <small class="help-text">
              Select the private key file (.asc, .gpg, or .pgp format)
            </small>
          </div>

          <div class="field">
            <label class="label">Passphrase for Original Key</label>
            <input
              type="password"
              value={passphrase}
              onInput={(e) => setPassphrase((e.target as HTMLInputElement).value)}
              placeholder="Enter passphrase for the original key"
              autocomplete="one-time-code"
              name="pgp-passphrase-original"
              data-lpignore="true"
              data-bwignore="true"
              data-1p-ignore="true"
            />
          </div>

          {error && <p class="error-msg">{error}</p>}

          {showSignPrompt && (
            <PassphrasePrompt
              title="Sign the re-encrypted entry"
              message="Entry signing is enabled on this device. Enter your PGP passphrase so the entry is saved signed instead of unsigned."
              onSubmit={(p) => void handleSignPassphrase(p)}
              onCancel={cancelSigning}
            />
          )}

          <div class="modal-actions">
            <button class="btn btn-ghost" onClick={handleCancel}>
              Skip
            </button>
            <button
              class="btn btn-primary"
              onClick={handleReencrypt}
              disabled={!privateKeyFile || !passphrase || processing}
            >
              {processing ? (
                <><span class="spinner" /> Decrypting & Re-encrypting...</>
              ) : (
                <><Save size={16} style={{ marginRight: '8px' }} /> Decrypt & Re-encrypt</>
              )}
            </button>
          </div>

          <p class="info-text" style={{ fontSize: '12px', marginTop: '12px' }}>
            Don't have the original key? Click <strong>Skip</strong>. The entry will remain
            encrypted and can be re-encrypted later when you have the key.
          </p>
        </div>
      </div>
    </div>
  );
}

// Helper function to read file as text
async function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsText(file);
  });
}
