import { mkdir, writeFile } from 'node:fs/promises';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';

const integrationAPI = process.env.HIVE_TEST_API;

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'hive-module-inventory',
      apply: 'build',
      async writeBundle(_, bundle) {
        const modules = Object.values(bundle).flatMap((chunk) =>
          chunk.type === 'chunk' ? Object.keys(chunk.modules) : [],
        );
        await mkdir('.vite', { recursive: true });
        await writeFile('.vite/modules.json', JSON.stringify(modules.sort()));
      },
    },
  ],
  optimizeDeps: { include: ['react-dom/client'] },
  server: integrationAPI
    ? {
        proxy: {
          '/api': {
            target: integrationAPI,
            changeOrigin: true,
            configure(proxy) {
              proxy.on('proxyReq', (request) => {
                request.setHeader('origin', integrationAPI);
              });
            },
          },
        },
      }
    : {},
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/**/*.d.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 90 },
    },
    provide: {
      enrollmentCode: process.env.HIVE_TEST_CODE ?? '',
      providerUrl: process.env.HIVE_TEST_PROVIDER ?? '',
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['src/**/*.test.tsx'],
          browser: {
            provider: playwright(),
            enabled: true,
            headless: true,
            screenshotFailures: false,
            instances: [{ browser: 'chromium' }],
          },
        },
      },
    ],
  },
});
