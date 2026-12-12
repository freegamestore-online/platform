import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { dedupe: ['@huggingface/transformers'] },
  worker: { format: 'es' },
  test: {
    exclude: [...configDefaults.exclude, 'e2e/**', 'playwright.config.ts'],
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    // Let styling.test.ts read index.css as raw text (vitest otherwise blanks CSS imports).
    css: { include: [/index\.css/] },
  },
});
