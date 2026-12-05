import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.E2E_PORT || 20810);
const password = process.env.E2E_PASSWORD || 'e2e-password-123';

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    httpCredentials: { username: 'engineer', password },
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'desktop', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node support/stack.js',
    port,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
