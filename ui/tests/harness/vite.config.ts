import path from 'node:path';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

const harnessDir = import.meta.dirname;
const uiDir = path.resolve(harnessDir, '../..');
const workspaceRoot = path.resolve(harnessDir, '../../../..');

export default defineConfig({
  root: harnessDir,
  cacheDir: path.resolve(uiDir, 'node_modules/.vite-harness'),
  plugins: [preact()],
  resolve: {
    alias: [
      {
        find: '@dtnpm/web-core-ui',
        replacement: path.resolve(workspaceRoot, 'dtnpm-web-core/ui/src'),
      },
      {
        find: 'preact/hooks',
        replacement: path.resolve(uiDir, 'node_modules/preact/hooks/dist/hooks.mjs'),
      },
      {
        find: 'preact/jsx-runtime',
        replacement: path.resolve(uiDir, 'node_modules/preact/jsx-runtime/dist/jsxRuntime.mjs'),
      },
      {
        find: 'preact/jsx-dev-runtime',
        replacement: path.resolve(uiDir, 'node_modules/preact/jsx-runtime/dist/jsxRuntime.mjs'),
      },
      {
        find: /^preact$/,
        replacement: path.resolve(uiDir, 'node_modules/preact/dist/preact.mjs'),
      },
    ],
    dedupe: ['preact', 'preact/hooks'],
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    fs: {
      allow: [workspaceRoot],
    },
  },
});
