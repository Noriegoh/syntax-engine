import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [react(), tailwindcss()],

    // The Tauri shell has its own build system: watching its Rust build
    // artifacts crashes the dev server on locked files.
    server: {
      watch: {
        ignored: ['**/src-tauri/**'],
      },
    },

    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    }
  };
});
