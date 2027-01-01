import { ApiClient } from './api';
import type { Account, AccountSessionData } from '../types';
import type { PrivateKey } from 'openpgp';
import {
  generateDek,
  isSealedString,
  openString,
  sealString,
  unwrapDekWithPassword,
  wrapDekWithPassword,
} from './vault';

const DEFAULT_KEY_TIMEOUT_SECONDS = 30;
const MIN_KEY_TIMEOUT_SECONDS = 5;
const MAX_KEY_TIMEOUT_SECONDS = 3600;

/** Default API base for this deployment (same-origin unless VITE_API_URL is set). */
export function defaultApiUrl(): string {
  const env = (import.meta as any)?.env?.VITE_API_URL as string | undefined;
  if (env) return String(env).replace(/\/+$/, '');
  if (typeof window !== 'undefined' && window.location) return window.location.origin;
  return '';
}

/** Convert the server session response into the in-memory Account record. */
export function accountFromSessionData(data: AccountSessionData): Account {
  return {
    fingerprint: data.fingerprint,
    email: data.email || '',
    privateKey: data.encrypted_private_key || '',
    publicKey: data.public_key || '',
    wrappedDek: data.wrapped_dek || undefined,
    label: data.label || undefined,
    signEntries: !!data.sign_entries,
    strictSigning: !!data.strict_signing,
    policyVersion: data.policy_version || 0,
    policyStrict: !!data.policy_strict,
  };
}

/** Parse the server-configured PGP key auto-lock timeout (seconds). */
export function parseKeyTimeoutSeconds(raw: string | null | undefined): number {
  const seconds = raw ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(seconds) || seconds < 0) {
    return DEFAULT_KEY_TIMEOUT_SECONDS;
  }
  if (seconds === 0) {
    return 0; // caching disabled
  }
  return Math.min(Math.max(seconds, MIN_KEY_TIMEOUT_SECONDS), MAX_KEY_TIMEOUT_SECONDS);
}

const DEFAULT_IDLE_SECONDS = 300;
const MIN_IDLE_SECONDS = 60;
const MAX_IDLE_SECONDS = 3600;

/**
 * Parse the server-configured idle limit (seconds; SESSION_SOFTLIMIT_MINUTES).
 * The server ends a session that makes no API request for this long.
 */
export function parseIdleSeconds(raw: string | null | undefined): number {
  const seconds = raw ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_IDLE_SECONDS;
  return Math.min(Math.max(seconds, MIN_IDLE_SECONDS), MAX_IDLE_SECONDS);
}

function readIdleSeconds(): number {
  if (typeof document === 'undefined') return DEFAULT_IDLE_SECONDS;
  return parseIdleSeconds(
    document.querySelector('meta[name="session-idle-seconds"]')?.getAttribute('content')
  );
}

function readKeyTimeoutSeconds(): number {
  if (typeof document === 'undefined') return DEFAULT_KEY_TIMEOUT_SECONDS;
  return parseKeyTimeoutSeconds(
    document
      .querySelector('meta[name="pgp-key-timeout-seconds"]')
      ?.getAttribute('content')
  );
}

/**
 * In-memory session.
 *
 * Nothing is written to IndexedDB, localStorage, sessionStorage or cookies
 * from JavaScript:
 *   - the auth token lives in the server's httpOnly session cookie;
 *   - the wrapped private key and account settings are fetched into this
 *     object from GET /api/session after login or page reload.
 * Closing the browser or logging out discards everything.
 */
class Session {
  fingerprint: string | null = null;
  api: ApiClient | null = null;
  expiresAt: number | null = null;
  publicKey: string | null = null;
  account: Account | null = null;
  private _dek: Uint8Array | null = null;
  private _vaultUnlocked = false;
  private _privateKey: PrivateKey | null = null;
  private _listeners: Set<() => void> = new Set();
  private _keyTimeoutMs: number;
  private _keyTimer: ReturnType<typeof setTimeout> | null = null;
  private _keyExpiresAt: number | null = null; // epoch ms when key auto-lock fires
  private _idleMs: number;
  /** Epoch ms of the last API request made by this tab (server idle clock). */
  lastActivityAt: number | null = null;

  constructor() {
    this._keyTimeoutMs = readKeyTimeoutSeconds() * 1000;
    this._idleMs = readIdleSeconds() * 1000;
  }

  /** Server idle limit in seconds: no API activity for this long ends the session. */
  idleTimeoutSeconds(): number {
    return Math.round(this._idleMs / 1000);
  }

  /**
   * Seconds until the server would end the session for inactivity, based on
   * this tab's last API request (0 when unknown). Another tab of the same
   * account may keep the server session alive for longer, so this is a
   * conservative estimate.
   */
  idleRemainingSeconds(): number {
    if (this.lastActivityAt === null) return 0;
    return Math.max(0, Math.ceil((this.lastActivityAt + this._idleMs - Date.now()) / 1000));
  }

  /** Record an API request (the server refreshes its idle clock on each one). */
  touchActivity(): void {
    this.lastActivityAt = Date.now();
  }

  /** Configured auto-lock timeout in seconds (0 = caching disabled). */
  keyTimeoutSeconds(): number {
    return Math.max(0, Math.round(this._keyTimeoutMs / 1000));
  }

  /** Override auto-lock timeout (for testing). Resets current timer if key is unlocked. */
  setKeyTimeout(seconds: number): void {
    this._keyTimeoutMs = seconds * 1000;
    if (this._privateKey) {
      this._resetKeyTimer();
      this._notify();
    }
  }

  /** Seconds remaining before PGP key auto-locks (0 = locked) */
  keyRemainingSeconds(): number {
    if (!this._privateKey || this._keyExpiresAt === null) return 0;
    return Math.max(0, Math.round((this._keyExpiresAt - Date.now()) / 1000));
  }

  private _resetKeyTimer(): void {
    this._clearKeyTimer();
    if (!this._privateKey) return;
    this._keyExpiresAt = Date.now() + this._keyTimeoutMs;
    this._keyTimer = setTimeout(() => {
      this._privateKey = null;
      this._keyExpiresAt = null;
      this._notify();
    }, this._keyTimeoutMs);
  }

  private _clearKeyTimer(): void {
    if (this._keyTimer !== null) {
      clearTimeout(this._keyTimer);
      this._keyTimer = null;
    }
    this._keyExpiresAt = null;
  }

  isActive(): boolean {
    // Session is active if we have fingerprint and API client
    // Token validity is verified server-side via cookie
    return this.fingerprint !== null && this.api !== null && this.account !== null;
  }

  remainingSeconds(): number {
    if (this.expiresAt === null) return 0;
    const now = Math.floor(Date.now() / 1000);
    return Math.max(0, this.expiresAt - now);
  }

  activate(opts: {
    apiUrl: string;
    account: Account;
    /** Server-provided expiry (epoch seconds); the JWT itself stays in the httpOnly cookie. */
    expiresAt?: number | null;
  }) {
    const account = opts.account;
    this.account = { ...account };
    this.fingerprint = account.fingerprint;
    this.publicKey = account.publicKey;
    this._dek = null;
    this._vaultUnlocked = !account.wrappedDek;
    this._privateKey = null;
    this.api = new ApiClient(opts.apiUrl);
    this.api.fingerprint = account.fingerprint;
    this.api.authenticated = true;
    this.api.onActivity = () => this.touchActivity();
    this.lastActivityAt = Date.now();
    this.expiresAt = opts.expiresAt ?? null;
    this._notify();
  }

  /** True when the account has a wrapped DEK that has not been unlocked yet. */
  needsVaultUnlock(): boolean {
    return !!this.account && !!this.account.wrappedDek && !this._vaultUnlocked;
  }

  /** Raw account data-encryption key (in memory only; null for legacy accounts). */
  getDek(): Uint8Array | null {
    return this._dek;
  }

  setDek(dek: Uint8Array): void {
    this._dek = dek;
    this._vaultUnlocked = true;
    this._notify();
  }

  /**
   * Unlock the LUKS-like master key with the login password: unwrap the DEK,
   * then unseal the PGP private key (which stays protected by the PGP
   * passphrase). Keeps both in memory for this session only.
   */
  async unlockVault(loginPassword: string): Promise<void> {
    if (!this.account) throw new Error('Not logged in');
    if (!this.account.wrappedDek) {
      this._vaultUnlocked = true;
      this._notify();
      return;
    }
    const dek = await unwrapDekWithPassword(this.account.wrappedDek, loginPassword);
    let innerPrivateKey = this.account.privateKey;
    if (isSealedString(innerPrivateKey)) {
      innerPrivateKey = await openString(innerPrivateKey, dek);
    }
    let label = this.account.label;
    if (label && isSealedString(label)) {
      label = await openString(label, dek);
    }
    this._dek = dek;
    this.account = { ...this.account, privateKey: innerPrivateKey, label };
    this._vaultUnlocked = true;
    this._notify();
  }

  /**
   * Unlock the vault, or migrate a legacy account (no wrapped DEK) to the
   * master-key scheme using the login password (available right after login).
   */
  async ensureVault(loginPassword: string): Promise<void> {
    if (!this.account) return;
    if (this.account.wrappedDek) {
      await this.unlockVault(loginPassword);
      return;
    }
    // Legacy account created before the DEK layer: wrap a fresh DEK with the
    // login password and seal the existing armored private key with it. Old
    // entries remain readable via the legacy PGP fallback.
    if (
      this.api &&
      this.account.privateKey.startsWith('-----BEGIN PGP PRIVATE KEY BLOCK-----')
    ) {
      const dek = generateDek();
      const wrappedDek = await wrapDekWithPassword(dek, loginPassword);
      const sealedKey = await sealString(this.account.privateKey, dek);
      await this.api.updateDek(wrappedDek);
      await this.api.updateKey(sealedKey);
      this._dek = dek;
      this._vaultUnlocked = true;
      this.account = { ...this.account, wrappedDek };
      this._notify();
      return;
    }
    this._vaultUnlocked = true;
    this._notify();
  }

  /** Seal the PGP-passphrase-protected private key with the DEK for upload. */
  async sealPrivateKeyForUpload(armoredPrivateKey: string): Promise<string> {
    if (!this._dek) return armoredPrivateKey;
    return sealString(armoredPrivateKey, this._dek);
  }

  /** Replace the in-memory inner private key and store its sealed blob server-side. */
  async updatePrivateKey(armoredPrivateKey: string): Promise<void> {
    const sealed = await this.sealPrivateKeyForUpload(armoredPrivateKey);
    if (this.api && this.api.authenticated) {
      await this.api.updateKey(sealed);
    }
    if (this.account) {
      this.account = { ...this.account, privateKey: armoredPrivateKey };
    }
    this._notify();
  }

  /** Wipe the master key from memory (e.g. when the page is hidden). */
  clearDek(): void {
    this._dek = null;
    this._vaultUnlocked = false;
    this._notify();
  }

  /**
   * Restore the active session from the httpOnly cookie via GET /api/session.
   * Used on page reload because no account data is persisted in the browser.
   */
  async restoreFromServer(apiUrl?: string): Promise<boolean> {
    if (this.isActive()) return true;
    const base = (apiUrl || defaultApiUrl()).replace(/\/+$/, '');
    if (!base) return false;
    const api = new ApiClient(base);
    try {
      const data = await api.getSession();
      const account = accountFromSessionData(data);
      if (!account.fingerprint || !account.publicKey || !account.privateKey) return false;
      this.activate({ apiUrl: base, account, expiresAt: data.expires_at ?? null });
      // activation's ApiClient is fresh; its authenticated flag is already set.
      if (this.api) {
        this.api.authenticated = true;
        this.api.fingerprint = account.fingerprint;
        this.api.onActivity = () => this.touchActivity();
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Update the in-memory account record without touching persistent storage. */
  setAccount(account: Account): void {
    this.account = account;
    this.fingerprint = account.fingerprint;
    this.publicKey = account.publicKey;
    this._notify();
  }

  /** Update expiry after a server-side session rotation (e.g. 2FA enable). */
  updateSession(opts: { expiresAt?: number | null }): void {
    if (opts.expiresAt !== undefined) {
      this.expiresAt = opts.expiresAt;
    }
    this._notify();
  }

  getCachedPrivateKey(): PrivateKey | null {
    // Reset timer on activity — key is being used
    if (this._privateKey) this._resetKeyTimer();
    return this._privateKey;
  }

  setCachedPrivateKey(key: PrivateKey): void {
    if (this._keyTimeoutMs <= 0) {
      // Caching disabled: callers keep the key for their current operation,
      // but it must not be retained for later ones.
      this._privateKey = null;
      this._clearKeyTimer();
      this._notify();
      return;
    }
    this._privateKey = key;
    this._resetKeyTimer();
    this._notify();
  }

  clearPrivateKey(): void {
    this._privateKey = null;
    this._clearKeyTimer();
    this._notify();
  }

  clear() {
    this.fingerprint = null;
    this.api = null;
    this.expiresAt = null;
    this.lastActivityAt = null;
    this.publicKey = null;
    this.account = null;
    this._dek = null;
    this._vaultUnlocked = false;
    this._privateKey = null;
    this._clearKeyTimer();
    this._notify();
  }

  getState() {
    return {
      fingerprint: this.fingerprint,
      expiresAt: this.expiresAt,
      lastActivity: this.lastActivityAt,
      apiUrl: this.api?.baseUrl || null,
      publicKey: this.publicKey,
    };
  }

  subscribe(fn: () => void): () => void {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  private _notify() {
    this._listeners.forEach((fn) => fn());
  }
}

export const session = new Session();
export { Session };
