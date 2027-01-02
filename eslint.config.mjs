// The Obsidian store's automated review runs `eslint-plugin-obsidianmd` with its `recommended`
// preset. This file reproduces that locally, so a rejection is something you find before you
// submit rather than after. The store's scanner ignores this config, so nothing here changes what
// the reviewer sees -- which is why the ignore list below is the scanner's own and not ours.
//
// The gate is a never-worse ratchet, not fail-on-error -- see scripts/release-checks.mjs and
// docs/RELEASING.md.

import obsidianmd from "eslint-plugin-obsidianmd";
import { DEFAULT_BRANDS } from "eslint-plugin-obsidianmd/dist/lib/rules/ui/brands.js";
import globals from "globals";
import { globalIgnores, defineConfig } from "eslint/config";

export default defineConfig(
	globalIgnores([
		// The scanner's hardcoded ignore list, copied verbatim from obsidianmd/eslint-plugin PR #158.
		// A list of our own drifts: a file we skip and the scanner reads is a scorecard finding no
		// local run shows, and a file we read and the scanner skips is a ratchet number the store
		// never sees. Edit it only when the scanner's list changes.
		"node_modules",
		"dist",
		"build",
		"pkg",
		"test-vault",
		".obsidian",
		"esbuild.config.mjs",
		"version-bump.mjs",
		"**/*.test.*",
		"**/*.spec.*",
		"**/test/**",
		"**/tests/**",
		"**/__tests__/**",
		"**/mocks/**",
		"**/__mocks__/**",
		"**/*.cjs",
		"**/*.mjs",
		"**/*.cts",
		"**/*.mts",
		"**/vite*",
		"**/scripts/**",
		"**/docs/**",
		"automation/**",
		"e2e-tests/**",
		// Kept in addition. These sit on disk in the maintainer's copy but are gitignored, so
		// neither CI nor the scanner sees them. Without these entries `eslint .` counts them locally
		// and nowhere else, and the ratchet baseline would mean two different numbers on two
		// machines. (`.scratch/` alone once contributed 3 parse errors that CI cannot see; agent
		// worktrees under `.claude/` would count the whole repo again.)
		"main.js",
		".scratch/**",
		".scratch-inspect/**",
		".claude/**",
		// No lintable source today; ignored so a fixture never turns into a lint finding.
		"test-fixtures/**",
		// NOTE: `package.json` is deliberately NOT ignored, even though the official template
		// ignores it. Ignoring it switches off `depend/ban-dependencies`, the check that flags
		// `builtin-modules` and `js-yaml`.
	]),
	{
		languageOptions: {
			globals: { ...globals.browser },
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.mjs", "manifest.json"],
				},
				tsconfigRootDir: import.meta.dirname,
				extraFileExtensions: [".json"],
			},
		},
	},
	...obsidianmd.configs.recommended,
	{
		// The store scanner applies the five type-aware `no-unsafe-*` rules to plain `.js` files
		// too; the published `recommended` preset scopes them to `.ts` (scanner overlay documented
		// in obsidianmd/eslint-plugin PRs #158/#173, reproduced in
		// .scratch/store-scorecard-fixes/issues/01-scanner-lint-behavior.md). Mirroring it keeps
		// `eslint .` and the ratchet counting what the store counts -- and keeps the generated
		// parser's scoped eslint-disable pair from being flagged as an unused directive.
		files: ["**/*.js"],
		rules: {
			"@typescript-eslint/no-unsafe-member-access": "warn",
			"@typescript-eslint/no-unsafe-call": "warn",
			"@typescript-eslint/no-unsafe-assignment": "warn",
			"@typescript-eslint/no-unsafe-return": "warn",
			"@typescript-eslint/no-unsafe-argument": "warn",
		},
	},
	{
		// The published preset switched this rule off in 0.5.0, the store scanner did not: with the nine
		// disables gone as unused, the scorecard went from 5 Warnings (1.12.0) to 16 (1.13.2). On here,
		// so that each `require` keeps its disable and a new one is seen before the store sees it.
		files: ["**/*.ts"],
		rules: { "@typescript-eslint/no-require-imports": "warn" },
	},
	{
		rules: {
			// The rule's own brand list, which the scanner uses, plus "reMarkable". A `brands` option
			// replaces the defaults rather than adding to them, so a list of our own would flag names the
			// scanner accepts (it did: "Open in Readwise").
			"obsidianmd/ui/sentence-case": ["warn", { brands: [...DEFAULT_BRANDS, "reMarkable"] }],
			// Ours, not the scanner's: an error, so the ratchet fails on the first one. Obsidian reads a
			// link text up to its first `#` as the path, so a note named "C# Primer" opens -- or creates --
			// "C". A file already in hand opens with `getLeaf().openFile(file, { eState: { subpath } })`.
			"no-restricted-syntax": [
				"error",
				{
					// The first argument, or anywhere inside it (a `?:` around the template counts too).
					selector:
						"CallExpression[callee.property.name='openLinkText'] > :matches(TemplateLiteral, BinaryExpression[operator='+']):first-child, CallExpression[callee.property.name='openLinkText'] > :first-child :matches(TemplateLiteral, BinaryExpression[operator='+'])",
					message: "Open a file you already have with getLeaf().openFile(file, { eState: { subpath } }); a link text built from a path breaks on a '#' in the name.",
				},
			],
		},
	},
);
