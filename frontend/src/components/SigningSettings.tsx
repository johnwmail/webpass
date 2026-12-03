import { useState, useEffect } from 'preact/hooks';
import { session } from '../lib/session';
import { getAccount, saveAccount } from '../lib/storage';
import { decryptPrivateKey, decryptBinaryVerified, encryptBinary } from '../lib/crypto';
import { PassphrasePrompt } from './PassphrasePrompt';

/**
 * Entry signing (integrity) settings.
 *
 * Entries are encrypted to the public key, which the server and a Git remote
 * also know, so on their own they cannot tell a genuine entry from one swapped
 * in by someone who controls the server. With signing on, new and edited
 * entries carry an OpenPGP signature that only the private key can produce and
 * that is verified whenever an entry is opened.
 */
export function SigningSettings() {
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const fp = session.fingerprint;
    if (!fp) return;
    getAccount(fp)
      .then((a) => setEnabled(!!a?.signEntries))
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  const toggle = async (next: boolean) => {
    const fp = session.fingerprint;
    if (!fp) return;
    setError('');
    setMessage('');
    try {
      const account = await getAccount(fp);
      if (!account) throw new Error('Account not found');
      await saveAccount({ ...account, signEntries: next });
      setEnabled(next);
      setMessage(
        next
          ? 'Entry signing enabled on this device. Use "Sign all entries" to sign existing entries.'
          : 'Entry signing disabled on this device. Existing signatures are still verified.'
      );
    } catch (e: any) {
      setError(e?.message || 'Could not change the setting');
    }
  };

  const signAll = async (passphrase?: string) => {
    const fp = session.fingerprint;
    const api = session.api;
    if (!fp || !api) {
      setError('Not logged in');
      return;
    }
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const account = await getAccount(fp);
      if (!account) throw new Error('Account not found');
      let key = session.getCachedPrivateKey();
      if (!key) {
        if (!passphrase) {
          setBusy(false);
          setShowPrompt(true);
          return;
        }
        key = await decryptPrivateKey(account.privateKey, passphrase);
        session.setCachedPrivateKey(key);
      }

      const entries = await api.listEntries();
      let signed = 0;
      let already = 0;
      const failed: string[] = [];
      for (const entry of entries) {
        try {
          const blob = await api.getEntry(entry.path);
          const { text, signature } = await decryptBinaryVerified(blob, key, account.publicKey);
          if (signature === 'valid') {
            already++;
            continue;
          }
          await api.putEntry(entry.path, await encryptBinary(text, account.publicKey, key));
          signed++;
        } catch {
          // Never re-sign something that failed verification, and skip
          // entries this key cannot decrypt; report them instead.
          failed.push(entry.path);
        }
      }
      setMessage(
        `Signed ${signed} entr${signed === 1 ? 'y' : 'ies'}` +
          (already ? `, ${already} already signed` : '') +
          (failed.length ? `. Skipped ${failed.length} that failed to decrypt or verify: ${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ', …' : ''}` : '.')
      );
    } catch (e: any) {
      const msg = e?.message || 'Signing failed';
      setError(/decrypt|passphrase|session key|armor/i.test(msg) ? 'Invalid PGP passphrase' : msg);
    }
    setBusy(false);
  };

  return (
    <div class="settings-section">
      <h3>✍️ Entry Signing</h3>
      <p class="help-text" style="margin-bottom: 12px; font-size: 12px;">
        Sign entries with your PGP key so tampering by the server or the Git remote is detected.
        Saving an entry then needs your PGP passphrase. Signed entries are still readable by
        <code> gpg</code> / <code>pass</code>; the signature is verified whenever an entry is opened
        and a bad signature blocks it. This setting applies to this device.
      </p>
      {showPrompt && (
        <PassphrasePrompt
          title="Sign all entries"
          message="Enter your PGP passphrase to sign every entry that is not signed yet."
          onSubmit={(p) => {
            setShowPrompt(false);
            void signAll(p);
          }}
          onCancel={() => setShowPrompt(false)}
        />
      )}
      <label style="display: flex; gap: 8px; align-items: center; margin-bottom: 12px;">
        <input
          type="checkbox"
          data-testid="sign-entries-toggle"
          checked={enabled}
          disabled={!loaded || busy}
          onChange={(e) => void toggle((e.target as HTMLInputElement).checked)}
        />
        <span>Sign new and edited entries</span>
      </label>
      <div class="settings-buttons">
        <button class="btn btn-sm" onClick={() => void signAll()} disabled={busy || !session.api}>
          {busy ? <><span class="spinner" /> Signing...</> : 'Sign all entries'}
        </button>
      </div>
      {message && <p class="help-text" data-testid="signing-message" style="margin-top: 8px;">{message}</p>}
      {error && <p class="error-msg">{error}</p>}
    </div>
  );
}
