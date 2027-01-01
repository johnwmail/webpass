import { useState, useEffect } from 'preact/hooks';
import { session } from '../lib/session';
import { getAccount, saveAccount } from '../lib/storage';
import { openEntryBlob, sealEntryBlob } from '../lib/entryCrypto';
import { decryptPrivateKey, decryptBinaryVerified, encryptBinary, type PrivateKey } from '../lib/crypto';
import { publishPolicy } from '../lib/policy';
import { isSigningEnabled } from '../lib/signing';
import type { Account } from '../types';
import { PassphrasePrompt } from './PassphrasePrompt';

type PendingAction = 'sign' | 'strict' | 'policy-on' | 'policy-off';

const PROMPTS: Record<PendingAction, { title: string; message: string }> = {
  sign: {
    title: 'Sign all entries',
    message: 'Enter your PGP passphrase to sign every entry that is not signed yet.',
  },
  strict: {
    title: 'Enable strict signing',
    message: 'Enter your PGP passphrase to check that every entry is signed.',
  },
  'policy-on': {
    title: 'Enforce on all devices',
    message: 'Enter your PGP passphrase to check every entry and sign the account policy.',
  },
  'policy-off': {
    title: 'Stop enforcing on all devices',
    message: 'Enter your PGP passphrase to sign the updated account policy.',
  },
};

/**
 * Entry signing (integrity) settings.
 *
 * Entries are encrypted to the public key, which the server and a Git remote
 * also know, so on their own they cannot tell a genuine entry from one swapped
 * in by someone who controls the server. With signing on, new and edited
 * entries carry an OpenPGP signature that only the private key can produce and
 * that is verified whenever an entry is opened.
 *
 * Strict mode additionally refuses to open entries that carry no signature, so
 * an attacker cannot downgrade an entry to an unsigned copy. "Enforce on all my
 * devices" publishes a policy signed with the PGP key so every device turns
 * strict mode on after its next login.
 */
export function SigningSettings() {
  const [enabled, setEnabled] = useState(false);
  const [strict, setStrict] = useState(false);
  const [accountWide, setAccountWide] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const fp = session.fingerprint;
    if (!fp) return;
    getAccount(fp)
      .then((a) => {
        setEnabled(isSigningEnabled(a));
        setStrict(!!a?.strictSigning);
        setAccountWide(!!a?.policyStrict);
      })
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  const updateAccount = async (patch: Partial<Account>): Promise<Account> => {
    const fp = session.fingerprint;
    if (!fp) throw new Error('Not logged in');
    const account = await getAccount(fp);
    if (!account) throw new Error('Account not found');
    const next = { ...account, ...patch };
    await saveAccount(next);
    return next;
  };

  const toggleSigning = async (next: boolean) => {
    setError('');
    setMessage('');
    // Optimistic UI: the setting is persisted to the server, so keep the
    // checkbox responsive and roll back if the request fails.
    setEnabled(next);
    if (!next) setStrict(false);
    try {
      if (next) {
        await updateAccount({ signEntries: true });
        setMessage('Entry signing enabled. Use "Sign all entries" to sign existing entries.');
      } else {
        // Strict mode needs signing: without it new entries would be blocked.
        await updateAccount({ signEntries: false, strictSigning: false });
        setMessage('Entry signing disabled (strict mode turned off too). Existing signatures are still verified.');
      }
    } catch (e: any) {
      setEnabled(!next);
      setError(e?.message || 'Could not change the setting');
    }
  };

  const toggleStrict = async (next: boolean) => {
    setError('');
    setMessage('');
    if (!next) {
      setStrict(false);
      try {
        await updateAccount({ strictSigning: false });
        setMessage('Strict mode off. Unsigned entries open with a warning.');
      } catch (e: any) {
        setStrict(true);
        setError(e?.message || 'Could not change the setting');
      }
      return;
    }
    if (!enabled) {
      setError('Turn on entry signing before enabling strict mode.');
      return;
    }
    // Enabling strict mode checks every entry first; it needs the PGP key.
    void run('strict');
  };

  const toggleAccountWide = (next: boolean) => {
    setError('');
    setMessage('');
    void run(next ? 'policy-on' : 'policy-off');
  };

  /** Return the unlocked key, unlocking it with `passphrase` if needed; null if a prompt is required. */
  const acquireKey = async (account: Account, passphrase?: string): Promise<PrivateKey | null> => {
    const cached = session.getCachedPrivateKey();
    if (cached) return cached;
    if (!passphrase) return null;
    const key = await decryptPrivateKey(account.privateKey, passphrase);
    session.setCachedPrivateKey(key);
    return key;
  };

  const signAll = async (account: Account, key: PrivateKey) => {
    const api = session.api!;
    const entries = await api.listEntries();
    let signed = 0;
    let already = 0;
    const failed: string[] = [];
    for (const entry of entries) {
      try {
        const rawBlob = await api.getEntry(entry.path);
        const blob = await openEntryBlob(rawBlob);
        const { text, signature } = await decryptBinaryVerified(blob, key, account.publicKey);
        if (signature === 'valid') {
          already++;
          continue;
        }
        await api.putEntry(entry.path, await sealEntryBlob(await encryptBinary(text, account.publicKey, key)));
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
  };

  /**
   * Check every entry. Returns false (after reporting) when some are still
   * unsigned, because strict mode would lock them out.
   */
  const allEntriesSigned = async (account: Account, key: PrivateKey, what: string): Promise<{ ok: boolean; skipped: number }> => {
    const api = session.api!;
    const entries = await api.listEntries();
    const unsigned: string[] = [];
    let skipped = 0;
    for (const entry of entries) {
      try {
        const rawBlob = await api.getEntry(entry.path);
        const blob = await openEntryBlob(rawBlob);
        const { signature } = await decryptBinaryVerified(blob, key, account.publicKey);
        if (signature === 'unsigned') unsigned.push(entry.path);
      } catch {
        skipped++;
      }
    }
    if (unsigned.length > 0) {
      setError(
        `${what} not enabled: ${unsigned.length} entr${unsigned.length === 1 ? 'y is' : 'ies are'} not signed ` +
          `(${unsigned.slice(0, 5).join(', ')}${unsigned.length > 5 ? ', …' : ''}). Run "Sign all entries" first.`
      );
      return { ok: false, skipped };
    }
    return { ok: true, skipped };
  };

  const skippedNote = (skipped: number) =>
    skipped ? ` ${skipped} entr${skipped === 1 ? 'y' : 'ies'} could not be checked with this key and were skipped.` : '';

  const enableStrict = async (account: Account, key: PrivateKey) => {
    const { ok, skipped } = await allEntriesSigned(account, key, 'Strict mode');
    if (!ok) return;
    await updateAccount({ strictSigning: true });
    setStrict(true);
    setMessage('Strict mode on. Unsigned entries are now blocked when opened.' + skippedNote(skipped));
  };

  const enableAccountWide = async (account: Account, key: PrivateKey) => {
    const { ok, skipped } = await allEntriesSigned(account, key, 'Account-wide strict mode');
    if (!ok) return;
    const version = await publishPolicy(account, key, true);
    await updateAccount({ strictSigning: true, signEntries: true, policyVersion: version, policyStrict: true });
    setEnabled(true);
    setStrict(true);
    setAccountWide(true);
    setMessage(
      'Strict mode is now enforced on all your devices. Other devices apply it the next time they log in.' +
        skippedNote(skipped)
    );
  };

  const disableAccountWide = async (account: Account, key: PrivateKey) => {
    const version = await publishPolicy(account, key, false);
    await updateAccount({ strictSigning: false, policyVersion: version, policyStrict: false });
    setStrict(false);
    setAccountWide(false);
    setMessage(
      'Strict mode is no longer enforced on all devices (it is off here too). Other devices follow the next time they log in.'
    );
  };

  /** Run a key-requiring action, asking for the passphrase first if the key is locked. */
  const run = async (action: PendingAction, passphrase?: string) => {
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
      const key = await acquireKey(account, passphrase);
      if (!key) {
        setPending(action);
      } else if (action === 'sign') {
        await signAll(account, key);
      } else if (action === 'strict') {
        await enableStrict(account, key);
      } else if (action === 'policy-on') {
        await enableAccountWide(account, key);
      } else {
        await disableAccountWide(account, key);
      }
    } catch (e: any) {
      const msg = e?.message || 'Operation failed';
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
        and a bad signature blocks it. The first two options apply to this device only.
      </p>
      {pending && (
        <PassphrasePrompt
          title={PROMPTS[pending].title}
          message={PROMPTS[pending].message}
          onSubmit={(p) => {
            const action = pending;
            setPending(null);
            void run(action, p);
          }}
          onCancel={() => setPending(null)}
        />
      )}
      <label style="display: flex; gap: 8px; align-items: center; margin-bottom: 12px;">
        <input
          type="checkbox"
          data-testid="sign-entries-toggle"
          checked={enabled}
          disabled={!loaded || busy || accountWide}
          onChange={(e) => void toggleSigning((e.target as HTMLInputElement).checked)}
        />
        <span>Sign new and edited entries</span>
      </label>
      <label style="display: flex; gap: 8px; align-items: center; margin-bottom: 4px;">
        <input
          type="checkbox"
          data-testid="strict-signing-toggle"
          checked={strict}
          disabled={!loaded || busy || accountWide || (!enabled && !strict)}
          onChange={(e) => void toggleStrict((e.target as HTMLInputElement).checked)}
        />
        <span>Strict: block unsigned entries</span>
      </label>
      <p class="help-text" style="margin-bottom: 12px; font-size: 12px;">
        With strict mode on, an entry without a signature is not opened, so an attacker cannot
        replace a signed entry with an unsigned copy. Turning it on checks every entry first.
      </p>
      <label style="display: flex; gap: 8px; align-items: center; margin-bottom: 4px;">
        <input
          type="checkbox"
          data-testid="strict-account-toggle"
          checked={accountWide}
          disabled={!loaded || busy}
          onChange={(e) => toggleAccountWide((e.target as HTMLInputElement).checked)}
        />
        <span>Enforce strict mode on all my devices</span>
      </label>
      <p class="help-text" style="margin-bottom: 12px; font-size: 12px;">
        Signs a policy with your PGP key and stores it on the server. Every device verifies it and
        turns signing and strict mode on the next time it logs in; the server cannot forge or roll it
        back. While it is on, the two options above are locked. Needs your PGP passphrase.
      </p>
      <div class="settings-buttons">
        <button class="btn btn-sm" onClick={() => void run('sign')} disabled={busy || !session.api}>
          {busy ? <><span class="spinner" /> Working...</> : 'Sign all entries'}
        </button>
      </div>
      {message && <p class="help-text" data-testid="signing-message" style="margin-top: 8px;">{message}</p>}
      {error && <p class="error-msg">{error}</p>}
    </div>
  );
}
