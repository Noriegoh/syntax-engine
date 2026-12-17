// Bundles the syntax-engine CLI into dist/cli.js (the npm bin).
//
// The emitters import their runtime templates with Vite's `?raw` suffix, which
// Node cannot load, so a small esbuild plugin resolves `*.txt?raw` to the file
// contents as text.
import fs from 'fs';
import path from 'path';
import esbuild from 'esbuild';

const rawTxtPlugin = {
  name: 'raw-txt',
  setup(build) {
    build.onResolve({ filter: /\.txt\?raw$/ }, args => ({
      path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-txt',
    }));
    build.onLoad({ filter: /.*/, namespace: 'raw-txt' }, args => ({
      contents: fs.readFileSync(args.path, 'utf8'),
      loader: 'text',
    }));
  },
};

await esbuild.build({
  entryPoints: ['src/cli/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  // CommonJS: the bundled TypeScript compiler is CommonJS and relies on
  // require/__filename/__dirname, which an ESM bundle cannot provide.
  format: 'cjs',
  outfile: 'dist/cli.cjs',
  banner: { js: '#!/usr/bin/env node' },
  plugins: [rawTxtPlugin],
  logLevel: 'info',
});
