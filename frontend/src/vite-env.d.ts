/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly FRONTEND_VERSION: string;
  readonly FRONTEND_COMMIT: string;
  readonly FRONTEND_BUILD_TIME: string;
  /** "true" only for E2E builds: exposes window.__webpass for tests. */
  readonly VITE_E2E?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
