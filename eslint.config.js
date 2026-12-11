'use strict';

const tseslintPlugin = require('@typescript-eslint/eslint-plugin');
const tsParser = require('@typescript-eslint/parser');
const jsdocPlugin = require('eslint-plugin-jsdoc');

module.exports = [
	{
		ignores: ['node_modules/**', 'out/**', '**/*.d.ts', '**/*.js'],
	},
	{
		files: ['src/**/*.ts'],
		languageOptions: {
			parser: tsParser,
			parserOptions: {
				ecmaVersion: 2020,
				sourceType: 'module',
			},
		},
		plugins: {
			'@typescript-eslint': tseslintPlugin,
			jsdoc: jsdocPlugin,
		},
		rules: {
			'constructor-super': 'warn',
			curly: 'warn',
			eqeqeq: 'warn',
			'no-caller': 'warn',
			'no-case-declarations': 'warn',
			'no-debugger': 'warn',
			'no-duplicate-case': 'warn',
			'no-duplicate-imports': 'warn',
			'no-eval': 'warn',
			'no-async-promise-executor': 'warn',
			'no-new-wrappers': 'warn',
			'no-sparse-arrays': 'warn',
			'no-throw-literal': 'warn',
			'no-unsafe-finally': 'warn',
			'no-unused-labels': 'warn',
			'no-restricted-globals': [
				'warn',
				'name',
				'length',
				'event',
				'closed',
				'external',
				'status',
				'origin',
				'orientation',
				'context',
			],
			'no-var': 'warn',
			'jsdoc/no-types': 'warn',
			'@typescript-eslint/naming-convention': [
				'warn',
				{
					selector: 'class',
					format: ['PascalCase'],
				},
			],
		},
	},
];
