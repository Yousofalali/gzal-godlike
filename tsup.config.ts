import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/cli.ts'],
  format: ['esm'],
  target: 'node22',
  clean: true,
  splitting: false,
  sourcemap: true,
  dts: false,
  external: [
    // Node builtins — never bundle
    'node:child_process',
    'node:fs',
    'node:fs/promises',
    'node:os',
    'node:path',
    'node:process',
    'node:readline',
    'node:sqlite',
    'node:stream',
    'node:util',
  ],
  esbuildOptions(opts) {
    // Ink + React need JSX transform
    opts.jsx = 'automatic';
    opts.jsxImportSource = 'react';
  },
});
