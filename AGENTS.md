# WebPass Development Guide

## Project Overview

WebPass is a zero-knowledge password manager with:
- **Frontend**: Preact + TypeScript SPA (client-side PGP encryption)
- **Backend**: Go HTTP API with SQLite storage
- **Security**: All crypto in browser; server stores encrypted blobs + the DEK-sealed/PGP-passphrase-protected private key; no persistent client-side storage
- **Git Sync**: Manual push/pull to any Git repository (PGP-encrypted PAT)

## Code Layout

```
.
├── cmd/srv/main.go      # Binary entrypoint
├── srv/
│   ├── server.go        # HTTP handlers + auth/CSRF middleware
│   ├── account.go       # Email login ID, /api/session, wrapped key/DEK + settings
│   ├── git.go           # Git sync service (push, pull, reset)
│   ├── keytransfer.go   # Temporary client-encrypted key transfer
│   ├── policy.go        # Account policy store (opaque client-signed blob, monotonic version)
│   └── registration.go  # TOTP-based registration code validation
├── db/
│   ├── db.go           # SQLite connection + migrations
│   ├── migrations/     # SQL migration files
│   ├── queries/        # sqlc query definitions
│   └── dbgen/          # Generated Go code (sqlc output)
├── frontend/
│   ├── public/_headers # Cloudflare Pages CSP/security headers (kept in sync with srv/server.go by srv/static_test.go)
│   ├── public/.well-known/security.txt # RFC 9116 contact; renew `Expires` yearly
│   ├── src/assets/fonts/ # Self-hosted Inter + JetBrains Mono (latin, OFL licenses); no font CDN
│   ├── src/            # Preact components + logic
│   │   ├── lib/vault.ts              # LUKS-like DEK wrapping/sealing (PBKDF2 600k + AES-GCM)
│   │   ├── lib/entryCrypto.ts        # Legacy DEK-envelope compatibility + raw PGP pass-through
│   │   ├── lib/keyTransfer.ts        # Pairing-code + link-secret envelope crypto (v2)
│   │   ├── lib/policy.ts             # Signed account policy: sign/verify, sync after login, publish
│   │   ├── components/KeyTransferModal.tsx  # Source device transfer UI
│   │   ├── components/TransferRestore.tsx   # New device restore UI
│   │   └── components/SigningSettings.tsx   # Entry signing, strict mode + sign-all
│   ├── index.html
│   ├── embed.go        # //go:embed all:dist — embeds built SPA into the binary
│   ├── dist/           # Vite build output (gitignored; .gitkeep placeholder committed)
│   └── package.json
├── openbsd/            # OpenBSD rc.d service + install notes
└── GITSYNC.md          # Git sync feature documentation
```

## Development Workflow

### Backend

```bash
# Build frontend first, then build the single binary (embeds the SPA)
cd frontend && npm run build && cd ..
go build -o webpass-server ./cmd/srv

# Run (with env vars)
JWT_SECRET=$(openssl rand -hex 32) go run ./cmd/srv

# Format code (required before commit)
go fmt ./...

# Vet code (required before commit)
go vet ./...

# Lint (recommended, requires golangci-lint)
golangci-lint run

# Test
go test ./...

# Generate sqlc code
cd db && sqlc generate
```

### Frontend

```bash
cd frontend

# Install deps
npm install

# Dev server (with hot reload)
npm run dev

# Build for production
npm run build

# Type check
npm run typecheck
```

## Environment Variables

| Variable            | Description                              |
| ----------------- | ---------------------------------------- |
| `JWT_SECRET`      | At least 32 bytes for JWT signing (required in production; placeholder/short values are rejected). If not set, a random key is generated on startup (fine for single-instance with short sessions). Set fixed value for multi-instance or long sessions. |
| `DB_PATH`         | SQLite path (default: `/data/db/db.sqlite3`) |
| `STATIC_DIR`      | Serve frontend from this on-disk dir instead of the embedded assets (dev only; default `frontend/dist` when it exists) |
| `DISABLE_FRONTEND`| Disable frontend serving (`1`/`true` to disable, even if `STATIC_DIR` exists) |
| `PORT`            | HTTP listen port on all interfaces (default: `8080`; Playwright E2E tests use `18080`) |
| `LISTEN_ADDR`     | Full `host:port` to bind (e.g. `127.0.0.1:8080`); overrides `PORT` and `-listen`. Invalid values abort startup |
| `TRUSTED_PROXIES` | Comma-separated proxy IPs/CIDRs; `X-Forwarded-For`/`X-Real-IP`/`X-Forwarded-Proto` are only honored from these |
| `FRONTEND_ORIGIN` | Optional exact frontend origin for a split frontend/API deployment; enables CORS for that origin, `SameSite=None` cookies and CSRF header bootstrap |
| `MAX_REQUEST_BODY_BYTES` | Max request body size in bytes (default: 8 MiB, range: 1–64 MiB) |
| `GIT_ALLOW_LOCAL_REPOS` | Allow `file://` git remotes (default: false; tests/dev only) |
| `GIT_ALLOW_PRIVATE_NETWORKS` | Allow git remotes on private/LAN addresses (default: false) |
| `GIT_ALLOW_INSECURE_HTTP` | Allow `http://` git remotes (default: false) |
| `GIT_ALLOWED_HOSTS` | Optional comma-separated git host allowlist (matches subdomains) |
| `GIT_MAX_REPO_MB` | Max size of a cloned remote in MiB (default: 512, range 16-8192; also capped at 100,000 files) |
| `GIT_SYNC_RATE_LIMIT` | Git push/pull operations per account per 10 minutes (default: 20, range 1-1000) |
| `POLICY_RATE_LIMIT` | Account policy updates per account per 10 minutes (default: 30, range 1-1000) |
| `AUDIT_RETENTION_DAYS` | Audit log retention in days (default: 90, range 1-3650) |
| `AUDIT_MAX_ROWS_PER_ACCOUNT` | Newest audit rows kept per account (default: 5000, range 100-1000000) |
| `REQUIRE_HTTPS` | Force HTTPS for non-localhost requests (API 403, pages 308 redirect) |
| `OPENBSD_PLEDGE_PROMISES` | OpenBSD only: override pledge promises (default `stdio rpath wpath cpath inet dns unix flock fattr`) |
| `OPENBSD_UNVEIL_EXTRA_PATHS` | OpenBSD only: extra unveil paths (`path[:rwc]`, comma-separated) |
| `DISABLE_SANDBOX` | OpenBSD only: disable unveil/pledge (debug only) |
| `WEBAUTHN_RP_ID` | Enable passkeys (WebAuthn); relying-party ID (domain, no scheme/port) |
| `WEBAUTHN_RP_NAME` | Passkey display name (default: `WebPass`) |
| `WEBAUTHN_RP_ORIGINS` | Comma-separated allowed origins (default: `https://<RP_ID>`) |
| `GIT_REPO_ROOT`   | Git repos directory (default: `/data/git-repos`) |
| `DATA_ENCRYPTION_KEY` | Encrypts TOTP secrets at rest. Required for persistent databases; must be supplied externally (env/secret store) and never stored next to or in the same backup as the DB. |
| `SESSION_HARDLIMIT_MINUTES` | JWT hard limit (max session time) in minutes (default: 30, range: 5-480) |
| `SESSION_SOFTLIMIT_MINUTES` | Inactivity limit in minutes (default: 5, range: 1-60): no API request for this long ends the session; injected into `index.html` (`session-idle-seconds`) and shown in the footer next to the hard limit |
| `PGP_KEY_TIMEOUT_SECONDS` | Browser PGP key auto-lock after inactivity in seconds (default: 30; `0` disables caching, otherwise range 5-3600) |

## Database

SQLite with sqlc for type-safe queries.

```bash
# After modifying db/queries/*.sql:
cd db && sqlc generate
```

## Authentication Flow

1. **Setup**: User creates account → PGP keypair generated with the login email in its user ID → public key, bcrypt hash, unique lower-cased `email` and the passphrase-protected (Argon2id) wrapped private key are stored server-side via `POST /api`
2. **Login**: `POST /api/login` verifies the password against the unique PGP key email (login ID) and returns the key `fingerprint`; a session-only httpOnly cookie is set. Password checks share a per-IP and per-identifier rate-limit budget
3. **2FA** (optional): TOTP/recovery/passkey required after password verification; the fingerprint from step 2 identifies the account
4. **Session restore**: `GET /api/session` returns email, public key, wrapped private key, label and signing flags into memory after reload. The browser writes no IndexedDB/localStorage/sessionStorage data; theme is memory-only; logout/page close discards everything
5. **Cookies**: auth (`webpass_auth`, HttpOnly, Path=/api) and CSRF (`webpass_csrf`, Path=/) cookies are session-only (no Max-Age). All state-changing endpoints require the `X-CSRF-Token` header

## Registration

Secure user registration with TOTP-based verification. See [REGISTRATION.md](REGISTRATION.md) for full documentation.

**Environment Variables:**

| Variable | Default | Description |
|----------|---------|-------------|
| `REGISTRATION_ENABLED` | `false` | Enable registration |
| `REGISTRATION_TOTP_SECRET` | *(empty)* | Base32 TOTP secret (required for protected mode) |
| `REGISTRATION_TOTP_PERIOD` | `3600` | Code validity period (15-86400s, default: 1 hour) |
| `REGISTRATION_TOTP_ALGO` | `SHA1` | Hash algorithm (SHA1/SHA256/SHA512) |
| `REGISTRATION_CODE_FILE` | `/data/registration_code.txt` | Path to write current code |
| `REGISTRATION_MAX_FAILURES` | `30` | Global failed code guesses per hour before registration returns 429 (1-1000) |

**Registration Modes:**

| `REGISTRATION_TOTP_SECRET` | `REGISTRATION_ENABLED` | Behavior |
|---------------------------|------------------------|----------|
| Not set | `false` | **Disabled** - No registration allowed |
| Not set | `true` | **Open** - No code required |
| Set | `false` | **Disabled** - No registration allowed |
| Set | `true` | **Protected** - 6-digit TOTP code required |

**Code Rotation:**
- Registration code is logged once when it rotates (every 30 seconds)
- Code is written to `/data/registration_code.txt`
- Log format: `[INFO] REGISTRATION CODE: 123456 (expires in 30s)`

## Auto-Hide Feature

Password and notes fields auto-hide after **15 seconds** of being visible:

- **Countdown timer**: Shows remaining seconds on eye button (e.g., "👁️ 15s")
- **Independent timers**: Password and notes have separate countdowns
- **Manual toggle**: Click eye icon to show/hide content
- **OTP always visible**: TOTP codes stay visible (user can manually hide)
- **Toast notification**: "Content hidden for security" appears on auto-hide

## Entry-Level 2FA (TOTP)

- `EntryForm` has a dedicated **2FA / TOTP (optional)** field for a pass-otp
  `otpauth://totp/...` URI.
- The URI is appended to the entry content as its own line and PGP-encrypted
  client-side with the password. There is **no database column** for it.
- `splitEntryContent()` / `buildEntryContent()` in `frontend/src/lib/otp.ts`
  handle parsing and serialization; `useEntry` strips the URI from Notes and
  `OTPDisplay` renders the 6-digit code after decryption.
- Only TOTP is supported (not HOTP). Invalid URIs show a validation hint.
- Tests: `frontend/src/lib/otp.test.ts` (unit) and the `TOTP secret` case in
  `frontend/tests/e2e/entries.spec.ts` (E2E).

## Git Sync

Manual push/pull sync to any Git repository (GitHub, GitLab, Gitea):

- **PGP-encrypted PAT**: PAT → PGP encrypt → stored in `git_config.encrypted_pat`
- **Manual sync only**: User clicks Push/Pull buttons in Settings (confirmation
  dialog first)
- **Zero-knowledge**: Server stores encrypted blob, can't decrypt
- **Overwrite guards**: push/pull compare the remote tip and entry hashes with
  `git_config.last_synced_commit` / `last_synced_entries_hash`; conflicts return
  HTTP 409 `{code:"sync_conflict", reason}` and the UI offers an explicit Force
  action. Push also uses go-git `RequireRemoteRefs` against the cloned tip.
  Failed operations are recorded in `git_sync_log` with the token redacted.
- **Branch**: `git_config.branch` is honored by clone/push (`HEAD` = remote
  default); configured branch is selectable in Git Sync → Update Configuration.
- **3-way merge**: `POST /api/{fp}/git/merge` uses the per-path ciphertext hash
  snapshot in `git_sync_base` (updated after every successful push/pull/merge)
  to auto-merge one-sided changes. Conflicts return HTTP 409
  `{code:"merge_conflict", conflicts:[{path, reason, local?, remote?}]}` with
  base64 ciphertext sides and no writes; callers retry with
  `resolutions: {path: "local"|"remote"}`. Server never decrypts. Merge commits
  go on top of the remote tip with `RequireRemoteRefs` CAS; DB entries, state
  and base update together only after the push succeeds. Code: `srv/git_merge.go`.
- **Merge UI**: `GitMergeConflicts.tsx` + `GitSync.tsx` (+ Settings quick Merge
  auto-start). Only conflicts are listed, one card per entry with independent
  Keep local / Keep remote choices. Previews are metadata-only by default; Show
  content prompts for the PGP passphrase and calls `decryptBinaryVerified`
  client-side. Decrypted text stays in component state only. Responsive CSS
  lives at the end of `frontend/src/style.css` (2 cols >768px, stacked on
  phones, sticky Apply/Cancel, 44–48px targets).

See [GITSYNC.md](GITSYNC.md) for full documentation.

## Device Transfer (encrypted key handoff, protocol v2)

Temporary, client-encrypted PGP key transfer between devices:

- Source device: the user enters a **pairing code** (masked, never displayed,
 never sent to the server). The client also generates a random **link secret**
 (16 bytes, URL fragment of the link/QR, never sent to the server) and a random
 **approval secret** (kept in the source tab; only its SHA-256 is uploaded).
 The already passphrase-protected private key is encrypted with
 PBKDF2-SHA256 (600k, input = pairing code + link secret) → HKDF-SHA256 into
 separate AES-256-GCM (encryption) and HMAC (pairing proof) keys, and the
 envelope (`version: 2`) is uploaded with `approval_hash`.
- The server keeps the ciphertext **in memory only** for **15 minutes**, bound
 to the account fingerprint, and clears it on redeem/expiry/deny. It is never
 written to disk; a server restart invalidates active transfers.
 (Migration 015 drops the old `key_transfers` table.) It never sees the pairing
 code, link secret, approval secret or PGP passphrase.
- The source device displays a QR code **and** the link (for desktops without a
 camera). The target device logs in, enters the same pairing code, **fetches
 the envelope with the one-time link token** (a bare login is not enough),
 and **verifies the code locally**.
- The target device sends an HMAC **pairing proof**; the source device verifies
 it locally, shows the requesting **IP / User-Agent / time**, and only then
 enables **Approve**. Approve/Deny must present the **approval secret**, so
 another session of the same account cannot approve. Revoke (`DELETE`) stays
 open to any session of the account.
- After approval the target device redeems (single-use) and imports the key.
 The PGP passphrase is only requested when unlocking entries.
- v1 envelopes/links (no `k=` fragment, flat create body, `GET …/envelope`) are
 rejected. Code: `srv/keytransfer*.go`, `frontend/src/lib/keyTransfer.ts`.

Endpoints: `POST /api/{fp}/key-transfer` (`{envelope, approval_hash}`),
`POST /api/{fp}/key-transfer/envelope` (`{token}`),
`POST /api/{fp}/key-transfer/request`,
`POST /api/{fp}/key-transfer/approve` (`{approval_secret}`),
`POST /api/{fp}/key-transfer/deny` (`{approval_secret}`),
`POST /api/{fp}/key-transfer/redeem`,
`DELETE /api/{fp}/key-transfer`,
`GET /api/{fp}/key-transfer/status`.

## Entry Signing (opt-in integrity)

- Entries are encrypted to the public key, which the server and a Git remote
 also know. `Account.signEntries` (in-memory session, persisted via server settings) makes the client
 sign-then-encrypt (`encryptBinary(text, publicKey, signingKey)`).
- `decryptBinaryVerified(enc, key, publicKey, { requireSignature })` returns
 `valid` / `unsigned`; a present-but-invalid signature throws
 `InvalidSignatureError` and blocks the entry (always, even if signing is off).
 Unsigned entries only warn when signing is enabled, unless
 `requireSignature` is set, in which case they throw `UnsignedEntryError`.
- `Account.strictSigning` (in-memory session, persisted via server settings; implies `signEntries`) is
 "strict mode": `useEntry` (view) and `EntryForm` (edit) pass
 `requireSignature: !!account.strictSigning`. Enabling it checks every entry
 (needs the unlocked key) and is refused while any entry is unsigned; turning
 signing off clears it. "Sign all entries" does not enforce it, so it still
 works in strict mode.
- `lib/signing.ts` exports `isSigningEnabled(account)`, which treats either flag
 as on, so a strict device always signs its own saves (import included).
- Import and re-encrypt also sign when signing is enabled
 (`processImport(..., signingKey)` / `ReencryptDialog`). If the key is locked
 they ask for the account passphrase instead of writing an unsigned entry.
- Saving with signing on needs the unlocked key (passphrase prompt otherwise);
 enabling strict mode, "Sign all entries", import and re-encrypt also prompt
 when the key is locked.
- Settings → Entry Signing (`SigningSettings.tsx`) has the signing toggle, the
 strict toggle (`data-testid="strict-signing-toggle"`) and "Sign all entries"
 (skips already signed/undecryptable entries).
- Signatures on entries live inside the encrypted blob; the server never sees
 or checks them.
- **Account-wide strict mode** ("Enforce strict mode on all my devices"):
 `lib/policy.ts` signs `{type, fingerprint, version, strict, issued}` as an
 OpenPGP cleartext message (`signCleartext`) and `PUT /api/{fp}/policy` stores
 it as an opaque blob in `account_policy` (migration 016; `srv/policy.go`, the
 server only enforces a strictly increasing `version`, max step 1000, max
 16 KiB, per-account updates bounded by `POLICY_RATE_LIMIT`, and never verifies
 or logs the blob). `MainApp` calls `syncAccountPolicy()` after login and when
 the tab becomes visible; it is throttled (5 minutes on success, 30 seconds
 after a failure) and `useEntry` / `EntryForm` call `awaitPolicySync()` before
 opening entries so a failed fetch is retried. `evaluatePolicy()` verifies
 against the account public key, requires the signed fingerprint and version
 to match, rejects older versions (anti-rollback), re-applies strict flags if
 the server-side settings mirror was tampered with, and never relaxes on an
 invalid, older, missing or unreachable policy (`policy-warning` banner
 instead). A strict policy sets `strictSigning` + `signEntries`; the per-device
 toggles are disabled while `Account.policyStrict` is set.
- Blocked entries (`InvalidSignatureError` / `UnsignedEntryError`) offer
 `Download encrypted entry (.gpg)` (`downloadRaw`, uses the existing
 `GET /api/{fp}/entries/{path}`).
- Tests: `frontend/src/lib/crypto.test.ts`, `frontend/src/lib/policy.test.ts`,
 `frontend/src/lib/policy_warning.test.ts`, `frontend/src/lib/import.test.ts`,
 `srv/policy_test.go`, `frontend/tests/e2e/signing.spec.ts` (strict-mode
 downgrade, account-wide policy on a fresh device, forged policy, lifting it,
 signing on import).

## Argon2id key protection (always)

`generateKeyPair()` and `changePrivateKeyPassphrase()` always protect the key with
Argon2id (RFC 9580, AEAD); there is no iterated-S2K option for new protection.
In the DEK architecture the armored key is additionally sealed with the account
DEK (`WPD1`), while the DEK itself is wrapped with the login password.
Reading is still backward compatible: legacy iterated-S2K keys unlock normally,
`getKeyProtection()` reports `argon2 | iterated | unprotected`, and
`upgradeKeyProtection(key, passphrase)` re-wraps a legacy key in place (same
passphrase; verified Argon2id + fingerprint + decrypt before it is returned).
Settings → PGP Key Management shows `data-testid="legacy-key-protection"` with
`upgrade-key-protection` / `upgrade-passphrase` / `confirm-upgrade-protection`
only while the stored key is `iterated`. Needs WebAssembly (no fallback: a clear
error is thrown when it is disabled), so the CSP (`srv/server.go` and
`frontend/public/_headers`) includes `'wasm-unsafe-eval'`. Exported keys need GnuPG 2.5+.
Tests: `crypto.test.ts` ("Argon2id key protection"), `e2e/passphrase.spec.ts`.

## PGP Passphrase Change

Settings → PGP Key Management → Change PGP Passphrase performs a purely
client-side re-wrap:

- Decrypt the private key with the current passphrase, re-encrypt with
  `openpgp.encryptKey(newPassphrase)`, verify the fingerprint and decrypt the
  new blob once before sealing it with the DEK and saving it to the server
  (`PUT /api/{fp}/key`). The DEK / wrapped DEK are unchanged.
- The key material, fingerprint, public key and entries are unchanged; no
  entry re-encryption and the PGP passphrase never leaves the browser.
- The login password is separate and unaffected.
- Clear the cached private key after the change (the next unlock uses the new
  passphrase).
- Other devices and previously exported `.asc` backups still use the old
  passphrase; re-export/update them. Cancel active device transfers first.

## Zero Client-Side Persistence & Email Login ID

- `users.email` is unique (case-insensitive partial index) and is the human login ID; `users.fingerprint` remains the PGP key identity used by all `/api/{fingerprint}/...` routes and Git sync.
- New PGP keys embed the login email in their user ID (`generateKeyPair(passphrase, email)`); Setup validates imported keys have the matching email. Login accepts the email or, for legacy accounts, a fingerprint fallback.
- **LUKS-like master key**: every new client account generates a random 32-byte account DEK. `users.wrapped_dek` stores `PBKDF2-SHA256(600k, login password) -> AES-256-GCM` encryption of the DEK. `users.encrypted_private_key` stores the PGP-passphrase-protected (Argon2id) armored private key sealed with the DEK (`WPD1:<base64>`).
- **DEK-sealed blob**: only the PGP private key is sealed with the DEK (`WPD1:<base64>` around the armored PGP-passphrase-protected key). Entries remain raw PGP messages encrypted to the account public key; git PAT/SSH blobs remain raw PGP; label is plaintext; account policy is signed cleartext. Legacy `WPD1` entries/strings still open if present.
- **Unlock path**: login password unwraps the DEK (`GET /api/session` gives `wrapped_dek`); the DEK unseals the PGP private key; the PGP passphrase decrypts the private key (Argon2id); the private key decrypts raw PGP entries. Raw PGP entries are useless without the private key, so double-protecting the private key (login password + PGP passphrase) protects the whole vault. Writing a new unsigned entry uses only the public key; signing needs the unlocked private key.
- After a page reload the cookie restores the account metadata, but the DEK is not in memory; `VaultUnlock.tsx` asks for the login password once to unwrap the DEK. Fresh login/Setup/Transfer unlock it immediately with the password entered there.
- Password change re-wraps the DEK with the new login password client-side and sends it with `POST /api/{fp}/password` (`wrapped_dek`), updated atomically. `PUT /api/{fp}/dek` can replace the wrapper separately. PGP passphrase change re-seals only the private key blob (DEK/public key unchanged).
- Legacy accounts without `wrapped_dek` are migrated on web login (`session.ensureVault`): a fresh DEK is wrapped with the login password and the existing armored key is sealed; old PGP entries stay readable via the legacy fallback.
- Server metadata that must remain server-readable (email, password hash, public key, fingerprint, TOTP secret under `DATA_ENCRYPTION_KEY`, audit IP/UA, entry path/folder names, label, signed-policy payload, git repo URL/branch) is not DEK-sealed. Path metadata is intentionally still clear for API routing/listing/Git sync.
- Git sync remote entries are raw PGP `.gpg` blobs again (pass/gpg compatible); client-side import/export is also pass-compatible (`lib/export.ts` still unwraps legacy sealed entries if any).
- `users.label`, `sign_entries`, `strict_signing`, `policy_version`, `policy_strict` mirror account settings on the server for `GET /api/session`; no account data is persisted in the browser. Client `storage.ts` account helpers operate on session memory and sync changes with `PUT /api/{fp}/key` / `PUT /api/{fp}/settings`.
- `client` 401 handling: `ApiClient.guardedFetch` only dispatches `session-expired` when the server's 401 error is a session-ending one (`unauthorized`/session expired/revoked); re-auth failures such as `invalid current password` return to the caller without logging out.
- `policy.ts` treats the last verified signed policy as authoritative: if the server-side settings mirror is tampered with (e.g. strict mode disabled while the signed policy still says strict), `evaluatePolicy` re-applies the strict/signing flags.

## Security Rules

- Never log passwords, tokens, or encrypted content
- Only trust forwarded headers (`X-Forwarded-*`) from `TRUSTED_PROXIES`
- Never expose test hooks (`window.__webpass`) in production builds (`VITE_E2E` only)
- Secret fields (PGP passphrase, pairing/transfer codes, PAT, SSH key passphrase)
 use `autocomplete="one-time-code"` plus `data-lpignore` / `data-bwignore` /
 `data-1p-ignore`; only the login password uses `current-password` /
 `new-password`. Preact needs the lowercase attribute (`autoComplete` renders as
 `auto-complete` and is ignored by browsers).
- 2FA state comes from `GET /api/{fp}/totp/status`, not from session state.
 Disabling 2FA (`POST /totp/disable`) requires the login password plus a current
 TOTP code or an unused recovery code, and clears both the secret and the
 recovery codes; existing sessions stay valid.
- When an account already has MFA (TOTP or a passkey), sensitive changes must
 prove the existing factor in addition to the login password: `/totp/confirm`,
 `/webauthn/register/begin`, `DELETE /webauthn/credentials/{id}`,
 `/password` and `DELETE /account` accept `current_code` (TOTP or recovery) or
 `mfa_reauth_token` from `POST /webauthn/reauth/{begin,finish}`. TOTP codes
 used for these checks and for `/totp/disable` are atomically consumed
 (`ClaimTOTPStep` / `MarkRecoveryCodeUsed`) so they cannot be replayed.
- Cookies are always `Secure` and host-only; `webpass_auth` is `HttpOnly`
 (Path=/api) and `webpass_csrf` has Path=/. `SameSite=Strict` by default.
 Optional `FRONTEND_ORIGIN` (one exact origin, HTTPS except localhost) for a
 split frontend/API deployment: only that origin gets CORS, cookies switch to
 `SameSite=None`, and safe responses expose `X-CSRF-Token` so the SPA can
 bootstrap CSRF via `GET /api/health` with credentials. Leave unset for the
 recommended same-origin/reverse-proxy deployment.
- CSRF validation only accepts the `X-CSRF-Token` header; there is no
 form-field fallback.
- Registration mode is not exposed by any public endpoint. Setup always shows
 an optional registration-code field and handles disabled / code-required
 errors from `POST /api`; `scripts/create-account.sh` does the same.
- New accounts start with a random non-zero `session_version`, so a JWT from a
 deleted account never becomes valid again if the same fingerprint is
 re-registered.
- Never persist account, key or settings data in the browser (no IndexedDB/localStorage/sessionStorage); keep it in the in-memory session and restore from `GET /api/session`
- Never send the PGP passphrase or an unencrypted private key to the server; only the passphrase-protected (Argon2id) wrapped key blob is stored
- Authenticated API calls must go through `ApiClient.guardedFetch`: it dispatches
  `session-expired` only for session-ending 401 responses (re-auth failures such as
  `invalid current password` stay in the modal) and refreshes the idle clock (`onActivity`) on success.
  Raw `fetch` is only for unauthenticated endpoints (registration, version,
  logout); using it for an authenticated endpoint silently skips both.
- Always validate JWT fingerprint matches request path
- CORS must be configured for production origins
- Git PAT tokens: only accept over HTTPS, never store plaintext
- Releases: binaries and images get a Sigstore build-provenance attestation
  (`actions/attest-build-provenance`); the release job never overwrites an existing
  release (no `--clobber`). Production images are deployed by digest, never `latest`.
  Verify with `gh attestation verify --repo johnwmail/webpass`.
- Pin every GitHub Action to a full commit SHA (`uses: owner/repo@<sha> # vX`) and
  every Docker base image to a digest; Dependabot updates both. Never use a movable tag
- No third-party origins in the CSP: fonts are self-hosted, `font-src 'self'`;
  `Referrer-Policy: no-referrer` in both `srv/server.go` and `_headers`
- Back up the DB (`sqlite3 .backup`) separately from `DATA_ENCRYPTION_KEY` (external secret store); never store the key next to the DB or in the same backup

## Deployment

See [DEPLOY.md](DEPLOY.md) for:
- Docker / docker-compose

## Testing Checklist

Before committing Go code changes:

- [ ] Format: `go fmt ./...`
- [ ] Vet: `go vet ./...`
- [ ] Lint: `golangci-lint run` (if available)
- [ ] Tests pass: `go test ./...`
- [ ] Build succeeds: `go build -o webpass-server ./cmd/srv`

Before committing frontend changes:

- [ ] Frontend builds: `cd frontend && npm run build` (and `grep -r __webpass frontend/dist` finds nothing)
- [ ] Type check passes: `cd frontend && npm run typecheck`
- [ ] Playwright E2E tests pass: `cd frontend && npx playwright test`

General:

- [ ] No hardcoded secrets in code
- [ ] `.env` files are gitignored

## E2E Testing (Playwright)

Run browser-based integration tests (server runs on **port 18080**, configured in `playwright.config.ts`):

```bash
# Install dependencies (one-time)
cd frontend
npm install -D @playwright/test
npx playwright install chromium

# Build the E2E flavour of the SPA (exposes window.__webpass for a few specs).
# Production builds must NOT set VITE_E2E; CI fails if __webpass is in dist.
VITE_E2E=true npm run build

# Run all tests (server starts automatically on port 18080)
npx playwright test

# Run with UI (interactive)
npx playwright test --ui

# Run specific test
npx playwright test -g "login"

# View HTML report
npx playwright show-report
```

`./playwright-e2e-test.sh` (in `frontend/`) runs every phase the way CI does.
