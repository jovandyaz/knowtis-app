import js from '@eslint/js';
import nxPlugin from '@nx/eslint-plugin';
import eslintConfigPrettier from 'eslint-config-prettier';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

import minimalComments from './tools/lint-rules/minimal-comments.js';

// Project-level eslint.config.mjs files spread this array, and ESLint resolves
// relative `files` globs against the importing config's directory. Anchoring
// the path-scoped blocks to the workspace root keeps `apps/**` and
// `packages/**` matching when a project lints from its own directory.
const workspaceRoot = import.meta.dirname;

const WORKSPACE_PACKAGES = ['@knowtis/*', '@jovandyaz/*'];
const ISOLATED_PACKAGE =
  'This package has no workspace dependencies by design: move the shared code down, not this import in.';
const BROWSER_SOURCES = [
  'apps/notes/**/*.{ts,tsx}',
  'apps/backoffice/**/*.{ts,tsx}',
  'packages/crdt/**/*.{ts,tsx}',
  'packages/design-system/**/*.{ts,tsx}',
  'packages/editor/**/*.{ts,tsx}',
  'packages/auth-react/**/*.{ts,tsx}',
  'packages/permissions-react/**/*.{ts,tsx}',
  'packages/shared/hooks/**/*.{ts,tsx}',
  'libs/api-client/**/*.{ts,tsx}',
  'libs/data-access/**/*.{ts,tsx}',
];

export default defineConfig([
  globalIgnores([
    'dist',
    '**/routeTree.gen.ts',
    'coverage',
    'tmp',
    '.nx',
    'node_modules',
    'apps/notes-mobile/ios',
  ]),
  // Nx module boundaries - enforces dependency constraints
  {
    files: ['**/*.{ts,tsx,js,jsx}'],
    plugins: {
      '@nx': nxPlugin,
    },
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          // `allow` short-circuits every boundary check for this import, not only
          // the buildable-lib one: design-system's `build` target compiles design
          // tokens rather than TypeScript, so that check misfires on a lib the
          // workspace consumes through tsconfig paths.
          allow: ['^@knowtis/shared-types$'],
          depConstraints: [
            // Apps can depend on any library
            {
              sourceTag: 'type:app',
              onlyDependOnLibsWithTags: [
                'type:ui',
                'type:data-access',
                'type:util',
              ],
            },
            // UI libraries can compose other UI libraries (e.g., editor → design-system).
            // The constraint that UI libraries cannot reach into data-access or app-tier
            // remains enforced.
            {
              sourceTag: 'type:ui',
              onlyDependOnLibsWithTags: ['type:ui', 'type:util'],
            },
            // Data access libraries can depend on utilities and other data access
            {
              sourceTag: 'type:data-access',
              onlyDependOnLibsWithTags: ['type:util', 'type:data-access'],
            },
            // Utility libraries can only depend on other utilities
            {
              sourceTag: 'type:util',
              onlyDependOnLibsWithTags: ['type:util'],
            },
            // Scope constraints - shared can be used by anyone
            {
              sourceTag: 'scope:notes',
              onlyDependOnLibsWithTags: ['scope:shared', 'scope:notes'],
            },
            {
              sourceTag: 'scope:api',
              onlyDependOnLibsWithTags: ['scope:shared', 'scope:api'],
            },
            {
              sourceTag: 'scope:backoffice',
              onlyDependOnLibsWithTags: ['scope:shared', 'scope:backoffice'],
            },
          ],
        },
      ],
    },
  },
  // Base TypeScript config for all files
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.strict,
      eslintConfigPrettier,
    ],
    languageOptions: {
      ecmaVersion: 2024,
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      // TypeScript strict rules
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/consistent-type-definitions': ['error', 'interface'],
      '@typescript-eslint/no-import-type-side-effects': 'error',
      '@typescript-eslint/no-non-null-assertion': 'warn',
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'date-fns',
              message:
                "The barrel loads every function: import each from its subpath, e.g. `import { format } from 'date-fns/format'`.",
              allowTypeImports: true,
            },
            {
              name: 'date-fns/locale',
              message:
                "The barrel loads every locale: import each from its subpath, e.g. `import { es } from 'date-fns/locale/es'`.",
              allowTypeImports: true,
            },
          ],
        },
      ],

      // General code quality
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      'prefer-const': 'error',
      'no-var': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      curly: ['error', 'all'],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    plugins: {
      knowtis: { rules: { 'minimal-comments': minimalComments } },
    },
    rules: {
      'knowtis/minimal-comments': 'warn',
    },
  },
  // React-specific config
  {
    basePath: workspaceRoot,
    files: [
      'apps/notes/**/*.{ts,tsx}',
      'apps/backoffice/**/*.{ts,tsx}',
      'libs/**/*.{ts,tsx}',
      'packages/**/*.{ts,tsx}',
    ],
    extends: [reactHooks.configs.flat.recommended, reactRefresh.configs.vite],
    rules: {
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
    },
  },
  // A package's `/server` entry runs only in Node (happy-dom, node:crypto), and a
  // browser import still typechecks against the base paths, then ships it.
  {
    basePath: workspaceRoot,
    files: BROWSER_SOURCES,
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@knowtis/editor-schema/server',
              message:
                'Node-only entry (it bundles happy-dom); browser code imports @knowtis/editor-schema.',
            },
            {
              name: '@jovandyaz/auth/server',
              message: 'Node-only entry; browser code imports @jovandyaz/auth.',
            },
          ],
        },
      ],
    },
  },
  // The orchestrator adapter owns Nest; the step loop and its budgets are plain functions.
  {
    basePath: workspaceRoot,
    files: ['apps/api/src/modules/agent/infrastructure/orchestrator/*.ts'],
    ignores: [
      '**/*.spec.ts',
      '**/agent-tool.registry.ts',
      '**/ai-sdk-agent.orchestrator.ts',
      '**/mutation-proposal.builder.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@nestjs/*'],
              message:
                'The step loop files take a StepLogger or a plain function, never Nest directly.',
            },
          ],
        },
      ],
    },
  },
  // Nx tags allow util→util, so only this stops these packages depending on the workspace.
  {
    basePath: workspaceRoot,
    files: ['packages/shared/*/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [{ group: WORKSPACE_PACKAGES, message: ISOLATED_PACKAGE }],
        },
      ],
    },
  },
  // A source-only package can only hand its ambient module declarations to
  // consumers through a reference directive; imports cannot reach a .d.ts.
  {
    basePath: workspaceRoot,
    files: ['packages/note-markdown/src/**/*.ts'],
    rules: {
      '@typescript-eslint/triple-slash-reference': [
        'error',
        { lib: 'always', path: 'always', types: 'prefer-import' },
      ],
    },
  },
  // Accessibility - a single-select group without exposed state ships silently otherwise
  {
    basePath: workspaceRoot,
    files: [
      'apps/notes/**/*.tsx',
      'apps/backoffice/**/*.tsx',
      'libs/**/*.tsx',
      'packages/**/*.tsx',
    ],
    extends: [jsxA11y.flatConfigs.recommended],
    rules: {
      // Deliberate focus management (dialog fields, the note editor) is the
      // house pattern; the blanket ban fights it without adding access.
      'jsx-a11y/no-autofocus': 'off',
      'jsx-a11y/label-has-associated-control': [
        'error',
        { controlComponents: ['Switch'] },
      ],
    },
  },
  // NestJS backend config - adjust rules for NestJS patterns
  {
    basePath: workspaceRoot,
    files: ['apps/api/**/*.ts', 'packages/*-nestjs/**/*.ts'],
    rules: {
      // Allow empty functions for NestJS decorators
      '@typescript-eslint/no-empty-function': 'off',
      // Allow any in DTOs with class-validator
      '@typescript-eslint/no-explicit-any': 'warn',
      // NestJS modules are empty classes with decorators
      '@typescript-eslint/no-extraneous-class': 'off',
      // CRITICAL: Disable consistent-type-imports for NestJS
      // NestJS DI requires actual class references at runtime, not type-only imports
      // Using 'import type' for injectable classes breaks dependency injection
      '@typescript-eslint/consistent-type-imports': 'off',
    },
  },
]);
