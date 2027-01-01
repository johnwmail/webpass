import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  timeout: 90_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [
    ['html', { open: 'never' }],
    ['json', { outputFile: 'test-results/results.json' }],
    ['list'],
  ],
  use: {
    baseURL: process.env.TEST_BASE_URL || 'http://localhost:18080',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 10000,
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: process.env.TEST_SKIP_WEBSERVER === 'true' ? undefined : {
    command: 'go run ../cmd/srv',
    url: 'http://localhost:18080',
    timeout: 120 * 1000,
    reuseExistingServer: false,
    env: {
      PORT: '18080',
      JWT_SECRET: process.env.JWT_SECRET || 'test-secret-key-32-bytes-long!!!',
      DB_PATH: process.env.DB_PATH || ':memory:',
      DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY || 'test-data-encryption-key-32-bytes-long',
      DISABLE_FRONTEND: 'false',
      STATIC_DIR: 'dist',
      GIT_REPO_ROOT: '/tmp/git-repos',
      REGISTRATION_ENABLED: process.env.REGISTRATION_ENABLED || 'true',
      REGISTRATION_TOTP_SECRET: process.env.REGISTRATION_TOTP_SECRET || '',
      WEBAUTHN_RP_ID: process.env.WEBAUTHN_RP_ID || 'localhost',
      WEBAUTHN_RP_ORIGINS: process.env.WEBAUTHN_RP_ORIGINS || 'http://localhost:18080',
      ...(process.env.RATE_LIMIT_ATTEMPTS ? { RATE_LIMIT_ATTEMPTS: process.env.RATE_LIMIT_ATTEMPTS } : {}),
      ...(process.env.RATE_LIMIT_WINDOW_MINUTES ? { RATE_LIMIT_WINDOW_MINUTES: process.env.RATE_LIMIT_WINDOW_MINUTES } : {}),
    },
  },
});
