# 🔐 WebPass

A web-based password manager with zero-knowledge architecture. All cryptography happens client-side in the browser using OpenPGP.js. The server stores only encrypted blobs and a PGP-passphrase-protected (Argon2id) private key — it never sees plaintext passwords, PGP passphrases or decrypted private keys.

[![CI](https://github.com/johnwmail/webpass/actions/workflows/ci.yml/badge.svg)](https://github.com/johnwmail/webpass/actions/workflows/ci.yml)
[![Integration Tests](https://github.com/johnwmail/webpass/actions/workflows/integration-test.yml/badge.svg)](https://github.com/johnwmail/webpass/actions/workflows/integration-test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Go Version](https://img.shields.io/badge/Go-1.26+-00ADD8?logo=go)](https://go.dev)

## ✨ Features

- **Client-side encryption** — PGP encryption/decryption in the browser with OpenPGP.js
- **Zero-knowledge architecture** — Server never sees plaintext passwords or private keys
- **Multi-user support** — Login ID is the PGP key email (unique); the PGP key fingerprint remains the key identity
- **Two-factor authentication** — Optional TOTP (2FA) for server access
- **Import/Export** — Compatible with standard `.password-store` directory format (pass CLI compatible)
- **Password generator** — Configurable random password generation
- **Session management** — 30-minute hard session limit (JWT/cookie) plus a 5-minute inactivity limit; both configurable, and the footer shows the time left
- **Git sync** — Backup and sync encrypted entries to any Git repository (GitHub, GitLab, Gitea); entries are raw PGP `.gpg` blobs (pass/gpg compatible)
- **TOTP codes** — Store and generate TOTP codes using `otpauth://` URI format (pass-otp compatible)
- **Theme toggle** — Auto-switching light/dark themes based on time of day (8AM-10PM)
- **Zero client-side persistence** — No IndexedDB, localStorage or sessionStorage for account data; the wrapped key, master key and settings are fetched into memory per session and cleared on logout/close
- **LUKS-like master key (DEK)** — a random account DEK is wrapped with the login password; the DEK seals the PGP private key client-side (double protection: login password + PGP passphrase). Entries stay as raw PGP messages encrypted to the public key; without the private key they are useless
- **Account management** — Permanently delete account with passphrase confirmation
- **Entry signing (optional)** — sign entries with your PGP key so tampering by the server or the Git remote is detected; optional strict mode refuses unsigned entries, on one device or all of them
- **Argon2id key protection** — the private key is always protected with Argon2id (RFC 9580); keys from older versions still unlock and can be upgraded in one click
- **Auto-hide sensitive content** — Password and notes auto-hide after 15 seconds with countdown timer
- **PGP key auto-lock** — Decrypted PGP key auto-locks after 30s of inactivity
- **Rate limiting** — Sliding window rate limiting on authentication endpoints (5 attempts / 15 min default)
- **Registration protection** — TOTP-based registration codes to prevent unauthorized account creation

## 🏗️ Architecture

```
┌─────────────────────────────────────┐
│  Browser (SPA)                      │
│  + OpenPGP.js + in-memory key only  │
│  + PGP encrypt/decrypt              │
│  + TOTP code generation             │
└────────────────────────────────────┘
               │ HTTPS + same-origin cookies + CSRF
┌──────────────▼──────────────────────┐
│  Go API Server (SQLite backend)     │
│  + Cookie auth + bcrypt + TOTP      │
│  + Rate limiting                    │
│  + Git sync (go-git)                │
└─────────────────────────────────────┘
               │ HTTPS (PAT) / SSH (key)
┌──────────────▼──────────────────────┐
│  Remote Git Repo (optional)         │
│  └── *.gpg (encrypted blobs)        │
└─────────────────────────────────────┘
```

## 🛠️ Tech Stack

| Layer    | Technology                              |
| -------- | --------------------------------------- |
| Frontend | TypeScript + Preact + Vite             |
| Crypto   | OpenPGP.js + Web Crypto API (PBKDF2)   |
| Backend  | Go 1.26 + SQLite (pure-Go, no CGO)     |
| Git      | go-git (pure Go, no Git CLI needed)    |
| Auth     | httpOnly session cookie + CSRF + bcrypt + TOTP/WebAuthn |
| Testing  | Playwright (88 E2E tests) + Vitest     |
| Deploy   | Single binary (embedded SPA) / Docker  |

## 🚀 Quick Start

### Prerequisites

- Go 1.26+
- Node.js 24+
- npm
- Docker (for container deployment)

### Build

The frontend is embedded into the Go binary, so a single build produces one
self-contained executable that serves both the API and the SPA.

```bash
# 1. Build the frontend (output goes to frontend/dist)
cd frontend && npm run build && cd ..

# 2. Build the single binary (embeds frontend/dist)
go build -o webpass-server ./cmd/srv
```

> The Go build still compiles if `frontend/dist` only contains the committed
> placeholder, but the resulting binary serves no UI. To serve assets from disk
> instead of embedding them (e.g. local dev with live edits), set `STATIC_DIR`.

### Run

```bash
# Set environment variables
export JWT_SECRET=$(openssl rand -hex 32)
export DATA_ENCRYPTION_KEY=$(openssl rand -hex 32)
export DB_PATH=./db.sqlite3

# Run server (development)
go run ./cmd/srv

# Or run the compiled binary
./webpass-server
```

Server listens on `:8080` by default.

### Create an account from the CLI

The web UI normally creates the account because it generates the OpenPGP
keypair in the browser. The login email is embedded in the PGP key user ID.
For headless setups, `scripts/create-account.sh` can register an account with
**your existing key** or generate a new one (the email is derived from the key
if `--email` is omitted):

```bash
# Use an existing key from the local GnuPG keyring
./scripts/create-account.sh --url https://webpass.example.com \
    --gpg-key you@example.com --pgp-passphrase 'key-passphrase'

# Use an existing private key file
./scripts/create-account.sh --url https://webpass.example.com \
    --private-key ~/my-key.private.asc

# Generate a new keypair
./scripts/create-account.sh --url https://webpass.example.com
```

The script writes the armored public/private keys next to the current directory
(or `--out-dir`). Import the private key into the web UI (Setup → Import key)
to use the same account there. Keep the private key and its passphrase backed
up: without them the encrypted vault cannot be recovered. Run
`./scripts/create-account.sh --help` for all options (`bash`, `curl`,
`gpg` >= 2.2, `jq`).

### Import a pass(1) password store

The client-side export archive is pass-compatible. If the account uses the
**same key** as your `pass` store, import the encrypted entries directly:

```bash
./scripts/import-passstore.sh --url https://webpass.example.com \
    --fingerprint <PGP-FPR> --store ~/.password-store
```

The script verifies that the store's recipients match the account key and
uploads the `.gpg` files through `POST /api/{fingerprint}/import`. It supports
`--totp CODE` / `--recovery-code CODE` when 2FA is enabled and `--dry-run` to
preview the paths.

If the account key differs from the store key, use the web UI import
(Settings → Import), which decrypts and re-encrypts each entry with the
account key. Create the archive with:

```bash
tar -czf passstore.tar.gz -C ~/.password-store .
```

### Change the PGP passphrase

Open **Settings → PGP Key Management → Change PGP Passphrase**. The client
decrypts the private key with the current passphrase and re-encrypts it with
the new one; the key, fingerprint, public key and all entries stay the same.
Only the new DEK-sealed key blob is sent to the server (`PUT /api/{fp}/key`);
the passphrase and DEK never leave the browser in plaintext. Changing the login
password re-wraps the DEK with the new password (`wrapped_dek` sent with the
password-change request).

- The **login password is separate** and is not changed.
- **Other devices** and previously exported `.asc` backups still use the old
  passphrase. Re-export the private key and update them, or use device transfer.
- Cancel any active device transfer first.
- The key is locked after the change; unlock it again with the new passphrase.
- **Always Argon2id**: new keys and every passphrase change use the RFC 9580
  Argon2id string-to-key (AEAD-protected), which is far more expensive to
  brute-force offline than the old iterated-and-salted S2K (matters for exported
  `.asc` backups and the server-held wrapped key). There is no option to go back.
  Trade-offs: exported private keys need GnuPG 2.5+ (or another RFC 9580 tool)
  to be imported, and unlocking needs WebAssembly (the CSP allows
  `'wasm-unsafe-eval'`; browsers that disable it, such as Lockdown Mode, cannot
  create or unlock these keys).
- **Older keys keep working.** A key created by an earlier version (iterated
  S2K) still unlocks with its passphrase. **Settings → PGP Key Management**
  then shows *Upgrade to Argon2id*: enter the current passphrase and the key is
  re-wrapped in place (same passphrase, fingerprint and entries; verified before
  it replaces the stored key). Changing the passphrase upgrades it too.

### Entry signing (integrity)

Entries are encrypted to your public key, which the server and a Git remote
also have, so an attacker who controls either could swap in a different entry
and WebPass could not tell. With **Settings → Entry Signing → Sign new and
edited entries**, each saved entry is signed with your private key
(sign-then-encrypt) and the signature is verified whenever an entry is opened.

- Opt-in and per device; nothing changes until you enable it. Saving a signed
  entry (new or edited) needs your PGP passphrase when the key is locked.
- A signature that is present but invalid **blocks** the entry ("Signature check
  failed…"), whether or not signing is enabled.
- With signing enabled, entries without a signature (created earlier, imported,
  or changed outside WebPass) show a warning. **Sign all entries** signs every
  entry that is not signed yet; entries that fail to decrypt or verify are
  skipped and listed. Signing all needs your PGP passphrase when the key is
  locked.
- **Strict: block unsigned entries** (per device, off by default) refuses to open
  or edit an entry without a signature, so an attacker cannot downgrade a signed
  entry to an unsigned copy. Turning it on needs signing enabled and your PGP
  passphrase (the check decrypts every entry); it is refused while any entry is
  still unsigned, and the message lists them. Turning signing off also turns
  strict mode off. "Sign all entries" still works in strict mode.
- **Enforce strict mode on all my devices** (off by default) turns it on everywhere
  at once. It does the same entry check as strict mode, then signs a small
  *account policy* with your PGP private key and stores it on the server (needs
  your PGP passphrase). Each device verifies the policy against your public key
  after login and switches signing and strict mode on; the per-device switches
  are locked while it is on. Turning it off publishes a newer policy that lifts
  it on every device.
  - The server only stores the signed blob. It cannot read a secret from it or
    forge it: a policy is bound to your account fingerprint and has a version
    that only increases, and each device remembers the highest version it has
    seen, so a bad, forged or older policy is ignored and reported with a
    warning banner (a device never relaxes because of it).
  - A device that has never seen a policy cannot tell that the server withheld
    it or replayed an older signed one; the first login on a new browser
    therefore trusts the server once. Strict/signing flags are returned by
    `GET /api/session`; the last verified signed policy remains authoritative
    and is re-applied if the server-side settings record is tampered with.
- Entries are only checked when you open them (listing, searching and Git
  sync do not verify signatures). If an entry is blocked (bad signature, or
  unsigned under strict mode), **Download encrypted entry (.gpg)** saves it as
  stored on the server so you can inspect it offline with `gpg --decrypt`.
- Signed entries remain normal OpenPGP messages: `gpg`/`pass` can still decrypt
  them (and `gpg` will verify the signature).

### Transfer an account to a new device

1. On the old device open **Settings → Device Transfer**, enter a temporary
   pairing code twice and press **Create 15-minute link**.
2. On the new device scan the QR code or open the displayed link, log in, and
   enter the **same pairing code**. The client downloads the ciphertext (the
   link's one-time token is required) and verifies the pairing code locally;
   it then sends a pairing-code proof.
3. The old device shows the requesting device's **IP and User-Agent** and only
   enables **Approve** after verifying the proof locally. Press **Approve** (or
   **Deny**).
4. The encrypted private key is imported. You will be asked for your PGP
   passphrase only when you unlock an entry on the new device.

Protocol v2 uses three secrets, none of which the server ever sees:

- the **pairing code** you choose (typed on both devices);
- a random **link secret** carried in the link's URL fragment (`#/transfer?…&k=…`;
  browsers never send fragments to servers). It is mixed into the key
  derivation, so the pairing code cannot be brute-forced offline from the
  ciphertext the server holds;
- an **approval secret** that stays in the old device's tab. Only its SHA-256 is
  uploaded, and approve/deny must present it, so another logged-in session
  cannot approve a pending request.

The already passphrase-protected private key is wrapped with PBKDF2-SHA256
(600k) → HKDF-SHA256 into separate AES-256-GCM and HMAC keys. The server keeps
the ciphertext **in memory only** for 15 minutes (single-use,
fingerprint-bound); it is **never written to disk** and a server restart
invalidates active transfers. Treat the link as sensitive: it contains the
one-time token and the link secret.

> **Compatibility:** v2 is not compatible with v1 links/envelopes. Update both
> the server and every client (including a Cloudflare Pages frontend), then
> create a new link.

##  Deployment

### Docker

```bash
# Build image locally from this checkout
docker build -t webpass:latest .

# Run container
docker run -d \
  --name webpass \
  -p 127.0.0.1:8080:8080 \
  -v webpass-data:/data \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e DATA_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  --read-only \
  --security-opt no-new-privileges:true \
  webpass:latest
```

Authentication always uses an httpOnly, `Secure`, `SameSite=Strict` session
cookie plus a double-submit CSRF cookie, so sessions survive page reloads and
the token is not readable by JavaScript. There is no bearer-token mode. The
cookies are `Secure`, so serve WebPass over HTTPS (a TLS reverse proxy in
front; `localhost`/`127.0.0.1` is exempt). Plain-HTTP access on a non-loopback
address is not supported.

### Deploying a release image (by digest)

Release images are published to `ghcr.io/johnwmail/webpass` and Docker Hub. Tags
such as `latest` or `0.14.0` can be moved, so pin the **digest** in production:

```bash
docker pull ghcr.io/johnwmail/webpass:0.14.0
docker inspect --format '{{index .RepoDigests 0}}' ghcr.io/johnwmail/webpass:0.14.0
# -> ghcr.io/johnwmail/webpass@sha256:...   (put this in WEBPASS_IMAGE or your run command)
```

The same digest is printed in the **Build Container** job summary of each release.

### Verify a release

Every release binary and every container image carries a signed build
provenance attestation created by this repository's GitHub Actions workflow
(Sigstore keyless signing; no keys to manage). Check it before you deploy:

```bash
# Binary (download from the GitHub release page)
gh attestation verify webpass-server-linux-amd64 --repo johnwmail/webpass

# Container image (by digest)
gh attestation verify oci://ghcr.io/johnwmail/webpass@sha256:<digest> --repo johnwmail/webpass
```

A failed verification means the file or image was not built by this repository's
release workflow. Do not run it.

### Docker Compose

```bash
# Configure environment
cp .env.example .env
# Edit .env and set JWT_SECRET and DATA_ENCRYPTION_KEY
# Production: set WEBPASS_IMAGE=ghcr.io/johnwmail/webpass@sha256:<digest>
# (otherwise the image is built from this checkout as webpass:local)

# Start (build locally if no WEBPASS_IMAGE is set)
docker compose up -d --build
```

The compose file publishes the port on **127.0.0.1 only**: put a TLS reverse
proxy in front of it and set `TRUSTED_PROXIES` to the proxy's address. For a
bare-metal/systemd/rc.d install, bind the app itself to loopback with
`LISTEN_ADDR=127.0.0.1:8080` (it overrides `PORT`; the container keeps listening
on `0.0.0.0` so the published port works). For a quick LAN test set
`BIND_ADDRESS=0.0.0.0` (and optionally `HOST_PORT`) in `.env` — the app itself
speaks plain HTTP, so do not expose it that way on the internet. Because the
session cookie is `Secure`, a plain-HTTP LAN test on a non-loopback address is
not supported: use a TLS reverse proxy or test on `localhost`.

### Cloudflare Pages (frontend only)

`frontend/public/_headers` is copied into the build and gives a Pages
deployment the same CSP and security headers as the Go server (the only
difference is `connect-src`, which allows `https:` because the server URL is
chosen at runtime). Build with `npm run build` (never with `VITE_E2E`, see
Testing).

### OpenBSD

WebPass cross-compiles to a static `openbsd/amd64` (or `arm64`) binary with all
dependencies (pure-Go SQLite, go-git, embedded SPA) — no CGO, no runtime deps.

```bash
CGO_ENABLED=0 GOOS=openbsd GOARCH=amd64 \
  go build -ldflags="-s -w" -o webpass-server ./cmd/srv
```

See [DEPLOY-OPENBSD.md](DEPLOY-OPENBSD.md) for the `rc.d` service, dedicated
user setup, and filesystem paths.

### Backups

Back up the database and Git repos (paths are the Docker defaults; on OpenBSD
see [`DEPLOY-OPENBSD.md`](DEPLOY-OPENBSD.md)):

| What | Where | Notes |
| ---- | ----- | ----- |
| SQLite database | `/data/db/db.sqlite3` (+ `-wal`, `-shm`) | WAL mode: copy it with `sqlite3 ... ".backup"` (below), not a plain `cp` while the server runs |
| Git repos | `/data/git-repos` | Encrypted PGP blobs only; optional if the Git remote holds the data |
| `DATA_ENCRYPTION_KEY` | External secret store / environment | **Do not** store it next to the database or in the same backup. Without it every stored TOTP secret is undecryptable and 2FA logins stop working |

Keep `DATA_ENCRYPTION_KEY` **outside** the database backups (separate secret
store): if the key and DB backup leak together, TOTP at-rest encryption is
useless. The server refuses to start with a persistent database when
`DATA_ENCRYPTION_KEY` is missing.

```bash
# Consistent online backup of the database (the container has no sqlite3, so
# use a throw-away one against the volume) and git repos:
docker run --rm -v webpass-data:/data -v "$PWD":/backup alpine:3 sh -c '
  apk add --no-cache sqlite >/dev/null &&
  sqlite3 /data/db/db.sqlite3 ".backup /backup/db.sqlite3" &&
  tar -C /data -czf /backup/git-repos.tar.gz git-repos'
```

To restore, stop the container, put database and git repos back into the
volume, provide the same `DATA_ENCRYPTION_KEY` from your secret store, and start
it again.

### Database Migrations & Upgrades

Migrations are applied automatically on startup via embedded SQL files in `db/migrations/`.
They are numbered (`NNN-name.sql`) and tracked in a `migrations` table — each runs exactly once.

**Forward upgrade ✅** — Fully supported. All migrations only add columns/tables,
never remove or rename. Upgrading from older versions (e.g. `v0.4.6`) to latest is safe.

**Rollback ❌** — Not supported. Because sqlc generates `SELECT *` queries, the old
binary will fail to scan rows if new columns were added. To downgrade, restore both
the binary and the database from backup.

### Upgrading from v0.11.x

Replace the binary (the embedded SPA comes with it). Nothing needs preparing:

- One new migration (`016-account-policy`) adds an `account_policy` table. It
  runs automatically and only adds a table, so rolling back to v0.11.x needs no
  database restore (the old binary ignores the table).
- New features are opt-in: **Strict: block unsigned entries** and **Enforce
  strict mode on all my devices** under Settings → Entry Signing. Run **Sign
  all entries** once per account first (strict mode refuses while any entry is
  unsigned), then switch strict mode on for this device or for all devices.
- A v0.11.x client ignores the account policy; its own settings are unaffected.

### Upgrading from v0.10.x

Server and frontend are upgraded together (the embedded SPA always matches the
binary; keep a separate Cloudflare Pages frontend on the same release). Data,
accounts, entries, passwords, 2FA and Git sync configuration are untouched, and
there is no new database migration. Things to check:

| Change | Who is affected | What to do |
| ------ | --------------- | ---------- |
| Device transfer protocol v2 | Active transfers / old links | Create a new link; v1 links are rejected (they only live 15 minutes anyway) |
| `X-Forwarded-Proto` only trusted from `TRUSTED_PROXIES` | `REQUIRE_HTTPS` or cookie-auth behind a proxy **without** `TRUSTED_PROXIES` | Set `TRUSTED_PROXIES` to the proxy address (a startup warning tells you) |
| `docker-compose.yml` binds `127.0.0.1` | Direct LAN access to the published port | Use a reverse proxy, or set `BIND_ADDRESS=0.0.0.0` |
| Git clones are shallow and size-limited | Remotes larger than 512 MiB | Raise `GIT_MAX_REPO_MB` |
| Push/pull budget (20 / 10 min / account) | Scripted sync | Raise `GIT_SYNC_RATE_LIMIT` |
| Audit log pruning (90 days / 5000 rows per account) | Anyone keeping older audit rows | Raise `AUDIT_RETENTION_DAYS` / `AUDIT_MAX_ROWS_PER_ACCOUNT` |
| Registration code lock-out | Many failed guesses (30/hour, all clients) | Wait, or raise `REGISTRATION_MAX_FAILURES` |
| Entry signing, strict signing | Nobody unless enabled | Opt-in under Settings |

Rollback to v0.10.x needs no database restore for this release, but v2
transfers and signed entries created meanwhile are not understood by the old
client (signed entries still decrypt with it; the signature is just ignored).
A key protected with Argon2id cannot be unlocked by a client older than the
release that introduced the Argon2id option (its CSP blocks WebAssembly), so do
not roll back past it once keys have been created or upgraded.

### Upgrading from v0.13.x

No database change. Things to know:

- **New keys are always Argon2id** and passphrase changes upgrade old keys; existing
  keys keep unlocking and show an *Upgrade to Argon2id* button in Settings.
  Exported private keys of upgraded/new keys need GnuPG 2.5+.
- **Cookie authentication is always enabled** (the bearer-token mode and its
  environment switch were removed). The session cookie is `Secure`, so use HTTPS
  or `localhost`; plain HTTP on a LAN address is no longer supported.
- **Fonts are self-hosted** (Inter, JetBrains Mono; latin subset) and the CSP no
  longer allows Google Fonts; custom reverse proxies that copy the CSP can drop
  those two hosts. `Referrer-Policy` is `no-referrer` everywhere.
- **`/.well-known/security.txt`** is served (RFC 9116). Replace
  `frontend/public/.well-known/security.txt` (or serve your own from `STATIC_DIR`) if you
  run a fork; its `Expires` date must be renewed before it lapses.
- **Footer idle timer**: besides the 30-minute hard limit the footer shows the
  5-minute inactivity limit (`SESSION_SOFTLIMIT_MINUTES`).
- **CI**: all GitHub Actions and Docker base images are pinned to SHA/digest;
  Dependabot keeps them current.

### Security Hardening

The container runs with:
- **Non-root user** (UID/GID 8080)
- **Read-only filesystem** (`--read-only`)
- **No privilege escalation** (`--security-opt no-new-privileges:true`)
- **Writable path** only `/data` (SQLite + git repos)

##  Testing

### Unit Tests

```bash
# Backend tests
go test ./...

# Frontend unit tests
cd frontend && npm test
```

### E2E Tests (Playwright)

Browser-based integration tests across 4 phases:

```bash
# Run comprehensive test suite
./frontend/playwright-e2e-test.sh

# Or use npx directly
cd frontend && npx playwright test

# Run with interactive UI
npx playwright test --ui

# Run with visible browser
npx playwright test --headed

# View HTML report
npx playwright show-report
```

**Test Coverage:**
- Phase 1: All non-registration tests in Protected mode
- Phase 2: Registration tests in Open mode
- Phase 3: Registration tests in Protected mode
- Phase 4: Registration tests in Disabled mode

Rate-limit and core crypto/merge logic are covered by Go/unit tests
(`go test ./...`, `cd frontend && npm test`); the Playwright suite focuses on
user-visible browser flows.

### Test builds vs production builds

A few specs reach into the app through `window.__webpass`. That hook only
exists in builds made with `VITE_E2E=true`, which `playwright-e2e-test.sh` and
the *Integration Tests* workflow set. Release, Docker and Cloudflare Pages
builds never set it, and CI fails if `__webpass` appears in the production
bundle. When running `npx playwright test` by hand, build first with
`cd frontend && VITE_E2E=true npm run build`.

### Git Sync Test Configuration

Each Git E2E test (sync, one-way overwrite and merge) creates its own
temporary bare repository under the OS temp directory and configures the app
with its `file://` URL. No external Git server or PAT is needed, and tests are
isolated from each other.

These tests require `git` on the host and `GIT_ALLOW_LOCAL_REPOS=true` for the
server. `./frontend/playwright-e2e-test.sh` and the *Integration Tests*
workflow set this automatically; when running `npx playwright test` by hand,
export it first:

```bash
cd frontend
VITE_E2E=true npm run build
GIT_ALLOW_LOCAL_REPOS=true npx playwright test
```

If `GIT_ALLOW_LOCAL_REPOS` is not `true` or `git` is unavailable, the Git sync
tests skip rather than fail.

## 📡 API Endpoints

All endpoints require the httpOnly session cookie (and the `X-CSRF-Token` header on state-changing requests) except where noted.

### Authentication & User Management

| Method | Path                              | Auth  | Description                                      |
| ------ | --------------------------------- | ----- | ------------------------------------------------ |
| POST   | `/api`                            | No    | Create user (`email` + wrapped key; CSRF required) |
| POST   | `/api/login`                      | No    | Login by PGP key email → sets session cookie or 2FA challenge (returns `fingerprint`) |
| GET    | `/api/{fingerprint}`              | No    | Get public user info                             |
| GET    | `/api/session`                    | Cookie | Restore account + wrapped key + wrapped DEK + settings into memory after reload |
| PUT    | `/api/{fingerprint}/dek`          | Cookie | Replace the login-password-wrapped DEK (password change) |
| GET    | `/api/{fingerprint}/key`          | Cookie | Fetch wrapped private key                        |
| PUT    | `/api/{fingerprint}/key`          | Cookie | Replace wrapped/sealed private key (passphrase change/upgrade) |
| PUT    | `/api/{fingerprint}/settings`     | Cookie | Persist label and signing flags (no client storage) |
| POST   | `/api/{fingerprint}/login`        | No    | Legacy path login (fingerprint) → 2FA challenge or session cookie |
| POST   | `/api/{fingerprint}/login/2fa`    | No    | Complete 2FA login                               |
| POST   | `/api/{fingerprint}/login/recovery` | No  | Login with a one-time 2FA recovery code           |
| DELETE | `/api/{fingerprint}/account`      | Cookie | Delete account permanently                       |
| POST   | `/api/{fingerprint}/password`     | Cookie | Change password (revokes other sessions)         |
| POST   | `/api/{fingerprint}/sessions/revoke` | Cookie | Revoke all sessions (log out everywhere)        |
| GET    | `/api/{fingerprint}/audit`       | Cookie | Recent security events for the account           |
| GET    | `/api/{fingerprint}/policy`      | Cookie | Account policy: signed blob + version (`null` if none) |
| PUT    | `/api/{fingerprint}/policy`      | Cookie | Store a newer client-signed policy (`{version, policy}`; version must increase) |

### Device Transfer

| Method | Path                                        | Auth | Description                                      |
| ------ | ------------------------------------------- | ---- | ------------------------------------------------ |
| POST   | `/api/{fingerprint}/key-transfer`           | Cookie | Create a 15-minute transfer (`envelope`, `approval_hash`) |
| POST   | `/api/{fingerprint}/key-transfer/envelope`  | Cookie | Fetch ciphertext (body: one-time link `token`)   |
| POST   | `/api/{fingerprint}/key-transfer/request`   | Cookie | Send the pairing-code proof and request approval |
| POST   | `/api/{fingerprint}/key-transfer/approve`   | Cookie | Approve the requesting device (`approval_secret`) |
| POST   | `/api/{fingerprint}/key-transfer/deny`      | Cookie | Deny the requesting device (`approval_secret`)   |
| POST   | `/api/{fingerprint}/key-transfer/redeem`    | Cookie | Redeem after approval (single-use)               |
| DELETE | `/api/{fingerprint}/key-transfer`           | Cookie | Revoke the active transfer                       |
| GET    | `/api/{fingerprint}/key-transfer/status`    | Cookie | Status, requesting IP/User-Agent and proof       |

### TOTP Setup

| Method | Path                              | Auth  | Description                                      |
| ------ | --------------------------------- | ----- | ------------------------------------------------ |
| POST   | `/api/{fingerprint}/totp/setup`   | Cookie | Begin TOTP 2FA setup                             |
| POST   | `/api/{fingerprint}/totp/confirm` | Cookie | Confirm TOTP 2FA setup                           |
| GET    | `/api/{fingerprint}/totp/status`  | Cookie | Whether 2FA is enabled (Settings)                |
| POST   | `/api/{fingerprint}/totp/disable` | Cookie | Disable 2FA (login password + TOTP/recovery code) |

### Entries (Password Store)

| Method | Path                              | Auth  | Description                                      |
| ------ | --------------------------------- | ----- | ------------------------------------------------ |
| GET    | `/api/{fingerprint}/entries`      | Cookie | List all entry paths                             |
| GET    | `/api/{fingerprint}/entries/*`    | Cookie | Download encrypted blob                          |
| PUT    | `/api/{fingerprint}/entries/*`    | Cookie | Upload encrypted blob                            |
| DELETE | `/api/{fingerprint}/entries/*`    | Cookie | Delete entry                                     |
| POST   | `/api/{fingerprint}/entries/move` | Cookie | Rename/move entry                                |

### Import/Export

| Method | Path                              | Auth  | Description                                      |
| ------ | --------------------------------- | ----- | ------------------------------------------------ |
| GET    | `/api/{fingerprint}/export`       | Cookie | Export all entries as `.tar.gz`                  |
| POST   | `/api/{fingerprint}/import`       | Cookie | Import password store (JSON or `.tar.gz`)        |

### Git Sync

| Method | Path                              | Auth  | Description                                      |
| ------ | --------------------------------- | ----- | ------------------------------------------------ |
| GET    | `/api/{fingerprint}/git/status`   | Cookie | Get git sync status                              |
| GET    | `/api/{fingerprint}/git/config`   | Cookie | Get git configuration                            |
| POST   | `/api/{fingerprint}/git/config`   | Cookie | Configure git sync                               |
| POST   | `/api/{fingerprint}/git/push`     | Cookie | Manual push to remote (token in body; `force` overrides a conflict) |
| POST   | `/api/{fingerprint}/git/pull`     | Cookie | Manual pull from remote (token in body; `force` overrides a conflict) |
| POST   | `/api/{fingerprint}/git/merge`    | Cookie | 3-way merge (`token`, optional per-path `resolutions`); 409 `merge_conflict` lists conflicting entries and both ciphertext sides |
| GET    | `/api/{fingerprint}/git/log`      | Cookie | Get sync operation history (last 50)             |

### System

| Method | Path                              | Auth  | Description                                      |
| ------ | --------------------------------- | ----- | ------------------------------------------------ |
| GET    | `/api/health`                     | No    | Health check                                     |
| GET    | `/api/version`                    | No    | Get server version                               |

## 🔒 Security Model

- **Zero client-side persistence** — Account data, the wrapped private key/DEK and settings live in session memory only (no IndexedDB/localStorage/sessionStorage); the httpOnly auth cookie is session-only (no `Max-Age`). After reload `VaultUnlock` asks for the login password once to unwrap the in-memory DEK
- **LUKS-like master key + PGP passphrase** — A random account DEK is wrapped with the login password (`PBKDF2-SHA256 600k -> AES-256-GCM`, `wrapped_dek`). The DEK seals the PGP-passphrase-protected (Argon2id) private key, so the private key needs both login password (to unwrap DEK) and PGP passphrase; the server never receives the DEK or PGP passphrase. Entries, git credentials and exports remain raw PGP encrypted to the public key — without the private key they are useless
- **Server-readable metadata** — Auth fields (email, password hash, public key, fingerprint), TOTP secrets (`DATA_ENCRYPTION_KEY`), audit IP/UA, entry path/folder names, label and signed policy payload remain server-readable; entry contents are PGP ciphertext and the private key blob is DEK-sealed
- **Server stores only encrypted blobs** — Database leak reveals no plaintext entries; wrapped private keys still require the PGP passphrase
- **Login by unique PGP key email** — Email is the human login ID; the key fingerprint stays the API/key identity. Passwords are bcrypt-verified server-side with timing-equalised failures
- **Session limits** — JWT expiry enforced server-side: a hard limit (`SESSION_HARDLIMIT_MINUTES`, default 30) and an inactivity limit (`SESSION_SOFTLIMIT_MINUTES`, default 5: a session that makes no API request for that long is rejected and must log in again)
- **PGP key auto-lock** — Private key automatically locked after `PGP_KEY_TIMEOUT_SECONDS` seconds of inactivity (default 30; `0` disables caching entirely); the decrypted key is only kept in memory
- **Same-origin by default** — cookies are always host-only and `Secure` (auth cookie also `HttpOnly`), `SameSite=Strict` by default. Optional `FRONTEND_ORIGIN` allows one exact split frontend origin with CORS + `SameSite=None` + CSRF header bootstrap; serving the frontend and API from the same origin (reverse proxy) is recommended
- **Request limits** — 8 MiB body cap, bounded imports, and HTTP server timeouts
- **Git remote validation** — blocks `file://` and private/loopback targets unless explicitly opted in (`GIT_ALLOW_*`)
- **Session revocation** — password/2FA changes bump a session version; `POST /api/{fp}/sessions/revoke` logs out everywhere
- **Security audit log** — login/2FA/password/session/git events with IP and user agent (`GET /api/{fp}/audit`); account deletion purges prior entries
- **2FA recovery codes** — 10 one-time codes generated when 2FA is enabled; hashes stored, reusable codes consumed atomically
- **Passkeys / WebAuthn** — Face ID, Touch ID and security keys as a second factor; password is still required first, TOTP and recovery codes remain as fallback
- **PGP passphrase rotation** — client-side re-wrap of the same key; fingerprint/entries/server unchanged; other devices and exported backups must be updated
- **Encrypted device transfer (v2)** — pairing code + random link secret (URL fragment) derive the keys client-side (PBKDF2 → HKDF); the ciphertext is held **in server memory only** for 15 minutes (never written to disk) and is only released to the holder of the one-time link token; single-use link/QR; the target device proves the code with an HMAC proof; approve/deny need a secret only the source device holds; the source device shows the requesting IP/User-Agent before enabling Approve; the server never sees the pairing code, link secret or PGP passphrase
- **Optional entry signing** — OpenPGP signatures (sign-then-encrypt) let the client detect entries forged or swapped by the server or Git remote; an invalid signature blocks the entry; optional strict mode also blocks unsigned entries (downgrade protection), per device or enforced on all devices through a PGP-signed, versioned account policy the server cannot forge or roll back
- **Trusted proxy model** — `X-Forwarded-For`/`X-Real-IP` and `X-Forwarded-Proto` are honoured only from `TRUSTED_PROXIES`; `REQUIRE_HTTPS` without it logs a warning
- **Bounded growth** — audit log retention/pruning (`AUDIT_RETENTION_DAYS`, `AUDIT_MAX_ROWS_PER_ACCOUNT`), shallow size-limited git clones (`GIT_MAX_REPO_MB`), per-account push/pull budget (`GIT_SYNC_RATE_LIMIT`)
- **Registration code lock-out** — a global failed-guess budget (`REGISTRATION_MAX_FAILURES`/hour) stops distributed enumeration of the 6-digit code
- **No test hooks in production** — `window.__webpass` only exists in `VITE_E2E` builds; CI fails if it appears in the production bundle
- **TOTP secrets encrypted at rest** — AES-256-GCM via externally supplied `DATA_ENCRYPTION_KEY` (required for persistent DBs; never stored next to the DB), with atomic replay protection and a 16-byte minimum secret
- **Password policy** — minimum 12 characters, max 72 bytes (bcrypt limit), enforced server-side
- **Security headers** — HSTS on HTTPS, `Cache-Control: no-store` for API responses, COOP/CORP, strict CSP
- **All traffic over HTTPS** required in production
- **Rate limiting** on authentication endpoints (sliding window, 5 attempts / 15 min default)
- **Registration protection** with TOTP-based codes (optional, configurable)

### Key rotation

- **JWT_SECRET**: rotating it invalidates every existing session immediately (users re-login). Generate a new value with `openssl rand -hex 32`.
- **DATA_ENCRYPTION_KEY**: encrypts TOTP secrets at rest and must be supplied externally (not in the DB directory/backups). Rotating it requires re-encrypting existing `totp_secret` values; there is no automatic rotation tool yet.
- **PGP keys**: users can export their private key from Settings and re-import it on a new account if needed.

### Reporting Vulnerabilities

**Please do not open public issues for security vulnerabilities.**

1. **Email**: Send details to the maintainers privately
2. **GitHub**: Use [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing/privately-reporting-a-security-vulnerability)

**Response Timeline:**
- **Acknowledgment**: Within 48 hours
- **Initial Assessment**: Within 1 week
- **Fix Timeline**: Depends on severity (Critical: 24-72h, High: 1-2 weeks, Medium: 2-4 weeks)

## ⚙️ Environment Variables

See [`.env.example`](.env.example) for all available options with detailed comments.

| Variable       | Required | Description                              |
| -------------- | -------- | ---------------------------------------- |
| `JWT_SECRET`   | Yes      | At least 32 random bytes for JWT signing (`openssl rand -hex 32`); placeholders rejected |
| `DB_PATH`      | No       | Path to SQLite database (default: `/data/db/db.sqlite3`) |
| `STATIC_DIR`   | No       | Serve frontend from this dir instead of embedded assets (dev only) |
| `TRUSTED_PROXIES` | No    | Proxy IPs/CIDRs allowed to supply `X-Forwarded-For` / `X-Real-IP` / `X-Forwarded-Proto` |
| `FRONTEND_ORIGIN` | No | Exact frontend origin when the frontend runs on a different domain (e.g. `https://app.example.com`). Enables CORS for that origin, `SameSite=None` cookies and CSRF header bootstrap; leave unset for same-origin deployment |
| `MAX_REQUEST_BODY_BYTES` | No | Max request body size (default: 8 MiB) |
| `GIT_ALLOW_PRIVATE_NETWORKS` | No | Allow git sync to private/LAN remotes (default: false) |
| `GIT_ALLOWED_HOSTS` | No | Comma-separated git host allowlist (subdomains included) |
| `GIT_MAX_REPO_MB` | No | Max size of a cloned remote in MiB (default: 512, range 16-8192; clones are also capped at 100,000 files) |
| `GIT_SYNC_RATE_LIMIT` | No | Push/pull operations per account per 10 minutes (default: 20, range 1-1000) |
| `POLICY_RATE_LIMIT` | No | Account policy updates per account per 10 minutes (default: 30, range 1-1000) |
| `AUDIT_RETENTION_DAYS` | No | Keep audit rows this long (default: 90, range 1-3650) |
| `AUDIT_MAX_ROWS_PER_ACCOUNT` | No | Newest audit rows kept per account (default: 5000, range 100-1000000) |
| `REQUIRE_HTTPS` | No | Reject plain-HTTP API calls and redirect pages to HTTPS (localhost exempt) |
| `OPENBSD_PLEDGE_PROMISES` | No | OpenBSD only: override pledge promises (default `stdio rpath wpath cpath inet dns unix flock fattr`) |
| `OPENBSD_UNVEIL_EXTRA_PATHS` | No | OpenBSD only: extra unveil paths (`path[:rwc]`, comma-separated) |
| `DISABLE_SANDBOX` | No | OpenBSD only: disable unveil/pledge (debug only) |
| `WEBAUTHN_RP_ID` | No | Enable passkeys; relying-party ID (registrable domain, no scheme/port) |
| `WEBAUTHN_RP_NAME` | No | Passkey display name (default: `WebPass`) |
| `WEBAUTHN_RP_ORIGINS` | No | Comma-separated allowed origins (default: `https://<RP_ID>`) |
| `DATA_ENCRYPTION_KEY` | Yes (persistent DB) | Encrypts TOTP secrets at rest (`openssl rand -hex 32`); must come from an external secret store, never stored next to the DB |
| `PORT`         | No       | HTTP listen port on all interfaces (default: `8080`) |
| `LISTEN_ADDR`  | No       | Full `host:port` to bind (for example `127.0.0.1:8080`); overrides `PORT` and `-listen`. Invalid values abort startup |
| `GIT_REPO_ROOT`| No       | Git repos directory (default: `/data/git-repos`) |
| `SESSION_HARDLIMIT_MINUTES` | No | JWT hard limit (max session time) in minutes (default: 30, range: 5-480) |
| `SESSION_SOFTLIMIT_MINUTES` | No | Inactivity limit in minutes (default: 5, range: 1-60): a session with no API request for this long is rejected (also detects a closed browser). The footer shows it next to the hard limit |
| `PGP_KEY_TIMEOUT_SECONDS` | No | Browser PGP key auto-lock after inactivity in seconds (default: 30; `0` disables caching, otherwise range 5-3600) |
| `DISABLE_FRONTEND` | No   | Disable frontend (`1` or `true`)         |
| `BCRYPT_COST`  | No       | Password hashing cost factor (default: 12, range: 10-15) |
| `RATE_LIMIT_ATTEMPTS` | No | Max requests per window (default: 5)    |
| `RATE_LIMIT_WINDOW_MINUTES` | No | Time window in minutes (default: 15) |

### Registration Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `REGISTRATION_ENABLED` | `false` | Enable registration (`1` or `true`) |
| `REGISTRATION_TOTP_SECRET` | *(empty)* | Base32 TOTP secret (required for protected mode) |
| `REGISTRATION_TOTP_PERIOD` | `3600` | Code validity period in seconds (15-86400) |
| `REGISTRATION_TOTP_ALGO` | `SHA1` | Hash algorithm (SHA1/SHA256/SHA512) |
| `REGISTRATION_CODE_FILE` | `/data/registration_code.txt` | Path to write current code |
| `REGISTRATION_MAX_FAILURES` | `30` | Failed code guesses allowed per hour across all clients before registration answers 429 (1-1000) |

**Registration Modes:**

| `REGISTRATION_ENABLED` | `REGISTRATION_TOTP_SECRET` | Mode |
|------------------------|---------------------------|------|
| `false` | (any) | **Disabled** — No registration allowed |
| `true` | (not set) | **Open** — No code required |
| `true` | (set) | **Protected** — 6-digit TOTP code required |

## 🔄 Git Sync

One-way overwrite sync with fresh clone/export:

- **Pull**: Remote → Local (clone remote, replace local DB)
- **Push**: Local → Remote (export local DB, force-push to remote)
- **No merge** — Last write wins, but destructive overwrites are guarded:
  - both actions ask for confirmation before running;
  - push refuses to replace a remote that changed since the last sync (or already has different entries with no baseline), unless the user explicitly forces it;
  - pull refuses to discard local entries changed since the last sync, unless the user explicitly forces it;
  - push is compare-and-swap against the cloned remote tip, so a concurrent `pass git push` is not silently overwritten;
  - both sync operations record the last synced remote commit and entry snapshot in `git_config`
- **Sync log** — both successful and failed operations (with sanitized error messages) are stored in `git_sync_log` and counted in Settings
- **3-way merge** — `POST /api/{fingerprint}/git/merge` compares per-path ciphertext hashes against `git_sync_base` (last synced snapshot):
  - changes made on only one side merge automatically;
  - paths changed differently on both sides (including delete/modify) return HTTP 409 `{code:"merge_conflict", conflicts:[...]}` with metadata and both base64 ciphertext sides, and nothing is written;
  - the client picks per entry (`resolutions: {path: "local" | "remote"}`) and calls merge again; the merged set is committed on top of the remote tip (CAS push), then DB entries, sync state and merge base update in one transaction;
  - without a baseline (first merge) the union is merged and differing same-path entries conflict as `both_added`.
- **Merge UI** — `🔀 Merge Now` in the Git Sync modal (and `🔀 Merge` in Settings quick actions, which auto-starts it):
  - one-sided changes merge automatically with no prompts;
  - only conflicting entries are shown, each as a LOCAL (this server) / REMOTE (Git remote) card with metadata only by default;
  - **Show content** asks for the PGP passphrase each time and decrypts the ciphertext client-side (nothing stored); failures (wrong passphrase, wrong key, strict-signing blocked) keep the metadata and show the reason;
  - each conflict is chosen independently with **Keep local** / **Keep remote** (`Apply merge` stays disabled until all are chosen); no repo-wide local/remote shortcut;
  - cards are side-by-side on desktop/tablet and stacked on phones (tested at 320–1440px, including virtual-keyboard height).
- **Fresh operations** — Local git repo is temporary, cleaned before/after each operation
- **Bounded** — clones are shallow (`depth 1`, single branch, no tags), cancelled once they exceed `GIT_MAX_REPO_MB` / 100,000 files, and push/pull share a per-account budget (`GIT_SYNC_RATE_LIMIT`); the remote's history is still extended, never rewritten, by a push
- **Per-user configuration** — Each user has their own repo URL
- **Two authentication methods**:
  - **HTTPS** — PGP-encrypted Personal Access Token
  - **SSH** — PGP-encrypted SSH private key with TOFU host key verification

### Merge Conflict Resolution

Only entries that changed on both sides are listed, each with an independent **Keep local** / **Keep remote** choice. Metadata is shown by default; **Show content** decrypts that side in the browser after the PGP passphrase is entered.

![Git merge conflict resolution on desktop](docs/screenshots/git-merge-conflict-desktop.png)

<img src="docs/screenshots/git-merge-conflict-mobile.png" alt="Git merge conflict resolution on mobile" width="340" />

### Git Repository Structure

```
repo-root/
├── .git/
├── email.gpg
├── work/
│   └── database.gpg
└── social/
    └── twitter.gpg
```

- All files are `.gpg` encrypted blobs (client-side PGP encryption)
- Files at repo root (no `.password-store/` subdirectory)
- Compatible with standard `pass` CLI after cloning

### Branch

- `branch = "HEAD"` (default) uses the remote's default branch.
- Set an explicit branch name (Git Sync → Update Configuration → **Branch**) to
  clone and push that branch instead; push never touches other branches.
- An empty remote is initialised on the configured branch (or `master` for
  `HEAD`).

## 🔑 2FA / TOTP Entries

Entries can store a TOTP secret alongside their password using the standard
[pass-otp](https://github.com/tadfisher/pass-otp) `otpauth://` URI format.

When creating or editing an entry, fill in the **2FA / TOTP (optional)** field:

![2FA / TOTP field in the entry editor](docs/screenshots/totp-entry-field.png)

```
otpauth://totp/AWS:user@aws.com?secret=JBSWY3DP&issuer=AWS
```

After unlocking the entry, WebPass displays the live code:

![TOTP code shown after unlocking an entry](docs/screenshots/totp-entry-code.png)

- The URI is stored as a line in the entry content and **PGP-encrypted with the
  password** — the server only ever sees ciphertext.
- After unlocking/decrypting the entry, WebPass shows a live 6-digit code with a
  countdown and copy button.
- Compatible with `pass otp`, Google Authenticator exports, import/export, and
  Git sync. No database schema change is required.
- Only TOTP is supported (not HOTP). Invalid URIs show a validation hint.
- Existing entries that already have an `otpauth://` line in Notes are detected
  automatically; the URI moves into the dedicated field when the entry is edited.

##  Theme System

Auto-switching theme system with manual override:

| Theme | Description |
|-------|-------------|
| **Ocean** | Dark blue professional theme (default for night) |
| **Daylight** | Clean white/blue light theme (default for day) |

**Auto mode** (default):
- **8:00 AM - 10:00 PM** → Daylight theme
- **10:00 PM - 8:00 AM** → Ocean theme

**Manual override**: Click theme toggle button to cycle: `🔄 Auto → 🌙 Ocean → ☀️ Daylight →  Auto`

Preference is kept in memory for the current page session only (zero localStorage persistence).

## 📁 Project Structure

```
.
├── .github/workflows/   # CI/CD pipelines
├── cmd/srv/            # Main binary entrypoint
── srv/                # HTTP server + handlers
├── db/                 # Database migrations + sqlc queries
├── frontend/           # Preact + TypeScript SPA
│   ├── src/
│   ├── index.html
│   └── package.json
── Dockerfile
├── docker-compose.yml
└── .github/            # GitHub Actions workflows
```

## 🤝 Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines and [AGENTS.md](AGENTS.md) for the development guide.

### Quick Start for Contributors

```bash
# Clone repository
git clone https://github.com/johnwmail/webpass.git
cd webpass

# Backend
go mod download
go test ./...

# Frontend
cd frontend
npm install
npm run dev
```

### Testing Requirements

- Backend: `go test ./...` must pass
- Frontend unit: `npm test` must pass
- E2E tests: `./frontend/playwright-e2e-test.sh` must pass (81 tests)
- Type check: `npm run typecheck` must pass

### Code Standards

**Go:**
- Follow [Effective Go](https://go.dev/doc/effective_go)
- Use `gofmt` or `goimports`
- Add tests for new packages

**TypeScript:**
- Use TypeScript for all new code
- Follow existing code style
- Add types for function signatures

**General:**
- Write self-documenting code
- Keep PRs under 400 lines when possible
- Update tests with code changes

### Security Considerations

**Never commit:**
- Passwords or secrets
- API keys or tokens
- Private encryption keys
- Production database files

## 📄 License

MIT License — see [LICENSE](LICENSE) for details.

## 🙏 Acknowledgments

- Inspired by [pass](https://www.passwordstore.org/)
- Built with [OpenPGP.js](https://openpgpjs.org/)
- Backend powered by [Go](https://go.dev/) and [SQLite](https://www.sqlite.org/)
- Git operations via [go-git](https://github.com/go-git/go-git)
