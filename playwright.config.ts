import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const preinstalledShell = '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell';
const executablePath =
  process.env.PLAYWRIGHT_EXECUTABLE_PATH ||
  (fs.existsSync(preinstalledShell) ? preinstalledShell : undefined);

const e2ePort = process.env.E2E_PORT || '3199';
const e2eBaseUrl = process.env.E2E_BASE_URL || `http://127.0.0.1:${e2ePort}`;
const e2eDataDir = process.env.E2E_DATA_DIR || path.join(os.tmpdir(), 'afno-e2e-data');
const e2eSyncToken = process.env.E2E_SYNC_TOKEN || 'afno-e2e-disposable-token-0123456789';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  timeout: 30_000,
  use: {
    baseURL: e2eBaseUrl,
    trace: 'on-first-retry',
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: 'npx tsx server.ts',
        url: `${e2eBaseUrl}/v1/health`,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          HOST: '127.0.0.1',
          PORT: e2ePort,
          AFNO_DATA_DIR: e2eDataDir,
          AFNO_SYNC_TOKEN: e2eSyncToken,
          AFNO_REQUIRE_AUTH: 'true',
          AFNO_DEPLOY_MODE: 'production',
        },
      },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
});
