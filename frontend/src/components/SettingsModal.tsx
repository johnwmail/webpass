import { useState, useRef, useEffect } from 'preact/hooks';
import { session } from '../lib/session';
import { getAccount, deleteAccount as deleteAccountFromDB, saveAccount, aesDecryptWithFallback, aesEncrypt } from '../lib/storage';
import { decryptPAT, decryptPrivateKey, changePrivateKeyPassphrase, upgradeKeyProtection, getKeyProtection, type KeyProtection } from '../lib/crypto';
import { startRegistration, startAuthentication } from '@simplewebauthn/browser';
import QRCode from 'qrcode';
import { GitSync } from './GitSync';
import { ImportDialog } from './ImportDialog';
import { KeyTransferModal } from './KeyTransferModal';
import { SigningSettings } from './SigningSettings';
import { VERSION as FRONTEND_VERSION, COMMIT as FRONTEND_COMMIT, BUILD_TIME as FRONTEND_BUILD_TIME } from '../lib/version';

interface Props {
  onClose: () => void;
  onLock: () => void;
  onEntriesChanged?: () => void;
}

export function SettingsModal({ onClose, onLock, onEntriesChanged }: Props) {
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Account name (label) state
  const [accountLabel, setAccountLabel] = useState('');
  const [isEditingLabel, setIsEditingLabel] = useState(false);
  const [labelLoading, setLabelLoading] = useState(false);
  const [labelError, setLabelError] = useState('');

  // Passphrase prompt for delete operations
  const [showDeletePrompt, setShowDeletePrompt] = useState<'local' | 'full' | null>(null);
  const [deletePassphrase, setDeletePassphrase] = useState('');
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteMfaCode, setDeleteMfaCode] = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);

  // Version state
  const [backendVersion, setBackendVersion] = useState<{ version: string; commit: string; build_time: string } | null>(null);
  const [versionError, setVersionError] = useState<string | null>(null);

  // 2FA state
  const [totpSecret, setTotpSecret] = useState('');
  const [totpUrl, setTotpUrl] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [totpLoading, setTotpLoading] = useState(false);
  const [totpConfirmed, setTotpConfirmed] = useState(false);
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [showDisable2fa, setShowDisable2fa] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [disableLoading, setDisableLoading] = useState(false);
  const [disableError, setDisableError] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [show2faSetup, setShow2faSetup] = useState(false);
  const [reauthPassword, setReauthPassword] = useState('');
  const qrRef = useRef<HTMLCanvasElement>(null);

  // Passkey state
  const [passkeys, setPasskeys] = useState<Array<{
    id: number;
    name: string;
    created_at: string;
    last_used_at: string | null;
  }>>([]);
  const [passkeysAvailable, setPasskeysAvailable] = useState(false);
  const [passkeyPassword, setPasskeyPassword] = useState('');
  const [passkeyName, setPasskeyName] = useState('');
  const [passkeyCurrentCode, setPasskeyCurrentCode] = useState('');
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [passkeyError, setPasskeyError] = useState('');

  // Import state
  const [showImport, setShowImport] = useState(false);
  const [showKeyTransfer, setShowKeyTransfer] = useState(false);

  // Git sync state
  const [showGitSync, setShowGitSync] = useState(false);
  const [gitInitialAction, setGitInitialAction] = useState<'merge' | null>(null);
  const [gitConfigured, setGitConfigured] = useState(false);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState('');
  const [gitSuccess, setGitSuccess] = useState('');
  
  // PAT passphrase prompt state
  const [showPassphrasePrompt, setShowPassphrasePrompt] = useState(false);
  const [patPassphrase, setPatPassphrase] = useState('');
  const [patAction, setPatAction] = useState<'push' | 'pull' | null>(null);
  const [patLoading, setPatLoading] = useState(false);
  const patPassphraseInputRef = useRef<HTMLInputElement>(null);
  const pendingGitTokenRef = useRef('');
  const [gitConfirmAction, setGitConfirmAction] = useState<'push' | 'pull' | null>(null);
  const [gitConflict, setGitConflict] = useState<{ action: 'push' | 'pull'; message: string } | null>(null);

  // Focus the passphrase field when the prompt opens (push/pull). The modal is
  // mounted on demand, so the browser's autofocus handling is not reliable.
  useEffect(() => {
    if (showPassphrasePrompt) {
      patPassphraseInputRef.current?.focus();
    }
  }, [showPassphrasePrompt]);

  // Password change state
  const [showPasswordChange, setShowPasswordChange] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordMfaCode, setPasswordMfaCode] = useState('');
  const [passwordChangeLoading, setPasswordChangeLoading] = useState(false);

  // PGP passphrase change state
  const [showPgpPassphraseChange, setShowPgpPassphraseChange] = useState(false);
  const [keyProtection, setKeyProtection] = useState<KeyProtection | null>(null);
  const [currentPgpPassphrase, setCurrentPgpPassphrase] = useState('');
  const [newPgpPassphrase, setNewPgpPassphrase] = useState('');
  const [confirmPgpPassphrase, setConfirmPgpPassphrase] = useState('');
  const [pgpPassphraseLoading, setPgpPassphraseLoading] = useState(false);
  const [pgpPassphraseError, setPgpPassphraseError] = useState('');
  // Upgrade of a legacy (iterated S2K) key to Argon2id with the same passphrase
  const [showUpgradeProtection, setShowUpgradeProtection] = useState(false);
  const [upgradePassphrase, setUpgradePassphrase] = useState('');
  const [upgradeLoading, setUpgradeLoading] = useState(false);
  const [upgradeError, setUpgradeError] = useState('');

  const fp = session.fingerprint || '';
  const apiUrl = session.api?.baseUrl || '';

  const formatFp = (f: string) => f.toUpperCase().replace(/(.{4})/g, '$1 ').trim();

  const refreshPasskeys = async () => {
    if (!session.api) return;
    try {
      const res = await session.api.listPasskeys();
      setPasskeys(res.credentials || []);
      setPasskeysAvailable(true);
    } catch {
      setPasskeysAvailable(false);
    }
  };

  useEffect(() => {
    refreshPasskeys();
  }, []);

  // Fetch backend version
  useEffect(() => {
    if (session.api) {
      session.api.fetchVersion()
        .then(setBackendVersion)
        .catch((err) => {
          console.error('Version fetch error:', err);
          setVersionError(err.message || 'Failed to fetch version');
        });
    }
  }, []);

  // Fetch current account label
  useEffect(() => {
    const loadAccountLabel = async () => {
      const account = await getAccount(fp);
      if (account) {
        setAccountLabel(account.label || '');
      }
    };
    loadAccountLabel();
  }, [fp]);

  const refreshGitStatus = async () => {
    if (!session.api) return;
    try {
      const status = await session.api.getGitStatus();
      setGitConfigured(
        !!(status.configured && (status.has_encrypted_pat || status.has_encrypted_ssh_key))
      );
    } catch {
      // Ignore errors - git not configured
    }
  };

  // Fetch git sync status
  useEffect(() => {
    void refreshGitStatus();
  }, []);

  // Fetch 2FA status so Settings reflects an account that enabled it earlier
  // (the enable flow used to be shown even when it was already on).
  useEffect(() => {
    if (!session.api) return;
    session.api
      .getTOTPStatus()
      .then((status) => setTotpEnabled(!!status.enabled))
      .catch(() => { });
  }, []);

  // QR code rendering
  useEffect(() => {
    if (totpUrl && qrRef.current) {
      QRCode.toCanvas(qrRef.current, totpUrl, {
        width: 200,
        margin: 2,
        color: { dark: '#000000', light: '#ffffff' },
      }).catch(() => { });
    }
  }, [totpUrl]);

  // Export public key
  const exportPublicKey = async () => {
    const account = await getAccount(fp);
    if (!account) return;
    const blob = new Blob([account.publicKey], { type: 'text/plain' });
    downloadBlob(blob, `webpass-public-${fp.slice(0, 8)}.asc`);
  };

  // Export private key
  const exportPrivateKey = async () => {
    const account = await getAccount(fp);
    if (!account) return;
    const blob = new Blob([account.privateKey], { type: 'text/plain' });
    downloadBlob(blob, `webpass-private-${fp.slice(0, 8)}.asc`);
  };

  // Export all entries
  const exportAll = async () => {
    setError('');
    try {
      if (!session.api) throw new Error('Not logged in');
      const blob = await session.api.exportAll();
      downloadBlob(blob, 'password-store.tar.gz');
      setSuccess('Export complete');
      setTimeout(() => setSuccess(''), 3000);
    } catch (e: any) {
      setError(e.message || 'Export failed');
    }
  };

  // Import archive - now opens ImportDialog
  const handleImportClick = () => {
    setShowImport(true);
  };

  const handleImportSuccess = (imported: number) => {
    setSuccess(`Imported ${imported} entries`);
    setTimeout(() => setSuccess(''), 5000);
    // Reload entries in main app
    onEntriesChanged?.();
  };

  // Git sync handlers
  const fetchAndDecryptPAT = async (passphrase: string): Promise<string | null> => {
    try {
      if (!session.api) return null;
      const config = await session.api.getGitConfig();
      if (!config.encrypted_pat) return null;
      
      let decryptedKey = session.getCachedPrivateKey();
      if (!decryptedKey) {
        const account = await getAccount(fp);
        if (!account) return null;
        
        const openpgp = await import('openpgp');
        const privateKey = await openpgp.readPrivateKey({ armoredKey: account.privateKey });
        decryptedKey = await openpgp.decryptKey({ privateKey, passphrase });
        session.setCachedPrivateKey(decryptedKey);
      }
      
      const decryptedPAT = await decryptPAT(config.encrypted_pat, decryptedKey);
      return decryptedPAT;
    } catch (e: any) {
      throw new Error('Failed to decrypt PAT: ' + (e.message || 'Unknown error'));
    }
  };

  const runInlineGitAction = async (
    action: 'push' | 'pull',
    pat: string,
    force: boolean
  ): Promise<'ok' | 'conflict'> => {
    if (!session.api) throw new Error('Not logged in');
    pendingGitTokenRef.current = pat;
    try {
      if (action === 'push') {
        await session.api.gitPush(pat, force);
        setGitSuccess('Push successful!');
      } else {
        await session.api.gitPull(pat, force);
        setGitSuccess('Pull successful!');
      }
    } catch (e: any) {
      if (e?.code === 'sync_conflict') {
        // Keep the decrypted PAT so "Force" can retry without asking again.
        setGitConflict({ action, message: e.message || 'Sync conflict' });
        return 'conflict';
      }
      pendingGitTokenRef.current = '';
      throw e;
    }
    setTimeout(() => setGitSuccess(''), 3000);
    setGitConflict(null);
    pendingGitTokenRef.current = '';
    onEntriesChanged?.();
    return 'ok';
  };

  const handlePassphraseSubmit = async () => {
    if (!patPassphrase || !patAction) return;
    const action = patAction;

    setPatLoading(true);
    setGitError('');

    try {
      const pat = await fetchAndDecryptPAT(patPassphrase);
      if (!pat) {
        setGitError('PAT decryption failed');
        setPatLoading(false);
        setShowPassphrasePrompt(false);
        return;
      }

      await runInlineGitAction(action, pat, false);
      setShowPassphrasePrompt(false);
      setPatPassphrase('');
      setPatAction(null);
    } catch (e: any) {
      setGitError(e.message || (action === 'push' ? 'Push failed' : 'Pull failed'));
    }
    setPatLoading(false);
  };

  const handleForceGitAction = async () => {
    if (!gitConflict) return;
    const token = pendingGitTokenRef.current;
    const action = gitConflict.action;
    if (!token) {
      setGitConflict(null);
      setGitError('Please try the sync again');
      return;
    }
    setPatLoading(true);
    setGitError('');
    try {
      const outcome = await runInlineGitAction(action, token, true);
      if (outcome === 'ok') setGitConflict(null);
    } catch (e: any) {
      setGitConflict(null);
      setGitError(e.message || (action === 'push' ? 'Push failed' : 'Pull failed'));
    }
    setPatLoading(false);
  };

  const handleGitPush = () => {
    setGitError('');
    setGitSuccess('');
    setGitConflict(null);
    setGitConfirmAction('push');
  };

  const handleGitPull = () => {
    setGitError('');
    setGitSuccess('');
    setGitConflict(null);
    setGitConfirmAction('pull');
  };

  const confirmGitAction = () => {
    const action = gitConfirmAction;
    setGitConfirmAction(null);
    if (!action) return;
    setPatAction(action);
    setPatPassphrase('');
    setGitError('');
    setShowPassphrasePrompt(true);
  };

  // Step-up verification with an existing passkey when the account has
  // passkeys but no TOTP code can be supplied (passkey-only accounts).
  const verifyWithPasskey = async (password: string): Promise<string> => {
    if (!session.api) throw new Error('Not logged in');
    const begin = await session.api.webauthnReauthBegin(password);
    const assertion = await startAuthentication({ optionsJSON: begin.options as any });
    const result = await session.api.webauthnReauthFinish(begin.challenge_id, assertion);
    if (!result.mfa_reauth_token) throw new Error('Passkey verification failed');
    return result.mfa_reauth_token;
  };

  // Setup 2FA
  const initTOTP = async () => {
    if (!session.api || !reauthPassword) return;
    setTotpLoading(true);
    setError('');
    try {
      const result = await session.api.setupTOTP(reauthPassword);
      setTotpSecret(result.secret);
      setTotpUrl(result.url);
      setShow2faSetup(true);
    } catch (e: any) {
      setError(e.message || 'TOTP setup failed');
    }
    setTotpLoading(false);
  };

  const confirmTOTP = async () => {
    if (!session.api || !totpSecret || !totpCode || !reauthPassword) return;
    setTotpLoading(true);
    setError('');
    try {
      let reauthToken: string | undefined;
      if (!totpEnabled && passkeys.length > 0) {
        reauthToken = await verifyWithPasskey(reauthPassword);
      }
      const result = await session.api.confirmTOTP(totpSecret, totpCode, reauthPassword, undefined, reauthToken);
      session.updateSession({ expiresAt: result.expires_at });
      setRecoveryCodes(result.recovery_codes || []);
      setTotpConfirmed(true);
      setTotpEnabled(true);
      setSuccess('2FA enabled successfully');
      setTimeout(() => setSuccess(''), 3000);
    } catch (e: any) {
      setError(e.message || 'Invalid code');
    }
    setTotpLoading(false);
  };

  const handleDisableTOTP = async () => {
    if (!session.api) return;
    setDisableError('');
    if (!disablePassword || !disableCode) {
      setDisableError('Enter your login password and an authenticator or recovery code');
      return;
    }
    setDisableLoading(true);
    try {
      await session.api.disableTOTP(disablePassword, disableCode);
      setTotpEnabled(false);
      setTotpConfirmed(false);
      setShowDisable2fa(false);
      setDisablePassword('');
      setDisableCode('');
      setSuccess('2FA disabled. You can enable it again at any time.');
      setTimeout(() => setSuccess(''), 8000);
    } catch (e: any) {
      setDisableError(e.message || 'Could not disable 2FA');
    }
    setDisableLoading(false);
  };

  const addPasskey = async () => {
    if (!session.api || !passkeyPassword) return;
    if (totpEnabled && !passkeyCurrentCode.trim()) {
      setPasskeyError('Enter an existing authenticator or recovery code');
      return;
    }
    setPasskeyLoading(true);
    setPasskeyError('');
    try {
      let reauthToken: string | undefined;
      if (!totpEnabled && passkeys.length > 0) {
        reauthToken = await verifyWithPasskey(passkeyPassword);
      }
      const begin = await session.api.webauthnRegisterBegin(
        passkeyPassword,
        totpEnabled ? passkeyCurrentCode.trim() : undefined,
        reauthToken
      );
      const credential = await startRegistration({ optionsJSON: begin.options as any });
      await session.api.webauthnRegisterFinish(begin.challenge_id, credential, passkeyName);
      setPasskeyName('');
      setPasskeyPassword('');
      setPasskeyCurrentCode('');
      setSuccess('Passkey added');
      setTimeout(() => setSuccess(''), 3000);
      await refreshPasskeys();
    } catch (e: any) {
      setPasskeyError(e.message || 'Failed to add passkey');
    }
    setPasskeyLoading(false);
  };

  const removePasskey = async (id: number) => {
    if (!session.api || !passkeyPassword) {
      setPasskeyError('Enter your login password to remove a passkey');
      return;
    }
    if (totpEnabled && !passkeyCurrentCode.trim()) {
      setPasskeyError('Enter an existing authenticator or recovery code');
      return;
    }
    setPasskeyLoading(true);
    setPasskeyError('');
    try {
      let reauthToken: string | undefined;
      if (!totpEnabled && passkeys.length > 0) {
        reauthToken = await verifyWithPasskey(passkeyPassword);
      }
      await session.api.deletePasskey(
        id,
        passkeyPassword,
        totpEnabled ? passkeyCurrentCode.trim() : undefined,
        reauthToken
      );
      setPasskeyCurrentCode('');
      setSuccess('Passkey removed');
      setTimeout(() => setSuccess(''), 3000);
      await refreshPasskeys();
    } catch (e: any) {
      setPasskeyError(e.message || 'Failed to remove passkey');
    }
    setPasskeyLoading(false);
  };

  useEffect(() => {
    const fp = session.fingerprint;
    if (!fp) return;
    getAccount(fp)
      .then((a) => (a ? getKeyProtection(a.privateKey) : null))
      .then((p) => {
        if (p) setKeyProtection(p);
      })
      .catch(() => {});
  }, []);

  const handleChangePgpPassphrase = async () => {
    setPgpPassphraseError('');
    if (!currentPgpPassphrase || !newPgpPassphrase || !confirmPgpPassphrase) {
      setPgpPassphraseError('All passphrase fields are required');
      return;
    }
    if (newPgpPassphrase.length < 12) {
      setPgpPassphraseError('New passphrase must be at least 12 characters');
      return;
    }
    if (newPgpPassphrase !== confirmPgpPassphrase) {
      setPgpPassphraseError('New passphrases do not match');
      return;
    }
    const fp = session.fingerprint;
    if (!fp) {
      setPgpPassphraseError('Not logged in');
      return;
    }
    setPgpPassphraseLoading(true);
    try {
      const account = await getAccount(fp);
      if (!account) throw new Error('Account not found');
      const newKey = await changePrivateKeyPassphrase(
        account.privateKey,
        currentPgpPassphrase,
        newPgpPassphrase
      );
      await saveAccount({ ...account, privateKey: newKey });
      session.clearPrivateKey();
      setShowPgpPassphraseChange(false);
      setCurrentPgpPassphrase('');
      setNewPgpPassphrase('');
      setConfirmPgpPassphrase('');
      setKeyProtection('argon2');
      setSuccess('PGP passphrase changed. Other devices and exported backups still use the old passphrase — re-export and update them.');
      setTimeout(() => setSuccess(''), 8000);
    } catch (e: any) {
      const msg = e?.message || 'Failed to change PGP passphrase';
      setPgpPassphraseError(
        /decrypt|passphrase|session key|armor/i.test(msg)
          ? 'Invalid current PGP passphrase'
          : msg
      );
    }
    setPgpPassphraseLoading(false);
  };

  const handleUpgradeProtection = async () => {
    setUpgradeError('');
    const fp = session.fingerprint;
    if (!fp) {
      setUpgradeError('Not logged in');
      return;
    }
    if (!upgradePassphrase) {
      setUpgradeError('Enter your current PGP passphrase');
      return;
    }
    setUpgradeLoading(true);
    try {
      const account = await getAccount(fp);
      if (!account) throw new Error('Account not found');
      const newKey = await upgradeKeyProtection(account.privateKey, upgradePassphrase);
      await saveAccount({ ...account, privateKey: newKey });
      session.clearPrivateKey();
      setKeyProtection('argon2');
      setShowUpgradeProtection(false);
      setUpgradePassphrase('');
      setSuccess('Key protection upgraded to Argon2id. Your passphrase is unchanged; other devices and exported backups still use the old protection until you re-export or re-transfer the key.');
      setTimeout(() => setSuccess(''), 8000);
    } catch (e: any) {
      const msg = e?.message || 'Failed to upgrade key protection';
      setUpgradeError(
        /decrypt|passphrase|session key|armor/i.test(msg) ? 'Invalid current PGP passphrase' : msg
      );
    }
    setUpgradeLoading(false);
  };

  // Change password
  const handleChangePassword = async () => {
    if (!session.api) return;
    if (newPassword !== confirmPassword) {
      setError('New passwords do not match');
      return;
    }
    if (!currentPassword || !newPassword) {
      setError('All password fields are required');
      return;
    }
    if (totpEnabled && !passwordMfaCode.trim()) {
      setError('Enter an existing 2FA code to change your password');
      return;
    }

    setPasswordChangeLoading(true);
    setError('');
    try {
      // Get current account to re-encrypt API URL with new password
      const account = await getAccount(fp);
      if (!account) {
        throw new Error('Account not found');
      }

      // Decrypt API URL with current password (also validates it locally).
      // Legacy 100k-iteration data is transparently accepted.
      const { plaintext: apiUrl } = await aesDecryptWithFallback(
        account.apiUrlEncrypted,
        currentPassword,
        account.apiUrlSalt,
        account.apiUrlIv
      );

      // Re-encrypt API URL with new password (not persisted yet)
      const newEncrypted = await aesEncrypt(apiUrl, newPassword);

      // Change the password on the server first. If it fails, the locally
      // stored data still uses the old (valid) password.
      let reauthToken: string | undefined;
      if (!totpEnabled && passkeys.length > 0) {
        reauthToken = await verifyWithPasskey(currentPassword);
      }
      await session.api.changePassword(
        currentPassword,
        newPassword,
        totpEnabled ? passwordMfaCode.trim() : undefined,
        reauthToken
      );

      // Save updated account to IndexedDB
      await saveAccount({
        ...account,
        apiUrlEncrypted: newEncrypted.encrypted,
        apiUrlSalt: newEncrypted.salt,
        apiUrlIv: newEncrypted.iv,
      });

      setSuccess('Password changed successfully. Please login with your new password.');

      // Clear password fields
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordMfaCode('');
      setShowPasswordChange(false);

      // Close settings modal after a short delay to show success message
      setTimeout(() => {
        onLock();
      }, 1500);
    } catch (e: any) {
      setError(e.message || 'Password change failed');
    }
    setPasswordChangeLoading(false);
  };

  // Delete local data only (IndexedDB)
  const handleDeleteLocalData = async () => {
    if (!showDeletePrompt) {
      setShowDeletePrompt('local');
      return;
    }
    setDeleteLoading(true);
    setError('');
    try {
      // Verify PGP passphrase by attempting to decrypt private key
      const account = await getAccount(fp);
      if (!account) {
        throw new Error('Account not found');
      }
      await decryptPrivateKey(account.privateKey, deletePassphrase);
      // Delete from IndexedDB
      await deleteAccountFromDB(fp);
      console.info('Clear Local Data: account removed from IndexedDB and sessionStorage', 'fingerprint', fp, 'label', account.label || '(unnamed)');
      setSuccess('Local data cleared');
      setShowDeletePrompt(null);
      setDeletePassphrase(''); setDeletePassword('');
      setTimeout(() => setSuccess(''), 3000);
      onLock();
    } catch (e: any) {
      setError(e.message || 'Delete failed');
    }
    setDeleteLoading(false);
  };

  // Delete full account (server + local)
  const handleDeleteFullAccount = async () => {
    if (!showDeletePrompt) {
      setShowDeletePrompt('full');
      return;
    }
    setDeleteLoading(true);
    setError('');
    try {
      // Verify PGP passphrase by attempting to decrypt private key
      const account = await getAccount(fp);
      if (!account) {
        throw new Error('Account not found');
      }
      await decryptPrivateKey(account.privateKey, deletePassphrase);
      if (totpEnabled && !deleteMfaCode.trim()) {
        throw new Error('Enter an existing 2FA code to delete your account');
      }
      // Call backend to delete account (requires the login password and, when
      // MFA is enabled, proof of the existing second factor).
      if (session.api) {
        let reauthToken: string | undefined;
        if (!totpEnabled && passkeys.length > 0) {
          reauthToken = await verifyWithPasskey(deletePassword);
        }
        await session.api.deleteAccount(
          deletePassword,
          totpEnabled ? deleteMfaCode.trim() : undefined,
          reauthToken
        );
      }
      // Delete from IndexedDB
      await deleteAccountFromDB(fp);
      console.info('Permanently Delete Account: server DB + IndexedDB + sessionStorage cleared', 'fingerprint', fp, 'label', account.label || '(unnamed)');
      setSuccess('Account permanently deleted');
      setShowDeletePrompt(null);
      setDeletePassphrase(''); setDeletePassword(''); setDeleteMfaCode('');
      setTimeout(() => setSuccess(''), 5000);
      onLock();
    } catch (e: any) {
      setError(e.message || 'Delete failed');
    }
    setDeleteLoading(false);
  };

  // Logout (onLock revokes the server session, then clears local state)
  const handleLogout = () => {
    onLock();
  };

  const downloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Save account label
  const handleSaveLabel = async () => {
    setLabelLoading(true);
    setLabelError('');
    try {
      const account = await getAccount(fp);
      if (!account) {
        throw new Error('Account not found');
      }
      await saveAccount({
        ...account,
        label: accountLabel.trim() || undefined,
      });
      setSuccess('Account name updated');
      setTimeout(() => setSuccess(''), 3000);
      setIsEditingLabel(false);
    } catch (e: any) {
      setLabelError(e.message || 'Failed to update account name');
    }
    setLabelLoading(false);
  };

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal" style="max-width: 520px;" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>⚙️ Settings</h2>
          <button class="btn btn-ghost btn-icon" onClick={onClose}>✕</button>
        </div>
        <div class="modal-body">
          {error && <p class="error-msg" style="margin-bottom: 12px;">{error}</p>}
          {success && <p class="success-msg" style="margin-bottom: 12px;">{success}</p>}

          {/* Account info */}
          <div class="settings-section">
            <h3>Account</h3>
            <div class="settings-row">
              <span class="label-text">Account Name</span>
              {isEditingLabel ? (
                <div style="display: flex; gap: 8px; align-items: center;">
                  <input
                    class="input"
                    type="text"
                    value={accountLabel}
                    onInput={(e) => setAccountLabel((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && accountLabel) {
                        handleSaveLabel();
                      } else if (e.key === 'Escape') {
                        setIsEditingLabel(false);
                        getAccount(fp).then(acc => setAccountLabel(acc?.label || ''));
                        setLabelError('');
                      }
                    }}
                    placeholder="Enter account name"
                    disabled={labelLoading}
                    autofocus
                    style="width: 200px;"
                  />
                  <button
                    class="btn btn-primary btn-sm"
                    onClick={handleSaveLabel}
                    disabled={labelLoading || !accountLabel.trim()}
                  >
                    {labelLoading ? <span class="spinner" /> : '✓'}
                  </button>
                  <button
                    class="btn btn-ghost btn-sm"
                    onClick={() => {
                      setIsEditingLabel(false);
                      getAccount(fp).then(acc => setAccountLabel(acc?.label || ''));
                      setLabelError('');
                    }}
                    disabled={labelLoading}
                  >
                    ✕
                  </button>
                </div>
              ) : (
                <>
                  <span class="value-text" title={accountLabel || 'Not set'} style="max-width: 200px;">
                    {accountLabel || 'Not set'}
                  </span>
                  <button
                    class="btn btn-ghost btn-sm"
                    onClick={() => setIsEditingLabel(true)}
                    disabled={labelLoading}
                    title="Edit account name"
                    aria-label="Edit account name"
                  >
                    ✎
                  </button>
                </>
              )}
            </div>
            {labelError && <p class="error-msg" style="margin-top: 8px;">{labelError}</p>}
            <div class="settings-row">
              <span class="label-text">Fingerprint</span>
              <span class="value-text" title={fp}>{formatFp(fp)}</span>
            </div>
            <div class="settings-row">
              <span class="label-text">Key Type</span>
              <span class="value-text">ECC Curve25519</span>
            </div>
            <div class="settings-row">
              <span class="label-text">API Server</span>
              <span class="value-text" title={apiUrl}>{apiUrl}</span>
            </div>
          </div>

          {/* Version info */}
          <div class="settings-section">
            <h3>Version</h3>
            <div class="version-details">
              <div class="version-block">
                <div class="version-label">Frontend</div>
                <div class="version-row">
                  <span class="version-meta-label">Version:</span>
                  <span class="version-value">{FRONTEND_VERSION}</span>
                </div>
                <div class="version-row">
                  <span class="version-meta-label">Commit:</span>
                  <span class="version-value">{FRONTEND_COMMIT}</span>
                </div>
                <div class="version-row">
                  <span class="version-meta-label">Built:</span>
                  <span class="version-value">{FRONTEND_BUILD_TIME}</span>
                </div>
              </div>
              {backendVersion ? (
                <div class="version-block">
                  <div class="version-label">Backend</div>
                  <div class="version-row">
                    <span class="version-meta-label">Version:</span>
                    <span class="version-value">{backendVersion.version}</span>
                  </div>
                  <div class="version-row">
                    <span class="version-meta-label">Commit:</span>
                    <span class="version-value">{backendVersion.commit}</span>
                  </div>
                  <div class="version-row">
                    <span class="version-meta-label">Built:</span>
                    <span class="version-value">{backendVersion.build_time}</span>
                  </div>
                  {backendVersion.commit !== FRONTEND_COMMIT && (
                    <div class="version-warning" title="Commit hashes differ">⚠️ Versions differ</div>
                  )}
                </div>
              ) : versionError ? (
                <div class="version-block">
                  <div class="version-label">Backend</div>
                  <div class="version-row">
                    <span class="version-meta-label">Version:</span>
                    <span class="version-value" style="color: var(--text-muted);">Unavailable</span>
                  </div>
                  <div class="version-error" style="margin-top: 8px; color: var(--danger); font-size: 12px;">
                    ⚠️ {versionError}
                  </div>
                </div>
              ) : (
                <div class="version-block">
                  <div class="version-label">Backend</div>
                  <div class="version-row">
                    <span class="version-meta-label">Version:</span>
                    <span class="version-value" style="color: var(--text-muted);">Loading...</span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* PGP Key Management */}
          <div class="settings-section">
            <h3>PGP Key Management</h3>
            <div class="settings-buttons">
              <button class="btn btn-sm" onClick={exportPublicKey}>
                📤 Export Public Key
              </button>
              <button class="btn btn-sm" onClick={exportPrivateKey}>
                📤 Export Private Key (encrypted)
              </button>
              {!showPgpPassphraseChange && (
                <button
                  class="btn btn-sm"
                  onClick={() => {
                    setShowPgpPassphraseChange(true);
                    setPgpPassphraseError('');
                    setCurrentPgpPassphrase('');
                    setNewPgpPassphrase('');
                    setConfirmPgpPassphrase('');
                  }}
                >
                  🔑 Change PGP Passphrase
                </button>
              )}
            </div>

            {keyProtection === 'iterated' && (
              <div
                data-testid="legacy-key-protection"
                style="margin-top: 12px; display: flex; flex-direction: column; gap: 8px; font-size: 12px;"
              >
                <p class="help-text" style="margin: 0;">
                  ⚠️ This key still uses the older iterated-S2K protection. Upgrade it to
                  Argon2id (your passphrase and entries stay the same). Exported private keys
                  then need GnuPG 2.5+ or another RFC 9580 tool.
                </p>
                {!showUpgradeProtection ? (
                  <div>
                    <button
                      class="btn btn-sm"
                      data-testid="upgrade-key-protection"
                      onClick={() => {
                        setShowUpgradeProtection(true);
                        setUpgradeError('');
                        setUpgradePassphrase('');
                      }}
                    >
                      🛡️ Upgrade to Argon2id
                    </button>
                  </div>
                ) : (
                  <div style="display: flex; flex-direction: column; gap: 8px;">
                    <input
                      class="input"
                      type="password"
                      data-testid="upgrade-passphrase"
                      value={upgradePassphrase}
                      onInput={(e) => { setUpgradePassphrase((e.target as HTMLInputElement).value); setUpgradeError(''); }}
                      placeholder="Current PGP passphrase"
                      autocomplete="one-time-code"
                      data-lpignore="true"
                      data-bwignore="true"
                      data-1p-ignore="true"
                      disabled={upgradeLoading}
                    />
                    {upgradeError && <p class="error-msg">{upgradeError}</p>}
                    <div style="display: flex; gap: 8px;">
                      <button
                        class="btn btn-primary btn-sm"
                        data-testid="confirm-upgrade-protection"
                        onClick={handleUpgradeProtection}
                        disabled={upgradeLoading || !upgradePassphrase}
                      >
                        {upgradeLoading ? <><span class="spinner" /> Upgrading...</> : 'Upgrade'}
                      </button>
                      <button
                        class="btn btn-ghost btn-sm"
                        onClick={() => { setShowUpgradeProtection(false); setUpgradePassphrase(''); setUpgradeError(''); }}
                        disabled={upgradeLoading}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {showPgpPassphraseChange && (
              <div style="margin-top: 12px; display: flex; flex-direction: column; gap: 12px;">
                <p class="help-text" style="font-size: 12px; margin: 0;">
                  The key and fingerprint stay the same. Other devices and exported
                  backups still use the old passphrase — re-export and update them.
                  Cancel any active device transfer first.
                </p>
                <p class="help-text" data-testid="argon2-note" style="font-size: 12px; margin: 0;">
                  The key is protected with Argon2id (hard to brute-force offline).
                  Exported private keys then need GnuPG 2.5+ or another RFC 9580 tool.
                </p>
                <div class="field">
                  <label class="label">Current PGP Passphrase</label>
                  <input
                    class="input"
                    type="password"
                    value={currentPgpPassphrase}
                    onInput={(e) => { setCurrentPgpPassphrase((e.target as HTMLInputElement).value); setPgpPassphraseError(''); }}
                    placeholder="Enter current PGP passphrase"
                    autocomplete="one-time-code"
                    data-lpignore="true"
                    data-bwignore="true"
                    data-1p-ignore="true"
                    disabled={pgpPassphraseLoading}
                  />
                </div>
                <div class="field">
                  <label class="label">New PGP Passphrase</label>
                  <input
                    class="input"
                    type="password"
                    value={newPgpPassphrase}
                    onInput={(e) => { setNewPgpPassphrase((e.target as HTMLInputElement).value); setPgpPassphraseError(''); }}
                    placeholder="Enter new PGP passphrase (12+ characters)"
                    autocomplete="one-time-code"
                    data-lpignore="true"
                    data-bwignore="true"
                    data-1p-ignore="true"
                    disabled={pgpPassphraseLoading}
                  />
                </div>
                <div class="field">
                  <label class="label">Confirm New PGP Passphrase</label>
                  <input
                    class="input"
                    type="password"
                    value={confirmPgpPassphrase}
                    onInput={(e) => { setConfirmPgpPassphrase((e.target as HTMLInputElement).value); setPgpPassphraseError(''); }}
                    placeholder="Confirm new PGP passphrase"
                    autocomplete="one-time-code"
                    data-lpignore="true"
                    data-bwignore="true"
                    data-1p-ignore="true"
                    disabled={pgpPassphraseLoading}
                  />
                </div>
                {pgpPassphraseError && <p class="error-msg">{pgpPassphraseError}</p>}
                <div style="display: flex; gap: 8px;">
                  <button
                    class="btn btn-primary btn-sm"
                    onClick={handleChangePgpPassphrase}
                    disabled={pgpPassphraseLoading || !currentPgpPassphrase || !newPgpPassphrase || !confirmPgpPassphrase}
                  >
                    {pgpPassphraseLoading ? <><span class="spinner" /> Changing...</> : '💾 Change Passphrase'}
                  </button>
                  <button
                    class="btn btn-ghost btn-sm"
                    onClick={() => {
                      setShowPgpPassphraseChange(false);
                      setCurrentPgpPassphrase('');
                      setNewPgpPassphrase('');
                      setConfirmPgpPassphrase('');
                      setPgpPassphraseError('');
                    }}
                    disabled={pgpPassphraseLoading}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>

          <SigningSettings />

          {/* Device transfer */}
          <div class="settings-section">
            <h3>📱 Device Transfer</h3>
            <p class="help-text" style="margin-bottom: 12px; font-size: 12px;">
              Move this account's encrypted PGP key to a new device with a 15-minute link.
              The server never sees your pairing code or PGP passphrase.
            </p>
            <button class="btn btn-sm" onClick={() => setShowKeyTransfer(true)}>
              Transfer to new device
            </button>
          </div>

          {/* Data */}
          <div class="settings-section">
            <h3>Data</h3>
            <div class="settings-buttons">
              <button class="btn btn-sm" onClick={exportAll}>
                📦 Export All (.tar.gz)
              </button>
              <button
                class="btn btn-sm"
                onClick={handleImportClick}
                disabled={!session.api}
                title={!session.api ? 'Please log in first' : ''}
              >
                📥 Import .password-store
              </button>
            </div>
          </div>

          {/* Git Sync */}
          <div class="settings-section">
            <h3>🔄 Git Sync</h3>
            <p class="help-text" style="margin-bottom: 12px;">
              {gitConfigured 
                ? 'Your passwords are synced to a private Git repository.'
                : 'Sync your encrypted passwords to a private Git repository.'}
            </p>
            {gitConfigured && (
              <div style="display: flex; gap: 8px; margin-bottom: 12px; align-items: center;">
                <button
                  class="btn btn-sm"
                  onClick={handleGitPush}
                  disabled={patLoading}
                  data-testid="settings-git-push-btn"
                >
                  {patLoading ? <><span class="spinner" /> Pushing...</> : '⬆️ Push'}
                </button>
                <button
                  class="btn btn-sm"
                  onClick={handleGitPull}
                  disabled={patLoading}
                  data-testid="settings-git-pull-btn"
                >
                  {patLoading ? <><span class="spinner" /> Pulling...</> : '⬇️ Pull'}
                </button>
                <button
                  class="btn btn-sm"
                  onClick={() => {
                    setGitInitialAction('merge');
                    setShowGitSync(true);
                  }}
                  disabled={patLoading}
                  data-testid="settings-git-merge-btn"
                >
                  🔀 Merge
                </button>
                <div style="flex: 1;" />
                <button class="btn btn-sm" onClick={() => setShowGitSync(true)}>
                  {showGitSync ? 'Configuring...' : '⚙️ Manage'}
                </button>
              </div>
            )}
            {!gitConfigured && (
              <button class="btn btn-sm" onClick={() => setShowGitSync(true)}>
                {showGitSync ? 'Configuring...' : '⚙️ Configure Git Sync'}
              </button>
            )}
            {gitConfirmAction && (
              <div class="notice notice-warning" data-testid="settings-git-confirm-box" style="margin-bottom: 12px;">
                <div>
                  <strong>
                    {gitConfirmAction === 'push'
                      ? 'Overwrite the remote branch?'
                      : 'Replace all local entries?'}
                  </strong>
                  <p style="font-size: 12px; margin: 6px 0 12px;">
                    {gitConfirmAction === 'push'
                      ? 'Push replaces the remote branch with your local entries. Newer commits from other devices or pass will be overwritten.'
                      : 'Pull deletes every entry stored on this server and replaces them with the repository contents. Unpushed local changes will be lost.'}
                  </p>
                  <div style="display: flex; gap: 8px;">
                    <button
                      class="btn btn-primary btn-sm"
                      onClick={confirmGitAction}
                      data-testid={`settings-git-confirm-${gitConfirmAction}`}
                    >
                      {gitConfirmAction === 'push' ? 'Confirm Push' : 'Confirm Pull'}
                    </button>
                    <button class="btn btn-ghost btn-sm" onClick={() => setGitConfirmAction(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            )}
            {gitConflict && (
              <div class="notice notice-warning" data-testid="settings-git-conflict-box" style="margin-bottom: 12px;">
                <div>
                  <strong>Sync conflict</strong>
                  <p style="font-size: 12px; margin: 6px 0 12px;">{gitConflict.message}</p>
                  <div style="display: flex; gap: 8px;">
                    <button
                      class="btn btn-danger btn-sm"
                      onClick={handleForceGitAction}
                      disabled={patLoading}
                      data-testid="settings-git-force-action"
                    >
                      Force {gitConflict.action} anyway
                    </button>
                    <button
                      class="btn btn-primary btn-sm"
                      onClick={() => {
                        setGitConflict(null);
                        pendingGitTokenRef.current = '';
                        setGitInitialAction('merge');
                        setShowGitSync(true);
                      }}
                      disabled={patLoading}
                      data-testid="settings-git-conflict-merge-btn"
                    >
                      🔀 Merge instead
                    </button>
                    <button
                      class="btn btn-ghost btn-sm"
                      onClick={() => {
                        setGitConflict(null);
                        pendingGitTokenRef.current = '';
                      }}
                      disabled={patLoading}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            )}
            {gitError && <p class="error-msg" style="margin-bottom: 8px;">{gitError}</p>}
            {gitSuccess && <p class="success-msg" style="margin-bottom: 8px;">{gitSuccess}</p>}
          </div>

          {/* 2FA */}
          <div class="settings-section">
            <h3>Two-Factor Authentication</h3>
            {totpConfirmed ? (
              <>
                <div class="notice notice-success" data-testid="totp-enabled-notice">
                  <span>✓</span>
                  <span>2FA is enabled.</span>
                </div>
                  {recoveryCodes.length > 0 && (
                    <div class="notice notice-warning" style="margin-top: 12px;">
                      <div>
                        <strong>Save these recovery codes now</strong>
                        <pre style="font-family: var(--font-mono); font-size: 12px; white-space: pre-wrap; margin: 8px 0; user-select: all;">{recoveryCodes.join('\n')}</pre>
                        <p style="font-size: 12px; margin: 6px 0 0;">
                          Each code can be used once if you lose access to your authenticator.
                        </p>
                      </div>
                    </div>
                  )}
                </>
              ) : totpEnabled ? (
                <>
                  <div class="notice notice-success" data-testid="totp-enabled-notice">
                    <span>✓</span>
                    <span>2FA is enabled.</span>
                  </div>
                  {!showDisable2fa ? (
                    <div class="settings-buttons" style="margin-top: 12px;">
                      <button
                        class="btn btn-sm"
                        data-testid="disable-2fa"
                        onClick={() => {
                          setShowDisable2fa(true);
                          setDisableError('');
                        }}
                      >
                        Disable 2FA
                      </button>
                    </div>
                  ) : (
                    <div class="notice notice-warning" style="margin-top: 12px;">
                      <div>
                        <strong>Disable two-factor authentication?</strong>
                        <p style="font-size: 12px; margin: 6px 0 12px;">
                          Your account will only need the login password. Enter your password and a
                          current authenticator code (or an unused recovery code) to confirm.
                        </p>
                        <div class="field">
                          <label class="label">Login Password</label>
                          <input
                            class="input"
                            type="password"
                            value={disablePassword}
                            onInput={(e) => setDisablePassword((e.target as HTMLInputElement).value)}
                            placeholder="Enter login password"
                            autocomplete="current-password"
                            disabled={disableLoading}
                          />
                        </div>
                        <div class="field">
                          <label class="label">Authenticator or Recovery Code</label>
                          <input
                            class="input input-mono"
                            type="text"
                            value={disableCode}
                            onInput={(e) => setDisableCode((e.target as HTMLInputElement).value)}
                            placeholder="6-digit code or recovery code"
                            autocomplete="one-time-code"
                            data-lpignore="true"
                            data-bwignore="true"
                            data-1p-ignore="true"
                            disabled={disableLoading}
                          />
                        </div>
                        {disableError && <p class="error-msg">{disableError}</p>}
                        <div style="display: flex; gap: 8px;">
                          <button
                            class="btn btn-primary btn-sm"
                            data-testid="confirm-disable-2fa"
                            onClick={handleDisableTOTP}
                            disabled={disableLoading || !disablePassword || !disableCode}
                          >
                            {disableLoading ? <><span class="spinner" /> Disabling...</> : 'Disable 2FA'}
                          </button>
                          <button
                            class="btn btn-ghost btn-sm"
                            onClick={() => {
                              setShowDisable2fa(false);
                              setDisablePassword('');
                              setDisableCode('');
                              setDisableError('');
                            }}
                            disabled={disableLoading}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </>
              ) : show2faSetup ? (
                <>
                  {totpUrl && (
                    <>
                      <div class="qr-container">
                        <canvas ref={qrRef} />
                      </div>
                      <div class="totp-secret">{totpSecret}</div>
                      <p style="color: var(--text-muted); font-size: 12px; text-align: center; margin-bottom: 12px;">
                        Scan with your authenticator app.
                      </p>
                      <div class="input-group">
                        <input
                          class="input input-mono"
                          type="text"
                          value={totpCode}
                          onInput={(e) => setTotpCode((e.target as HTMLInputElement).value)}
                          placeholder="6-digit code"
                          maxLength={6}
                          inputMode="numeric"
                        />
                        <button
                          class="btn btn-primary btn-sm"
                          onClick={confirmTOTP}
                          disabled={totpCode.length < 6 || totpLoading}
                        >
                          {totpLoading ? <span class="spinner" /> : 'Verify'}
                        </button>
                      </div>
                    </>
                  )}
                </>
              ) : (
              <>
                <p class="help-text" style="margin-bottom: 8px; font-size: 12px;">
                  Enter your login password to confirm this change.
                </p>
                <div class="field">
                  <label class="label">Login Password</label>
                  <input
                    class="input"
                    type="password"
                    value={reauthPassword}
                    onInput={(e) => setReauthPassword((e.target as HTMLInputElement).value)}
                    placeholder="Enter login password"
                    autocomplete="current-password"
                    disabled={totpLoading}
                  />
                </div>
                <button
                  class="btn btn-sm"
                  onClick={initTOTP}
                  disabled={!reauthPassword || totpLoading}
                >
                  {totpLoading ? <><span class="spinner" /> Setting up...</> : '🔐 Enable 2FA'}
                </button>
              </>
            )}
          </div>

          {/* Passkeys */}
          {passkeysAvailable && (
            <div class="settings-section">
              <h3>🔐 Passkeys</h3>
              <p class="help-text" style="margin-bottom: 12px; font-size: 12px;">
                Use Face ID, Touch ID or a security key as a second factor.
              </p>
              {passkeys.length === 0 ? (
                <p class="help-text" style="margin-bottom: 12px; font-size: 12px;">
                  No passkeys registered.
                </p>
              ) : (
                <div style="display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px;">
                  {passkeys.map((pk) => (
                    <div key={pk.id} style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
                      <div>
                        <div style="font-size: 13px;">{pk.name}</div>
                        <div class="help-text" style="font-size: 11px;">
                          Added {new Date(pk.created_at).toLocaleDateString()}
                          {pk.last_used_at ? ` · Last used ${new Date(pk.last_used_at).toLocaleDateString()}` : ''}
                        </div>
                      </div>
                      <button
                        class="btn btn-sm btn-danger"
                        onClick={() => removePasskey(pk.id)}
                        disabled={passkeyLoading}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div class="field">
                <label class="label">Login Password</label>
                <input
                  class="input"
                  type="password"
                  value={passkeyPassword}
                  onInput={(e) => setPasskeyPassword((e.target as HTMLInputElement).value)}
                  placeholder="Required to add or remove passkeys"
                  autocomplete="current-password"
                  disabled={passkeyLoading}
                />
              </div>
              {totpEnabled && (
                <div class="field">
                  <label class="label">Authenticator or Recovery Code</label>
                  <input
                    class="input input-mono"
                    type="text"
                    value={passkeyCurrentCode}
                    onInput={(e) => setPasskeyCurrentCode((e.target as HTMLInputElement).value)}
                    placeholder="Enter existing 2FA code for passkeys"
                    autocomplete="one-time-code"
                    data-lpignore="true"
                    data-bwignore="true"
                    data-1p-ignore="true"
                    disabled={passkeyLoading}
                  />
                </div>
              )}
              {!totpEnabled && passkeys.length > 0 && (
                <p class="help-text" style="font-size: 12px; color: var(--text-muted); margin-bottom: 8px;">
                  Your existing passkey will be verified before passkeys are changed.
                </p>
              )}
              <div class="field">
                <label class="label">Passkey Name (optional)</label>
                <input
                  class="input"
                  type="text"
                  value={passkeyName}
                  onInput={(e) => setPasskeyName((e.target as HTMLInputElement).value)}
                  placeholder="e.g. iPhone"
                  disabled={passkeyLoading}
                />
              </div>
              <button
                class="btn btn-sm btn-primary"
                onClick={addPasskey}
                disabled={!passkeyPassword || passkeyLoading}
              >
                {passkeyLoading ? <><span class="spinner" /> Working...</> : '+ Add passkey'}
              </button>
              {passkeyError && <p class="error-msg" style="margin-top: 8px;">{passkeyError}</p>}
            </div>
          )}

          {/* Security - Change Password */}
          <div class="settings-section">
            <h3>🔒 Security</h3>
            {!showPasswordChange ? (
              <button
                class="btn btn-sm"
                onClick={() => {
                  setShowPasswordChange(true);
                  setCurrentPassword('');
                  setNewPassword('');
                  setConfirmPassword('');
                  setPasswordMfaCode('');
                  setError('');
                }}
              >
                🔑 Change Password
              </button>
            ) : (
              <div style="display: flex; flex-direction: column; gap: 12px;">
                <div class="field">
                  <label class="label">Current Password</label>
                  <input
                    class="input"
                    type="password"
                    value={currentPassword}
                    onInput={(e) => setCurrentPassword((e.target as HTMLInputElement).value)}
                    placeholder="Enter current password"
                    disabled={passwordChangeLoading}
                  />
                </div>
                <div class="field">
                  <label class="label">New Password</label>
                  <input
                    class="input"
                    type="password"
                    value={newPassword}
                    onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
                    placeholder="Enter new password"
                    disabled={passwordChangeLoading}
                  />
                </div>
                <div class="field">
                  <label class="label">Confirm New Password</label>
                  <input
                    class="input"
                    type="password"
                    value={confirmPassword}
                    onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
                    placeholder="Confirm new password"
                    disabled={passwordChangeLoading}
                  />
                </div>
                {totpEnabled && (
                  <div class="field">
                    <label class="label">Authenticator or Recovery Code</label>
                    <input
                      class="input input-mono"
                      type="text"
                      value={passwordMfaCode}
                      onInput={(e) => setPasswordMfaCode((e.target as HTMLInputElement).value)}
                      placeholder="Enter existing 2FA code"
                      autocomplete="one-time-code"
                      data-lpignore="true"
                      data-bwignore="true"
                      data-1p-ignore="true"
                      disabled={passwordChangeLoading}
                    />
                  </div>
                )}
                {!totpEnabled && passkeys.length > 0 && (
                  <p class="help-text" style="font-size: 12px; color: var(--text-muted);">
                    Your existing passkey will be verified before the password is changed.
                  </p>
                )}
                <div style="display: flex; gap: 8px;">
                  <button
                    class="btn btn-primary btn-sm"
                    onClick={handleChangePassword}
                    disabled={passwordChangeLoading}
                  >
                    {passwordChangeLoading ? <><span class="spinner" /> Changing...</> : '💾 Save New Password'}
                  </button>
                  <button
                    class="btn btn-ghost btn-sm"
                    onClick={() => {
                      setShowPasswordChange(false);
                      setCurrentPassword('');
                      setNewPassword('');
                      setConfirmPassword('');
                      setError('');
                    }}
                    disabled={passwordChangeLoading}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Session */}
          <div class="settings-section">
            <h3>Session</h3>
            <p class="help-text" style="margin-bottom: 12px;">
              Manage your current session.
            </p>
            <button
              class="btn btn-sm"
              onClick={handleLogout}
            >
              🚪 Logout
            </button>
          </div>

          {/* Danger Zone */}
          <div class="settings-section">
            <h3 style="color: var(--danger);">Danger Zone</h3>
            
            <div style="margin-bottom: 16px;">
              <p class="help-text" style="margin-bottom: 8px; font-size: 12px;">
                🗑️ <strong>Clear Local Data</strong> — Remove stored data from this browser only. Server account remains intact.
              </p>
              <button
                class="btn btn-sm"
                onClick={handleDeleteLocalData}
                disabled={deleteLoading}
              >
                {showDeletePrompt === 'local' ? '⚠️ Confirm with Passphrase' : 'Clear Local Data'}
              </button>
            </div>

            <div style="border-top: 1px solid var(--border); padding-top: 16px;">
              <p class="help-text" style="margin-bottom: 8px; font-size: 12px; color: var(--danger);">
                ☠️ <strong>Permanently Delete Account</strong> — Delete everything: local data, server account, database records, and git repository files. This action cannot be undone.
              </p>
              <button
                class={`btn btn-sm btn-danger`}
                onClick={handleDeleteFullAccount}
                disabled={deleteLoading}
              >
                {showDeletePrompt === 'full' ? '⚠️ Confirm with Passphrase' : '☠️ Permanently Delete Account'}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Delete Passphrase Prompt Modal */}
      {showDeletePrompt && (
        <div class="modal-overlay" onClick={(e) => { e.stopPropagation(); setShowDeletePrompt(null); setDeletePassphrase(''); setDeletePassword(''); setDeleteMfaCode(''); }}>
          <div class="modal" style="max-width: 400px;" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h3>{showDeletePrompt === 'local' ? '🗑️ Clear Local Data' : '☠️ Delete Account'}</h3>
              <button class="btn btn-ghost btn-icon" onClick={(e) => { e.stopPropagation(); setShowDeletePrompt(null); setDeletePassphrase(''); setDeletePassword(''); setDeleteMfaCode(''); }}>✕</button>
            </div>
            <div class="modal-body">
              <p style="margin-bottom: 16px; font-size: 13px; color: var(--text-muted);">
                {showDeletePrompt === 'local'
                  ? 'Enter your PGP passphrase to confirm clearing local data.'
                  : 'Enter your PGP passphrase to permanently delete your account. This action cannot be undone.'}
              </p>
              <div class="field">
                <label class="label">PGP Passphrase</label>
                <input
                  class="input"
                  type="password"
                  value={deletePassphrase}
                  onInput={(e) => setDeletePassphrase((e.target as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && deletePassphrase && (showDeletePrompt === 'local' || deletePassword)) {
                      showDeletePrompt === 'local' ? handleDeleteLocalData() : handleDeleteFullAccount();
                    }
                  }}
                  placeholder="Enter your PGP passphrase"
                  disabled={deleteLoading}
                  autofocus
                  autocomplete="one-time-code"
                  name="pgp-passphrase-delete"
                  data-lpignore="true"
                  data-bwignore="true"
                  data-1p-ignore="true"
                />
              </div>
              {showDeletePrompt === 'full' && (
                <div class="field">
                  <label class="label">Login Password</label>
                  <input
                    class="input"
                    type="password"
                    value={deletePassword}
                    onInput={(e) => setDeletePassword((e.target as HTMLInputElement).value)}
                    placeholder="Enter your login password"
                    disabled={deleteLoading}
                    autocomplete="current-password"
                  />
                </div>
              )}
              {showDeletePrompt === 'full' && totpEnabled && (
                <div class="field">
                  <label class="label">Authenticator or Recovery Code</label>
                  <input
                    class="input input-mono"
                    type="text"
                    value={deleteMfaCode}
                    onInput={(e) => setDeleteMfaCode((e.target as HTMLInputElement).value)}
                    placeholder="Enter existing 2FA code to delete account"
                    disabled={deleteLoading}
                    autocomplete="one-time-code"
                    data-lpignore="true"
                    data-bwignore="true"
                    data-1p-ignore="true"
                  />
                </div>
              )}
              {showDeletePrompt === 'full' && !totpEnabled && passkeys.length > 0 && (
                <p class="help-text" style="font-size: 12px; color: var(--text-muted);">
                  Your existing passkey will be verified before the account is deleted.
                </p>
              )}
              {error && <p class="error-msg">{error}</p>}
              <div style="display: flex; justify-content: flex-end; gap: 12px; margin-top: 16px;">
                <button
                  class="btn btn-ghost"
                  onClick={(e) => { e.stopPropagation(); setShowDeletePrompt(null); setDeletePassphrase(''); setDeletePassword(''); setDeleteMfaCode(''); }}
                  disabled={deleteLoading}
                >
                  Cancel
                </button>
                <button
                  class="btn btn-danger"
                  onClick={() => showDeletePrompt === 'local' ? handleDeleteLocalData() : handleDeleteFullAccount()}
                  disabled={!deletePassphrase || (showDeletePrompt === 'full' && !deletePassword) || deleteLoading}
                >
                  {deleteLoading ? <><span class="spinner" /> Deleting...</> : 'Confirm'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* PAT Passphrase Prompt Modal */}
      {showPassphrasePrompt && (
        <div class="modal-overlay" onClick={(e) => { e.stopPropagation(); setShowPassphrasePrompt(false); setPatPassphrase(''); setPatAction(null); }}>
          <div class="modal" style="max-width: 400px;" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h3>🔐 {patAction === 'push' ? 'Push to Git' : 'Pull from Git'}</h3>
              <button class="btn btn-ghost btn-icon" onClick={(e) => { e.stopPropagation(); setShowPassphrasePrompt(false); setPatPassphrase(''); setPatAction(null); }}>✕</button>
            </div>
            <div class="modal-body">
              <p style="margin-bottom: 16px; font-size: 13px; color: var(--text-muted);">
                Enter your PGP passphrase to decrypt the Git PAT (Personal Access Token).
              </p>
              <div class="field">
                <label class="label">PGP Passphrase</label>
                <input
                  class="input"
                  type="password"
                  ref={patPassphraseInputRef}
                  value={patPassphrase}
                  onInput={(e) => setPatPassphrase((e.target as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && patPassphrase) {
                      handlePassphraseSubmit();
                    }
                  }}
                  placeholder="Enter your PGP passphrase"
                  disabled={patLoading}
                  autocomplete="one-time-code"
                  name="pgp-passphrase-git"
                  data-lpignore="true"
                  data-bwignore="true"
                  data-1p-ignore="true"
                />
              </div>
              {gitError && <p class="error-msg">{gitError}</p>}
              <div style="display: flex; justify-content: flex-end; gap: 12px; margin-top: 16px;">
                <button
                  class="btn btn-ghost"
                  onClick={(e) => { e.stopPropagation(); setShowPassphrasePrompt(false); setPatPassphrase(''); setPatAction(null); }}
                  disabled={patLoading}
                >
                  Cancel
                </button>
                <button
                  class="btn btn-primary"
                  onClick={handlePassphraseSubmit}
                  disabled={!patPassphrase || patLoading}
                >
                  {patLoading ? <><span class="spinner" /> Decrypting...</> : 'Decrypt & Continue'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Git Sync Modal */}
      {showGitSync && <GitSync
        initialAction={gitInitialAction}
        onConfigChange={() => { void refreshGitStatus(); }}
        onClose={() => {
          setShowGitSync(false);
          setGitInitialAction(null);
        }}
        onSuccess={() => {
          // Reload entries after successful sync
          onEntriesChanged?.();
          setShowGitSync(false);
          setGitInitialAction(null);
        }}
      />}

      {/* Import Dialog */}
      {showImport && (
        <ImportDialog
          onClose={() => setShowImport(false)}
          onSuccess={handleImportSuccess}
        />
      )}

      {/* Device transfer */}
      {showKeyTransfer && <KeyTransferModal onClose={() => setShowKeyTransfer(false)} />}
    </div>
  );
}
