import { useState, useEffect, useCallback } from 'preact/hooks';
import { session } from '../lib/session';
import { getAccount } from '../lib/storage';
import { openEntryBlob, sealEntryBlob } from '../lib/entryCrypto';
import { decryptPrivateKey, decryptBinaryVerified, encryptBinary, WrongKeyError, type PrivateKey } from '../lib/crypto';
import { awaitPolicySync } from '../lib/policy';
import { isSigningEnabled } from '../lib/signing';
import { parseOTPURI, getTOTPErrorHint, splitEntryContent, buildEntryContent } from '../lib/otp';
import { PassphrasePrompt } from './PassphrasePrompt';
import { ReencryptDialog } from './ReencryptDialog';
import { GeneratorModal } from './GeneratorModal';
import { Lock, Sparkles, Save, X } from 'lucide-preact';
import { useKeyLock } from '../hooks/useKeyLock';

interface Props {
  editPath: string | null;
  folderPrefix: string;
  onSave: () => void;
  onCancel: () => void;
}

export function EntryForm({ editPath, folderPrefix, onSave, onCancel }: Props) {
  const [folder, setFolder] = useState(folderPrefix);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [otpUri, setOtpUri] = useState('');
  const [notes, setNotes] = useState('');
  const [showGenerator, setShowGenerator] = useState(false);
  const [showPassphrasePrompt, setShowPassphrasePrompt] = useState(false);
  const [showSignPrompt, setShowSignPrompt] = useState(false);
  const [showReencryptDialog, setShowReencryptDialog] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [needsDecryptForEdit, setNeedsDecryptForEdit] = useState(!!editPath);

  useKeyLock(() => {
    if (!editPath) return;
    setPassword('');
    setOtpUri('');
    setNotes('');
    setNeedsDecryptForEdit(true);
    setShowPassphrasePrompt(false);
    setShowReencryptDialog(false);
    setError('');
  });

  const handleDecryptForEdit = useCallback(async (passphrase: string) => {
    setShowPassphrasePrompt(false);
    setLoading(true);
    setError('');
    try {
      const fp = session.fingerprint;
      if (!fp || !session.api) throw new Error('Not logged in');

      await awaitPolicySync();
      let privateKey = session.getCachedPrivateKey();
      if (!privateKey) {
        const account = await getAccount(fp);
        if (!account) throw new Error('Account not found');
        privateKey = await decryptPrivateKey(account.privateKey, passphrase);
        session.setCachedPrivateKey(privateKey);
      }

      const rawBlob = await session.api.getEntry(editPath!);
      const encrypted = await openEntryBlob(rawBlob);
      const account = await getAccount(fp);
      if (!account) throw new Error('Account not found');
      // A present-but-invalid signature blocks editing. Unsigned entries can be
      // edited (saving re-signs them) unless strict signing blocks them.
      const { text: decrypted } = await decryptBinaryVerified(encrypted, privateKey, account.publicKey, {
        requireSignature: !!account.strictSigning,
      });
      const parsed = splitEntryContent(decrypted);
      setPassword(parsed.password);
      setOtpUri(parsed.otpUri);
      setNotes(parsed.notes);
      setNeedsDecryptForEdit(false);
    } catch (e: any) {
      if (e instanceof WrongKeyError) {
        // Entry was encrypted with different key - show re-encrypt dialog
        setShowReencryptDialog(true);
      } else {
        setError(e.message || 'Decryption failed');
      }
    }
    setLoading(false);
  }, [editPath]);

  useEffect(() => {
    if (editPath) {
      const parts = editPath.split('/');
      setName(parts[parts.length - 1]);
      setFolder(parts.slice(0, -1).join('/'));
      setNeedsDecryptForEdit(true);
      // If the PGP key is still unlocked, decrypt right away instead of asking
      // for the passphrase again.
      if (session.getCachedPrivateKey()) {
        void handleDecryptForEdit('');
      }
    }
  }, [editPath, handleDecryptForEdit]);

  const handleSave = async (passphrase?: string) => {
    setSaving(true);
    setError('');
    try {
      const fp = session.fingerprint;
      if (!fp || !session.api) throw new Error('Not logged in');
      await awaitPolicySync();
      const account = await getAccount(fp);
      if (!account) throw new Error('Account not found');

      const trimmedOtpUri = otpUri.trim();
      if (trimmedOtpUri && !parseOTPURI(trimmedOtpUri)) {
        setError(getTOTPErrorHint(trimmedOtpUri));
        setSaving(false);
        return;
      }

      // The pass-otp URI is part of the encrypted entry content, so the
      // server never sees the TOTP secret.
      const content = buildEntryContent(password, notes, trimmedOtpUri);

      // With entry signing enabled the PGP key is needed to sign the entry;
      // ask for the passphrase if the key is locked.
      let signingKey: PrivateKey | undefined;
      if (isSigningEnabled(account)) {
        signingKey = session.getCachedPrivateKey() ?? undefined;
        if (!signingKey) {
          if (!passphrase) {
            setShowSignPrompt(true);
            setSaving(false);
            return;
          }
          signingKey = await decryptPrivateKey(account.privateKey, passphrase);
          session.setCachedPrivateKey(signingKey);
        }
      }

      const sealed = await sealEntryBlob(await encryptBinary(content, account.publicKey, signingKey));
      const fullPath = folder ? `${folder.replace(/\/+$/, '')}/${name}` : name;

      if (editPath && editPath !== fullPath) {
        await session.api.moveEntry(editPath, fullPath);
      }

      await session.api.putEntry(fullPath, sealed);
      onSave();
    } catch (e: any) {
      setError(e.message || 'Save failed');
    }
    setSaving(false);
  };

  const handleSubmit = (e: Event) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Entry name is required');
      return;
    }
    if (needsDecryptForEdit) {
      setShowPassphrasePrompt(true);
    } else {
      handleSave();
    }
  };

  const isEditing = !!editPath;

  return (
    <div class="entry-form">
      {showPassphrasePrompt && (
        <PassphrasePrompt
          message="Enter passphrase to decrypt entry for editing."
          onSubmit={handleDecryptForEdit}
          onCancel={() => setShowPassphrasePrompt(false)}
        />
      )}

      {showSignPrompt && (
        <PassphrasePrompt
          title="Sign entry"
          message="Entry signing is on. Enter your PGP passphrase to sign this entry."
          onSubmit={(p) => {
            setShowSignPrompt(false);
            void handleSave(p);
          }}
          onCancel={() => setShowSignPrompt(false)}
        />
      )}

      {showReencryptDialog && (
        <ReencryptDialog
          entryPath={editPath!}
          onReencryptComplete={() => {
            setShowReencryptDialog(false);
            // Clear state and trigger re-decrypt with current key
            setNeedsDecryptForEdit(true);
            setError('');
            // Show passphrase prompt to decrypt with current key
            setShowPassphrasePrompt(true);
          }}
          onCancel={() => {
            setShowReencryptDialog(false);
            setError('Entry encrypted with different key. Cannot decrypt for editing.');
          }}
        />
      )}

      {showGenerator && (
        <GeneratorModal
          onUse={(pw) => {
            setPassword(pw);
            setShowGenerator(false);
          }}
          onClose={() => setShowGenerator(false)}
        />
      )}

      <h2>{isEditing ? 'Edit Entry' : 'New Entry'}</h2>

      {isEditing && needsDecryptForEdit ? (
        <div class="decrypt-prompt">
          <div style={{ marginBottom: '16px', opacity: 0.5 }}>
            <Lock size={48} />
          </div>
          <p style={{ fontSize: '14px', marginBottom: '20px' }}>Decrypt entry to edit its contents.</p>
          <button
            class="btn btn-primary"
            onClick={() => {
              if (session.getCachedPrivateKey()) {
                handleDecryptForEdit('');
              } else {
                setShowPassphrasePrompt(true);
              }
            }}
            disabled={loading}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: '8px' }}><rect x="3" y="11" width="18" height="11" rx="2" /><circle cx="12" cy="16" r="1" /><path d="M7 11V7a5 5 0 0110 0v4" /></svg>
            {loading ? <>Decrypting...</> : 'Decrypt to Edit'}
          </button>
          {error && <p class="error-msg">{error}</p>}
          <button class="btn btn-ghost" style="margin-top: 16px;" onClick={onCancel}>
            Cancel
          </button>
        </div>
      ) : (
        <form onSubmit={handleSubmit}>
          <div class="field">
            <label class="label">Folder</label>
            <input
              class="input input-mono"
              type="text"
              value={folder}
              onInput={(e) => setFolder((e.target as HTMLInputElement).value)}
              placeholder="e.g. Email (optional)"
            />
          </div>

          <div class="field">
            <label class="label">Name</label>
            <input
              class="input"
              type="text"
              value={name}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
              placeholder="Entry name"
              required
            />
          </div>

          <div class="field">
            <label class="label">Password</label>
            <div class="input-group">
              <input
                class="input input-mono"
                type="text"
                value={password}
                onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
                placeholder="Password"
              />
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setShowGenerator(true)}
                title="Generate password"
              >
                <Sparkles size={16} />
              </button>
            </div>
          </div>

          <div class="field">
            <label class="label">2FA / TOTP (optional)</label>
            <input
              class="input input-mono"
              type="text"
              value={otpUri}
              onInput={(e) => setOtpUri((e.target as HTMLInputElement).value)}
              placeholder="otpauth://totp/AWS:user@aws.com?secret=..."
              autocomplete="off"
              spellcheck={false}
            />
            <p style={{ marginTop: '6px', fontSize: '11px', color: 'var(--text-dim)', lineHeight: 1.5 }}>
              Compatible with pass-otp / Google Authenticator. Stored as an encrypted line in this entry.
            </p>
          </div>

          <div class="field">
            <label class="label">Notes (optional)</label>
            <textarea
              class="textarea"
              rows={4}
              value={notes}
              onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
              placeholder="Additional notes, username, URLs..."
            />
          </div>

          {error && <p class="error-msg">{error}</p>}

          <div class="entry-form-actions">
            <button type="button" class="btn" onClick={onCancel}>
              <X size={16} style={{ marginRight: '6px' }} /> Cancel
            </button>
            <button
              type="submit"
              class="btn btn-primary"
              disabled={!name.trim() || saving}
            >
              {saving ? (
                <><span class="spinner" /> Saving...</>
              ) : (
                <><Save size={16} style={{ marginRight: '6px' }} /> Save</>
              )}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
