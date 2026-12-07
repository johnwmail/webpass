import { ApiClient } from './api';
import type { SessionState } from '../types';
import type { PrivateKey } from 'openpgp';

const STORAGE_KEY = 'webpass_session';
const DEFAULT_KEY_TIMEOUT_SECONDS = 30;
const MIN_KEY_TIMEOUT_SECONDS = 5;
const MAX_KEY_TIMEOUT_SECONDS = 3600;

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

class Session {
  fingerprint: string | null = null;
  token: string | null = null;
  api: ApiClient | null = null;
  expiresAt: number | null = null;
  publicKey: string | null = null;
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
    this._restore();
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
    this._persist();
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

  private _restore() {
    if (typeof sessionStorage === 'undefined') return;
    try {
      const stored = sessionStorage.getItem(STORAGE_KEY);
      if (stored) {
        const state: SessionState = JSON.parse(stored);
        // Note: token is now in httpOnly cookie, we only restore metadata here
        if (state.fingerprint && state.publicKey && state.apiUrl) {
          this.fingerprint = state.fingerprint;
          this.publicKey = state.publicKey;
          this.api = new ApiClient(state.apiUrl);
          this.api.fingerprint = state.fingerprint;
          this.api.authenticated = true;
          this.api.onActivity = () => this.touchActivity();
          // Restore expiry so timer survives page refreshes
          this.expiresAt = state.expiresAt ?? null;
          this.lastActivityAt = state.lastActivity ?? null;
          // Token will be read from cookie by the browser automatically
        } else {
          sessionStorage.removeItem(STORAGE_KEY);
        }
      }
    } catch (e) {
      sessionStorage.removeItem(STORAGE_KEY);
    }
  }

  private _persist() {
    if (typeof sessionStorage === 'undefined') return;
    try {
      const state = this.getState();
      // Only store non-sensitive metadata (fingerprint, publicKey, apiUrl)
      // Token is stored in httpOnly cookie by the server
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      // Ignore persistence errors
    }
  }

  isActive(): boolean {
    // Session is active if we have fingerprint and API client
    // Token validity is verified server-side via cookie
    return this.fingerprint !== null && this.api !== null;
  }

  remainingSeconds(): number {
    if (this.expiresAt === null) return 0;
    const now = Math.floor(Date.now() / 1000);
    return Math.max(0, this.expiresAt - now);
  }

  /**
   * Parse the `exp` claim from a JWT and return the epoch seconds.
   * Returns null if the token is missing or malformed.
   */
  private _parseJwtExpiry(token: string): number | null {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const payload = JSON.parse(atob(parts[1]));
      return payload.exp ?? null;
    } catch {
      return null;
    }
  }

  activate(opts: {
    fingerprint: string;
    token: string;
    apiUrl: string;
    publicKey: string;
    /** Server-provided expiry (epoch seconds), used when no JWT is exposed. */
    expiresAt?: number | null;
  }) {
    this.fingerprint = opts.fingerprint;
    this.token = opts.token; // Keep for backward compatibility, but not stored
    this.publicKey = opts.publicKey;
    this.api = new ApiClient(opts.apiUrl);
    this.api.fingerprint = opts.fingerprint;
    this.api.token = opts.token; // Set token on API client for Authorization header
    this.api.authenticated = true;
    this.api.onActivity = () => this.touchActivity();
    this.lastActivityAt = Date.now();
    // Prefer the server-provided expiry (cookie auth never exposes the JWT),
    // otherwise parse it from the bearer token.
    this.expiresAt = opts.expiresAt ?? this._parseJwtExpiry(opts.token);
    // Token is now in httpOnly cookie - don't store it in sessionStorage
    this._persist();
    this._notify();
  }

  /** Update token/expiry after a server-side session rotation (e.g. 2FA enable). */
  updateSession(opts: { token?: string; expiresAt?: number | null }): void {
    if (opts.token !== undefined) {
      this.token = opts.token;
      if (this.api) this.api.token = opts.token;
    }
    if (opts.expiresAt !== undefined) {
      this.expiresAt = opts.expiresAt;
    }
    this._persist();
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
    this.token = null;
    this.api = null;
    this.expiresAt = null;
    this.lastActivityAt = null;
    this.publicKey = null;
    this._privateKey = null;
    this._clearKeyTimer();
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(STORAGE_KEY);
    }
    this._notify();
  }

  getState(): SessionState {
    return {
      fingerprint: this.fingerprint,
      token: null, // Token is in cookie, not exposed to JS
      expiresAt: this.expiresAt, // Expiry is parsed from JWT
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
