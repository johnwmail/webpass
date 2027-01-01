import { useState, useCallback, useRef, useEffect } from 'preact/hooks';
import { session } from '../lib/session';
import { getAccount } from '../lib/storage';
import { openEntryBlob } from '../lib/entryCrypto';
import {
  decryptPrivateKey,
  decryptBinaryVerified,
  WrongKeyError,
  InvalidSignatureError,
  UnsignedEntryError,
  type EntrySignature,
} from '../lib/crypto';
import { awaitPolicySync } from '../lib/policy';
import { isSigningEnabled } from '../lib/signing';
import { splitEntryContent } from '../lib/otp';
import { useClipboard } from './useClipboard';
import { useKeyLock } from './useKeyLock';

export interface EntryState {
  content: { password: string; notes: string } | null;
  rawContent: string;
  decrypting: boolean;
  error: string;
  needsReencrypt: boolean;
  copied: boolean;
  confirmDelete: boolean;
  deleteLoading: boolean;
  autoHidden: boolean;
  /** Result of the signature check for the decrypted entry (null until decrypted). */
  signature: EntrySignature | null;
  /** Whether entry signing is enabled on this device (unsigned entries then deserve a warning). */
  signingEnabled: boolean;
  /** The entry was refused because of its signature (invalid, or unsigned under strict mode). */
  signatureBlocked: boolean;
}

export function useEntry(path: string, onEdit: () => void, onDelete: () => void) {
  const [state, setState] = useState<EntryState>({
    content: null,
    rawContent: '',
    // With a cached key the entry opens by itself (see EntryDetail). Start in
    // the decrypting state so the Decrypt prompt is never painted first.
    decrypting: !!session.getCachedPrivateKey(),
    error: '',
    needsReencrypt: false,
    copied: false,
    confirmDelete: false,
    deleteLoading: false,
    autoHidden: false,
    signature: null,
    signingEnabled: false,
    signatureBlocked: false,
  });

  const copyTimerRef = useRef<number | null>(null);

  const parseEntryContent = (text: string) => {
    // The pass-otp URI is rendered by OTPDisplay, not as a note.
    const { password, notes } = splitEntryContent(text);
    return { password, notes };
  };

  const handleDecrypt = useCallback(async (passphrase: string) => {
    setState(s => ({ ...s, decrypting: true, error: '', needsReencrypt: false, signatureBlocked: false }));
    try {
      const fp = session.fingerprint;
      if (!fp || !session.api) throw new Error('Not logged in');

      // The account policy may switch strict mode on; don't open entries before it is applied.
      await awaitPolicySync();
      const account = await getAccount(fp);
      if (!account) throw new Error('Account not found');
      let privateKey = session.getCachedPrivateKey();
      if (!privateKey) {
        privateKey = await decryptPrivateKey(account.privateKey, passphrase);
        session.setCachedPrivateKey(privateKey);
      }

      const rawBlob = await session.api.getEntry(path);
      const encrypted = await openEntryBlob(rawBlob);
      // A signature that is present but does not verify blocks the entry.
      // Missing signatures are reported to the UI, or block the entry when
      // strict signing is on.
      const { text: decrypted, signature } = await decryptBinaryVerified(
        encrypted,
        privateKey,
        account.publicKey,
        { requireSignature: !!account.strictSigning }
      );

      setState(s => ({
        ...s,
        content: parseEntryContent(decrypted),
        rawContent: decrypted,
        signature,
        signingEnabled: isSigningEnabled(account),
      }));
    } catch (e: any) {
      if (e instanceof WrongKeyError) {
        setState(s => ({ ...s, needsReencrypt: true }));
      } else {
        const signatureBlocked =
          e instanceof InvalidSignatureError || e instanceof UnsignedEntryError;
        setState(s => ({ ...s, error: e.message || 'Decryption failed', signatureBlocked }));
      }
    }
    setState(s => ({ ...s, decrypting: false }));
  }, [path]);

  const handleReencryptComplete = useCallback(() => {
    setState(s => ({
      ...s,
      needsReencrypt: false,
      content: null,
      rawContent: '',
      error: '',
      signature: null,
    }));
  }, []);

  // Drop the decrypted entry from memory as soon as the PGP key locks.
  useKeyLock(() => {
    setState(s => {
      if (!s.content && !s.rawContent) return s;
      return { ...s, content: null, rawContent: '', autoHidden: false, signature: null };
    });
  });

  const { copied: clipboardCopied, copyToClipboard } = useClipboard({ clearAfterMs: 45000 });

  // Reset decrypted state when path changes or unmounts to clear memory
  useEffect(() => {
    setState({
      content: null,
      rawContent: '',
      decrypting: false,
      error: '',
      needsReencrypt: false,
      copied: false,
      confirmDelete: false,
      deleteLoading: false,
      autoHidden: false,
      signature: null,
      signingEnabled: false,
      signatureBlocked: false,
    });
  }, [path]);

  const copyPassword = useCallback(async () => {
    if (!state.content?.password) return;
    await copyToClipboard(state.content.password);
    setState(s => ({ ...s, copied: true }));
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setState(s => ({ ...s, copied: false }));
    }, 2000);
  }, [state.content?.password, copyToClipboard]);

  const handleDelete = useCallback(async () => {
    if (!state.confirmDelete) {
      setState(s => ({ ...s, confirmDelete: true }));
      return;
    }

    setState(s => ({ ...s, deleteLoading: true, error: '' }));
    try {
      await session.api?.deleteEntry(path);
      onDelete();
    } catch (e: any) {
      setState(s => ({ ...s, error: e.message || 'Delete failed' }));
    }
    setState(s => ({ ...s, deleteLoading: false }));
  }, [path, state.confirmDelete, onDelete]);

  const cancelDelete = useCallback(() => {
    setState(s => ({ ...s, confirmDelete: false }));
  }, []);

  const showError = useCallback(() => {
    return state.error;
  }, [state.error]);

  /**
   * Download the stored entry exactly as the server has it (still encrypted),
   * e.g. to inspect one that was blocked with `gpg --decrypt`.
   */
  const downloadRaw = useCallback(async () => {
    try {
      if (!session.api) throw new Error('Not logged in');
      const blob = await session.api.getEntry(path);
      const url = URL.createObjectURL(new Blob([blob as BlobPart], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${path.split('/').pop() || 'entry'}.gpg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e: any) {
      setState(s => ({ ...s, error: e.message || 'Download failed' }));
    }
  }, [path]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  return {
    state,
    handleDecrypt,
    handleReencryptComplete,
    copyPassword,
    handleDelete,
    cancelDelete,
    showError,
    downloadRaw,
  };
}
