import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: '/dashboard/',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: { outDir: '../dist/dashboard', emptyOutDir: true },
  server: {
    proxy: {
      '/api/dashboard': 'http://127.0.0.1:7080',
      '/diagnostics': 'http://127.0.0.1:7080',
    },
  },
});
