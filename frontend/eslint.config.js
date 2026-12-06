// @ts-check
const eslint = require('@eslint/js');
const tseslint = require('typescript-eslint');
const angular = require('angular-eslint');

module.exports = tseslint.config(
  { ignores: ['dist/', '.angular/', 'node_modules/'] },
  {
    files: ['**/*.ts'],
    extends: [
      eslint.configs.recommended,
      ...tseslint.configs.recommended,
      ...angular.configs.tsRecommended,
    ],
    processor: angular.processInlineTemplates,
    rules: {
      // Las páginas usan `app-` y los componentes compartidos `zc-`.
      '@angular-eslint/directive-selector': ['error', { type: 'attribute', prefix: ['zc', 'app'], style: 'camelCase' }],
      '@angular-eslint/component-selector': ['error', { type: 'element', prefix: ['zc', 'app'], style: 'kebab-case' }],
      // Las respuestas de ML/TN son JSON sin tipar: `any` es deliberado en varios lugares.
      '@typescript-eslint/no-explicit-any': 'off',
      // `set.has(x) ? set.delete(x) : set.add(x)` es el patrón de los toggles.
      '@typescript-eslint/no-unused-expressions': ['error', { allowTernary: true, allowShortCircuit: true }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
    },
  },
  {
    files: ['**/*.html'],
    extends: [...angular.configs.templateRecommended],
    rules: {
      // `x != null` (null o undefined) es idiomático en los templates.
      '@angular-eslint/template/eqeqeq': ['error', { allowNullOrUndefined: true }],
    },
  },
);
