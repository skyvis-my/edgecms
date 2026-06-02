import { defineConfig, devices } from '@playwright/test'

const useLiveApi = process.env.E2E_LIVE_API === '1'
const baseURL = process.env.BASE_URL ?? 'http://127.0.0.1:4173'

const frontendWebServer = {
  command: 'bun run dev --host 127.0.0.1 --port 4173',
  cwd: '.',
  url: 'http://127.0.0.1:4173',
  reuseExistingServer: !process.env.CI,
  timeout: 120_000,
} as const

const apiWebServer = {
  command:
    'bun run dev --port 8787 --var BETTER_AUTH_SECRET:test-secret-at-least-32-characters',
  cwd: '../api',
  url: 'http://127.0.0.1:8787',
  reuseExistingServer: !process.env.CI,
  timeout: 120_000,
} as const

export default defineConfig({
  testDir: './e2e',
  outputDir: '.playwright/test-results',
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
        },
      },
    },
  ],
  webServer: process.env.BASE_URL
    ? undefined
    : useLiveApi
      ? [apiWebServer, frontendWebServer]
      : frontendWebServer,
})
