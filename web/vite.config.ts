import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';

const integrationAPI = process.env.HIVE_TEST_API;

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  optimizeDeps: { include: ['react-dom/client'] },
  build: mode === 'live' ? { outDir: 'dist-live', rolldownOptions: { input: 'live.html' } } : {},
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
  preview: { port: 4173, strictPort: true },
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/**/*.d.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 90 },
    },
    provide: { enrollmentCode: process.env.HIVE_TEST_CODE ?? '' },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts'],
          environment: 'node',
          setupFiles: ['fake-indexeddb/auto'],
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
}));
