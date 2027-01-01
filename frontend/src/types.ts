// Held in memory only for the active session; restored from GET /api/session.
export interface Account {
  fingerprint: string;
  email: string;            // login ID (PGP key email)
  privateKey: string;       // PGP armored, passphrase-protected (Argon2id)
  publicKey: string;        // PGP armored public key
  wrappedDek?: string;      // login-password-wrapped account data encryption key (JSON)
  label?: string;           // optional friendly name (stored on server)
  signEntries?: boolean;    // sign new/edited entries with the PGP key
  strictSigning?: boolean;  // block unsigned entries on open/edit (implies signEntries)
  policyVersion?: number;   // highest account policy version applied (anti-rollback)
  policyStrict?: boolean;   // strict mode as set by the last verified account policy
}

/** Shape returned by GET /api/session and PUT /api/{fp}/settings. */
export interface AccountSessionData {
  fingerprint: string;
  email: string;
  public_key: string;
  encrypted_private_key: string;
  wrapped_dek?: string;
  label: string;
  sign_entries: boolean;
  strict_signing: boolean;
  policy_version: number;
  policy_strict: boolean;
  expires_at?: number;
}

// Entry metadata from API
export interface EntryMeta {
  path: string;
  created?: string;
  updated?: string;
}

// Tree node for folder view
export interface TreeNode {
  name: string;
  path: string;
  isFolder: boolean;
  /** True when a sibling entry has the same name (e.g. pass entry X and folder X). */
  hasEntrySibling?: boolean;
  children: TreeNode[];
}

// Decrypted entry content
export interface EntryContent {
  password: string;
  notes: string;
}

// Session state (in memory only; never persisted)
export interface SessionState {
  fingerprint: string | null;
  expiresAt: number | null;
  /** Epoch ms of this tab's last API request (idle-limit display only). */
  lastActivity?: number | null;
  apiUrl: string | null;
  publicKey: string | null;
}
