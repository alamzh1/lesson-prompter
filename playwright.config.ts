import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  // Глобальные хоткеи и фокус общие на всю систему: тесты идут строго по одному.
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  reporter: [['list']],
  outputDir: 'test-results',
});
