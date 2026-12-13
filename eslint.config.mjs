import js from '@eslint/js';
import stylistic from '@stylistic/eslint-plugin';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

const disableReason = {
  meta: {
    type: 'problem',
    schema: [],
    messages: { reason: "Give the reason for this eslint-disable comment after ' -- '." },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const disables = /^\s*eslint-disable/u.test(comment.value);
          // A blanket disable would suppress this report and so count as used. Left alone, it is
          // an unused-directive error when nothing else in its range has a problem.
          const blanket = /^\s*eslint-disable(?:-line)?\s*$/u.test(comment.value);
          if (disables && !blanket && !/\s-{2,}\s+\S/u.test(comment.value)) {
            context.report({ loc: comment.loc, messageId: 'reason' });
          }
        }
      },
    };
  },
};

const VIEM_CHAINS_IMPORT_BAN = {
  name: 'viem/chains',
  message: 'Never import viem/chains (bloats dist/safe.mjs by >1 MB); use CHAINS and ' +
    'FALLBACK_RPCS in src/chains.ts instead.',
};
const DOUBLE_CAST_SYNTAX_BAN = {
  selector: 'TSAsExpression > TSAsExpression',
  message: 'Avoid double casts (as unknown as T); narrow with a type guard or runtime check.',
};
const UNBOUNDED_BODY_SYNTAX_BAN = {
  selector: 'CallExpression[arguments.length=0]' +
    '[callee.property.name=/^(text|json|arrayBuffer|bytes)$/]',
  message: 'Use bounded readText(response.body, maxBytes) from ./rpc.ts instead of ' +
    'unbounded response body readers.',
};

export default defineConfig(
  // dist/ holds builds; skills/*/safe.mjs is a bundle that npm run skills writes.
  { ignores: ['dist/', 'skills/'] },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-definitions': ['error', 'type'],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-floating-promises': ['error', { allowForKnownSafeCalls: [
        { from: 'package', package: 'node:test', name: ['describe', 'it', 'suite', 'test'] },
      ] }],
      '@typescript-eslint/restrict-template-expressions': ['error', {
        allowAny: false, allowBoolean: false, allowNever: false, allowNullish: false,
        allowNumber: true, allowRegExp: false,
      }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
    },
  },
  {
    plugins: { '@stylistic': stylistic },
    rules: {
      complexity: ['error', 8],
      'max-depth': ['error', 3],
      'max-params': ['error', 5],
      'max-lines-per-function': ['error', { max: 70, skipBlankLines: true, skipComments: true }],
      'max-nested-callbacks': ['error', 4],
      eqeqeq: 'error',
      'no-param-reassign': 'error',
      'prefer-const': 'error',
      '@stylistic/max-len': ['error', { code: 100 }],
      '@stylistic/indent': ['error', 2],
      '@stylistic/quotes': ['error', 'single', {
        avoidEscape: true, allowTemplateLiterals: 'avoidEscape',
      }],
      '@stylistic/semi': ['error', 'always'],
      '@stylistic/comma-dangle': ['error', 'always-multiline'],
      '@stylistic/brace-style': ['error', '1tbs', { allowSingleLine: true }],
      // Core rule: the @stylistic copy is deprecated and its list-style successor also wraps lists.
      'object-curly-spacing': ['error', 'always'],
      '@stylistic/eol-last': 'error',
      '@stylistic/no-trailing-spaces': 'error',
    },
  },
  {
    plugins: { local: { rules: { 'disable-reason': disableReason } } },
    rules: { 'local/disable-reason': 'error' },
  },
  {
    files: ['src/**/*.ts', 'scripts/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [VIEM_CHAINS_IMPORT_BAN] }],
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/fs-safe.ts', 'src/version.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [
          VIEM_CHAINS_IMPORT_BAN,
          {
            name: 'node:fs',
            importNames: ['readFileSync', 'writeFileSync', 'appendFileSync'],
            message: 'Use readRegularFileSync, writeFileExclusiveSync, or writeFileAtomicSync ' +
              'from ./fs-safe.ts so every file read/write is bounded and TOCTOU-safe.',
          },
          {
            name: 'fs',
            message: 'Import from node:fs or use ./fs-safe.ts helpers instead.',
          },
        ],
      }],
    },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', DOUBLE_CAST_SYNTAX_BAN],
    },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/net.ts', 'src/runtime.ts'],
    rules: {
      'no-restricted-globals': ['error', {
        name: 'fetch',
        message: 'Use safeFetch from ./net.ts (enforces redirect: "manual" and explicit signal).',
      }],
      'no-restricted-syntax': ['error',
        DOUBLE_CAST_SYNTAX_BAN,
        {
          selector: "MemberExpression[object.name='globalThis'][property.name='fetch']",
          message: 'Use safeFetch from ./net.ts instead of globalThis.fetch.',
        },
        UNBOUNDED_BODY_SYNTAX_BAN,
      ],
    },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      // Tests allow slightly longer integration scenario bodies than production src/ functions.
      'max-lines-per-function': ['error', { max: 100, skipBlankLines: true, skipComments: true }],
      // Tests assert on JSON.parse of CLI output, which TypeScript types as any.
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      // Tests unset environment variables by name; process.env has no Map API.
      '@typescript-eslint/no-dynamic-delete': 'off',
      // Tests pass no-op out() and err() writers in place of the terminal.
      '@typescript-eslint/no-empty-function': 'off',
    },
  },
);
