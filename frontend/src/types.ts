// Stored in IndexedDB per fingerprint
export interface Account {
  fingerprint: string;
  privateKey: string;       // PGP armored (encrypted with PGP passphrase natively)
  publicKey: string;        // PGP armored public key
  apiUrlEncrypted: string;  // AES-GCM encrypted
  apiUrlSalt: string;       // base64
  apiUrlIv: string;         // base64
  label?: string;           // optional friendly name
  signEntries?: boolean;    // sign new/edited entries with the PGP key (this device)
  strictSigning?: boolean;  // block unsigned entries on open/edit (implies signEntries; this device)
  policyVersion?: number;   // highest account policy version seen on this device (anti-rollback)
  policyStrict?: boolean;   // strict mode as set by the last verified account policy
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

// Session state
export interface SessionState {
  fingerprint: string | null;
  token: string | null;
  expiresAt: number | null;
  /** Epoch ms of this tab's last API request (idle-limit display only). */
  lastActivity?: number | null;
  apiUrl: string | null;
  publicKey: string | null;
}
