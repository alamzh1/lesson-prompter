import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // LP_PACKAGE=1 (npm run dist): тестового шва в сборке нет. Обычная сборка для e2e его содержит, включается он только LP_E2E=1.
  main: {
    define: { __LP_SEAM__: JSON.stringify(process.env.LP_PACKAGE !== '1') },
    // Движок GigaAM работает отдельным процессом: у него свой входной файл.
    build: { rollupOptions: { input: { index: resolve('src/main/index.ts'), 'gigaam-worker': resolve('src/main/stt/gigaam-worker.ts') } } },
  },
  preload: {
    // При sandbox: true Electron выполняет preload только как CommonJS и без своих импортов:
    // у двух входов не должно быть общего кода, иначе он уедет в отдельный чанк.
    build: {
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts'), capture: resolve('src/preload/capture.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    plugins: [react()],
    build: {
      rollupOptions: {
        input: { index: resolve('src/renderer/index.html'), capture: resolve('src/renderer/capture.html') },
      },
    },
  },
});
