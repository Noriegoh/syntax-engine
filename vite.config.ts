import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [react(), tailwindcss()],

    // The Tauri shell and the scratch folder have their own build systems:
    // watching their build artifacts crashes the dev server on locked files.
    // The conformance projects are not part of the app either.
    server: {
      watch: {
        ignored: ['**/src-tauri/**', '**/.tmp/**', '**/target/**', '**/bin/**', '**/obj/**', '**/tests/conformance/**'],
      },
    },

    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    }
  };
});
