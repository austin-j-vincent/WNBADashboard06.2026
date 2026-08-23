import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';

// Three distinct environments live in this repo, each with its own globals:
// the React app (browser), the service worker (worker + `self`), and the Vite
// config (Node). Linting them under one browser-only block would report the
// service worker's `self`/`caches` and the config's Node globals as undefined.
export default [
  { ignores: ['dist/**', 'node_modules/**'] },

  // ===== React app =====
  {
    files: ['src/**/*.{js,jsx}'],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.browser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...js.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      // Components must be the only export of their module for Fast Refresh to
      // work; `allowConstantExport` permits the constant exports Vite tolerates.
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      // Unused caught errors are intentional in a few places where the catch
      // deliberately discards the error and throws its own message instead.
      'no-unused-vars': ['error', { varsIgnorePattern: '^[A-Z_]', caughtErrors: 'none' }],
    },
  },

  // ===== Service worker =====
  {
    files: ['public/sw.js'],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: { ...globals.serviceworker, ...globals.browser },
    },
  },

  // ===== Build config (Node) =====
  {
    files: ['*.config.js'],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
  },
];
