import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  outputDir: 'test-results',
  // Each test starts its own copy of the app, so running several at once would distort timings
  workers: 1,
  forbidOnly: Boolean(process.env['CI']),
  reporter: 'list',
  projects: [
    { name: 'e2e', testMatch: 'e2e/**/*.spec.ts', timeout: 30_000 },
    { name: 'load', testMatch: 'load/**/*.spec.ts', timeout: 180_000 },
  ],
});
