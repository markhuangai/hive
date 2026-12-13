import { defineConfig, devices } from '@playwright/test';
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';
export default defineConfig({
  testDir: '.',
  outputDir: '../../../test-results/packaging',
  testMatch: 'packaging.case.ts',
  retries: 0,
  reporter: 'list',
  use: { ...devices['Desktop Chrome'], trace: 'off', video: 'off', screenshot: 'off' },
});
