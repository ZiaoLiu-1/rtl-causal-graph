import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: path.resolve(__dirname, '../web'),
    assetsDir: 'app-bundle',
    emptyOutDir: false,
    cssCodeSplit: false,
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(__dirname, 'src/main.jsx'),
      preserveEntrySignatures: 'strict',
      output: {
        entryFileNames: 'app-bundle/workbench.js',
        chunkFileNames: 'app-bundle/chunk-[hash].js',
        assetFileNames: assetInfo => {
          if (assetInfo.name && assetInfo.name.endsWith('.css')) {
            return 'app-bundle/workbench.css';
          }
          return 'app-bundle/[name]-[hash][extname]';
        },
      },
    },
  },
});
