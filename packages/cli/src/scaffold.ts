// `quest new <dir>`: bootstrap a drift-free repository wired directly into
// `quest.lib.mkFlake`, `quest.toml`, `quest init --configs`, `quest check`, and `quest lint`.

import { existsSync, mkdirSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { git } from "./git";
import { init } from "./setup";

/** Options for bootstrapping a new repository. */
export interface ScaffoldOptions {
	readonly name?: string;
	readonly description?: string;
	readonly rust?: boolean;
	readonly ts?: boolean;
	readonly python?: boolean;
	readonly git?: boolean;
}

/** Validate a repository / package name (lowercase ASCII slug safe for Cargo, npm, and Python). */
function slugOf(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!cleaned) throw new Error(`invalid repository name: ${raw}`);
	return cleaned;
}

/** Valid Rust/Python identifier derived from a repository slug. */
function identOf(slug: string): string {
	const id = slug.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
	return /^[0-9]/.test(id) ? `pkg_${id}` : id || "app";
}

function writeFiles(root: string, files: ReadonlyMap<string, string>): string[] {
	const written: string[] = [];
	for (const [rel, content] of files) {
		const dest = join(root, rel);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, content);
		written.push(rel);
	}
	return written;
}

function flakeNix(description: string): string {
	const escaped = JSON.stringify(description);
	return `{
  description = ${escaped};

  nixConfig = {
    extra-substituters = [ "https://nix.kixel.quest" ];
    extra-trusted-public-keys = [ "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=" ];
  };

  inputs = {
    # Follow quest's nixpkgs so every repository's dev shell shares C toolchains and build caches.
    nixpkgs.follows = "quest/nixpkgs";
    quest.url = "github:kixel-ai/quest";
  };

  outputs =
    {
      self,
      nixpkgs,
      quest,
    }:
    quest.lib.mkFlake {
      inherit self nixpkgs;
    };
}
`;
}

function formatScript(opts: { rust: boolean; ts: boolean; python: boolean }): string {
	const lines = [
		"listed() {",
		"\tgit ls-files -z --cached --others --exclude-standard -- \"$@\" | while IFS= read -r -d '' file; do",
		"\t\tif [[ -e $file ]]; then printf '%s\\\\0' \"$file\"; fi",
		"\tdone",
		"}",
		"listed '*.nix' | xargs -0 -r nixfmt --check",
		"listed '*.sh' .envrc | xargs -0 -r shfmt -d",
		"taplo fmt --check",
	];
	if (opts.rust) lines.push("cargo fmt --all --check");
	if (opts.ts) lines.push("biome format .");
	if (opts.python) lines.push("ruff format --check .");
	return lines.join("\n");
}

function questToml(opts: { rust: boolean; ts: boolean; python: boolean }): string {
	const repoLines = ["[repo]", 'cache = ["devShells.default"]'];
	if (opts.rust) repoLines.push('shell = ["rust-toolchain.toml"]');

	const sections: string[] = [
		`${repoLines.join("\n")}

# Read-only formatter checks so concurrent gate tasks never read mutated files.
[tests.format]
tier = "gate"
run = """
${formatScript(opts)}
"""

[tests.quest-check]
tier = "gate"
run = "quest check"

[tests.quest-lint]
tier = "gate"
run = "quest lint"

[tests.actionlint]
tier = "gate"
paths = [".github/"]
run = """
actionlint
zizmor --offline .github
"""`,
	];

	if (opts.rust) {
		sections.push(`[tests.rust-clippy]
tier = "gate"
workspace = "cargo"
caches = ["mbx"]
run = "cargo clippy --locked --all-targets $QUEST_CARGO_PACKAGES -- -D warnings"

[tests.rust-test]
tier = "gate"
workspace = "cargo"
caches = ["mbx"]
run = "cargo nextest run --locked --no-tests=pass $QUEST_CARGO_PACKAGES"

[tests.rust-lint]
tier = "gate"
paths = ["Cargo.toml", "Cargo.lock", "deny.toml", "**/*.rs"]
run = """
cargo shear --deny-warnings
cargo sort --check --no-format .
cargo deny check bans
"""`);
	}

	if (opts.ts) {
		sections.push(`[tests.ts-biome]
tier = "gate"
paths = ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.json", "**/*.jsonc", "biome.jsonc", ".quest/biome-base.jsonc"]
run = "biome check --error-on-warnings ."

[tests.ts-tsc]
tier = "gate"
paths = ["**/*.ts", "**/*.tsx", "tsconfig.json", ".quest/tsconfig.json", "package.json", "bun.lock"]
run = "tsc --emitDeclarationOnly --outDir .tmp/types"

[tests.ts-test]
tier = "gate"
paths = ["**/*.ts", "**/*.tsx", "package.json", "bun.lock"]
run = "bun test"`);
	}

	if (opts.python) {
		sections.push(`[setup.uv-sync]
inputs = ["pyproject.toml", "uv.lock"]
run = """
py=$(command -v python3)
if ! grep -Fqx "include-system-site-packages = true" .venv/pyvenv.cfg 2>/dev/null || ! grep -Fqx "home = $(dirname "$py")" .venv/pyvenv.cfg 2>/dev/null; then
	uv venv --clear --system-site-packages --python "$py"
fi
uv sync --locked --no-python-downloads
"""

[tests.py-check]
tier = "gate"
paths = ["**/*.py", "pyproject.toml", "uv.lock"]
after = ["uv-sync"]
run = """
ruff check .
uv run --no-sync pyright --pythonpath .venv/bin/python
"""

[tests.py-test]
tier = "gate"
paths = ["**/*.py", "pyproject.toml", "uv.lock"]
after = ["uv-sync"]
run = "uv run --no-sync python -m pytest"`);
	}

	return `${sections.join("\n\n")}\n`;
}

function justfile(): string {
	return `set shell := ["bash", "-euo", "pipefail", "-c"]

# List available recipes.
default:
    @just --list

# Run the merge gate (defaults to --all before origin/main exists).
[positional-arguments]
gate *args:
    #!/usr/bin/env bash
    set -euo pipefail
    if (($# == 0)) && ! git rev-parse --verify origin/main >/dev/null 2>&1; then
        exec quest test --tier gate --all
    fi
    exec quest test --tier gate "$@"

# Alias for the merge gate.
alias ci := gate

# Run formatting, lint, and static checks.
[positional-arguments]
check *args:
    @just gate "$@"

# Run tests.
[positional-arguments]
test *args:
    @just gate "$@"

# Apply formatters.
fix:
    quest fmt
`;
}

function gitignore(opts: { rust: boolean; ts: boolean; python: boolean }): string {
	// `!/.envrc` keeps a global `core.excludesFile` listing `.envrc` from hiding the managed config `quest init` writes.
	const entries = [".direnv/", ".tmp/", ".worktrees/", ".DS_Store", "!/.envrc"];
	if (opts.rust) entries.push("target/");
	if (opts.ts) entries.push("node_modules/", "dist/");
	if (opts.python) entries.push(".venv/", "__pycache__/", "*.pyc");
	return `${entries.join("\n")}\n`;
}

function actionlintYaml(): string {
	return `self-hosted-runner:
  labels:
    - quest-queue
    - public
`;
}

function zizmorYml(): string {
	return `rules:
  # actionlint rejects \`$/\` self-repository references that zizmor suggests.
  self-repository:
    disable: true
`;
}

function dependabotYml(opts: { rust: boolean; ts: boolean; python: boolean }): string {
	const blocks: string[] = [
		`version: 2
updates:
  - package-ecosystem: nix
    directory: /
    schedule:
      interval: weekly
    cooldown:
      default-days: 7
    groups:
      nix:
        patterns: ["*"]
    ignore:
      # Follows quest/nixpkgs so shared build caches stay aligned.
      - dependency-name: nixpkgs

  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
    cooldown:
      default-days: 7
    groups:
      github-actions:
        patterns: ["*"]`,
	];
	if (opts.rust) {
		blocks.push(`  - package-ecosystem: cargo
    directory: /
    schedule:
      interval: weekly
    cooldown:
      default-days: 7`);
	}
	if (opts.ts) {
		blocks.push(`  - package-ecosystem: bun
    directory: /
    schedule:
      interval: weekly
    cooldown:
      default-days: 7
    groups:
      bun:
        patterns: ["*"]`);
	}
	if (opts.python) {
		blocks.push(`  - package-ecosystem: uv
    directory: /
    schedule:
      interval: weekly
    cooldown:
      default-days: 7`);
	}
	return `${blocks.join("\n\n")}\n`;
}

function nixCacheWorkflow(): string {
	return `name: nix-cache

on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: nix-cache-\${{ github.ref }}
  cancel-in-progress: false

permissions:
  contents: read

jobs:
  push:
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 60
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: cachix/install-nix-action@382a9ed9481c7c1f94f68b72ef105b3417c73877 # v32.1.0
        with:
          extra_nix_config: |
            accept-flake-config = true
            max-jobs = auto
      - name: Publish the dev shell
        run: nix develop --command quest cache push
`;
}

function agentsMd(name: string, description: string): string {
	return `# ${name}

${description}

## Development

- Run \`just check\` and \`just test\` (or \`just gate\`) inside the Nix dev shell before pushing.
- \`quest init\` manages shared tool configs (including \`.quest/\` bases); edit shared practices upstream in \`kixel-ai/quest\` rather than locally.
`;
}

function contributingMd(): string {
	return `# Contributing

Use the pinned Nix development shell so local checks match CI:

\`\`\`sh
nix develop
just gate  # Run all affected checks and tests (runs --all before origin/main exists)
just fix   # Apply formatters
\`\`\`

For automatic shell loading, install direnv and run \`direnv allow\`.
Use conventional commit subjects and run \`/quest-review\` before marking a PR ready.
`;
}

function riskMd(name: string): string {
	return `# Risk

\`quest review\` reads this file from the base branch to classify each PR as low, medium, or high risk.

## Tiers

High is any breaking public API or wire change, security boundary change, release/publish workflow edit, or agent-policy edit.

Medium is a backwards-compatible behavior change, bug fix, or additive feature.

Low is tests, docs, benchmarks, or quest plans with no shipped behavior impact.

## High

- \`flake.nix\` - defines the pinned toolchain and dev shell for ${name}
- \`quest.toml\` - defines the merge gate checks
`;
}

function cargoToml(name: string, description: string): string {
	return `[package]
name = ${JSON.stringify(name)}
version = "0.1.0"
edition = "2024"
description = ${JSON.stringify(description)}
license = "MIT OR Apache-2.0"

[lints.clippy]
allow_attributes_without_reason = "warn"

[profile.dev]
debug = "line-tables-only"

[profile.release]
lto = "fat"
codegen-units = 1
strip = "symbols"
`;
}

function cargoLock(name: string): string {
	return `# This file is automatically @generated by Cargo.
# It is not intended for manual editing.
version = 4

[[package]]
name = ${JSON.stringify(name)}
version = "0.1.0"
`;
}

function rustToolchainToml(): string {
	return `[toolchain]
channel = "1.98.1"
components = ["rustfmt", "clippy"]
`;
}

function nextestToml(): string {
	return `[profile.default]
slow-timeout = { period = "30s", terminate-after = 2 }
retries = 0

[profile.ci]
slow-timeout = { period = "60s", terminate-after = 2 }
retries = 0
failure-output = "immediate-final"
`;
}

function denyToml(): string {
	return `[graph]
all-features = true

[advisories]
version = 2
yanked = "deny"

[licenses]
version = 2
confidence-threshold = 0.9
allow = [
    "0BSD",
    "Apache-2.0",
    "Apache-2.0 WITH LLVM-exception",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "BSL-1.0",
    "CC0-1.0",
    "CDLA-Permissive-2.0",
    "ISC",
    "MIT",
    "MPL-2.0",
    "Unicode-3.0",
    "Unlicense",
    "Zlib",
]

[bans]
multiple-versions = "warn"
wildcards = "deny"
allow-wildcard-paths = true

[sources]
unknown-registry = "deny"
unknown-git = "deny"
allow-registry = ["https://github.com/rust-lang/crates.io-index"]
`;
}

function taploToml(): string {
	return `exclude = ["**/target/**", "**/node_modules/**", "**/.direnv/**", "**/.worktrees/**", "**/.tmp/**", "**/.venv/**"]

[formatting]
indent_string = "    "
column_width = 150
align_comments = false
`;
}

function packageJson(name: string, description: string): string {
	return `${JSON.stringify(
		{
			name,
			version: "0.1.0",
			private: true,
			description,
			type: "module",
			scripts: {
				test: "bun test",
			},
		},
		null,
		"\t",
	)}\n`;
}

function biomeJsonc(): string {
	return `{
	"$schema": "./node_modules/@biomejs/biome/configuration_schema.json",
	"extends": ["./.quest/biome-base.jsonc"]
}
`;
}

function tsconfigJson(): string {
	return `{
	"extends": "./.quest/tsconfig.json",
	"compilerOptions": {
		"rootDir": "src"
	},
	"include": ["src"]
}
`;
}

function pyprojectToml(name: string, description: string): string {
	return `[project]
name = ${JSON.stringify(name)}
version = "0.1.0"
description = ${JSON.stringify(description)}
requires-python = ">=3.12"
dependencies = []
# ruff, pyright, and pytest come from quest.lib.mkFlake's Nix dev shell; add project deps with \`uv add\`.

[tool.pytest.ini_options]
asyncio_mode = "auto"
timeout = 120
timeout_method = "signal"
pythonpath = ["src"]

[tool.pyright]
reportUnnecessaryTypeIgnoreComment = "error"
pythonVersion = "3.12"
include = ["src", "tests"]
extraPaths = ["src"]

[tool.ruff]
line-length = 120
target-version = "py312"

[tool.ruff.lint]
select = ["E", "F", "W", "I", "RUF100"]

[tool.ruff.format]
quote-style = "double"
`;
}

function uvLock(name: string): string {
	return `version = 1
revision = 5
requires-python = ">=3.12"

[[package]]
name = ${JSON.stringify(name)}
version = "0.1.0"
source = { virtual = "." }
`;
}

/**
 * Bootstrap a new repository at `directory`, refusing a directory that already holds files (a fresh clone with only `.git` is allowed).
 * A failure removes the files and directories it made, keeping a fresh clone's `.git`.
 * Returns every file path written (relative to `directory`).
 */
export function scaffoldRepo(directory: string, options: ScaffoldOptions = {}): string[] {
	const dir = resolve(directory);
	const name = slugOf(options.name ?? basename(dir));
	const description = options.description?.trim() || `${name} repository`;
	const rust = options.rust === true;
	const ts = options.ts === true;
	const python = options.python === true;
	if (rust && /^[0-9]/.test(name)) {
		throw new Error(`Cargo package names cannot start with a digit: ${name}; pass --name <name>`);
	}
	let hasGitDir = false;
	if (existsSync(dir)) {
		const entries = readdirSync(dir);
		const nonGit = entries.filter((entry) => entry !== ".git");
		if (nonGit.length > 0) {
			throw new Error(`${dir} is not empty; choose an empty or new directory for \`quest new\``);
		}
		hasGitDir = entries.includes(".git");
	}
	// The topmost directory this run creates, or undefined when `dir` already exists. Computed here rather than
	// taken from `mkdirSync`, whose return value Bun prefixes with `\\?\` on Windows.
	let created: string | undefined;
	// Stops at a missing root (such as an absent drive), whose dirname is itself; `mkdirSync` then throws.
	for (let path = dir; !existsSync(path) && path !== created; path = dirname(path)) created = path;
	mkdirSync(dir, { recursive: true });
	try {
		return scaffold(dir, { name, description, rust, ts, python, git: options.git !== false, hasGitDir });
	} catch (error) {
		// Fail whole: drop the tree this run wrote, keeping only a fresh clone's pre-existing `.git`.
		if (created === undefined) {
			for (const entry of readdirSync(dir)) {
				if (!(hasGitDir && entry === ".git")) rmSync(join(dir, entry), { recursive: true, force: true });
			}
		} else {
			rmSync(dir, { recursive: true, force: true });
			// Prune the parents this run created, stopping at one something else has since filled.
			for (let parent = dirname(dir); parent.startsWith(created); parent = dirname(parent)) {
				if (readdirSync(parent).length > 0) break;
				rmdirSync(parent);
			}
		}
		throw error;
	}
}

function scaffold(
	dir: string,
	opts: {
		name: string;
		description: string;
		rust: boolean;
		ts: boolean;
		python: boolean;
		git: boolean;
		hasGitDir: boolean;
	},
): string[] {
	const { name, description, rust, ts, python } = opts;

	const files = new Map<string, string>([
		["flake.nix", flakeNix(description)],
		["quest.toml", questToml({ rust, ts, python })],
		["justfile", justfile()],
		["AGENTS.md", agentsMd(name, description)],
		["CONTRIBUTING.md", contributingMd()],
		["RISK.md", riskMd(name)],
		[".gitignore", gitignore({ rust, ts, python })],
		[".github/actionlint.yaml", actionlintYaml()],
		[".github/zizmor.yml", zizmorYml()],
		[".github/dependabot.yml", dependabotYml({ rust, ts, python })],
		[".github/workflows/nix-cache.yml", nixCacheWorkflow()],
		// Every starter's format gate runs `taplo fmt --check`, whose 80-column default would reflow quest.toml.
		[".taplo.toml", taploToml()],
	]);

	if (rust) {
		files.set("Cargo.toml", cargoToml(name, description));
		files.set("Cargo.lock", cargoLock(name));
		files.set("rust-toolchain.toml", rustToolchainToml());
		files.set(".config/nextest.toml", nextestToml());
		files.set("deny.toml", denyToml());
		files.set(
			"src/lib.rs",
			`//! ${description}\n\n/// Package name.\npub const NAME: &str = ${JSON.stringify(name)};\n\n#[cfg(test)]\nmod test;\n`,
		);
		files.set(
			"src/test.rs",
			"use super::NAME;\n\n#[test]\nfn package_name_is_non_empty() {\n\tassert!(!NAME.is_empty());\n}\n",
		);
	}

	if (ts) {
		files.set("package.json", packageJson(name, description));
		files.set("biome.jsonc", biomeJsonc());
		files.set("tsconfig.json", tsconfigJson());
		files.set("src/index.ts", `/** Entrypoint for ${name}. */\nexport const NAME = ${JSON.stringify(name)};\n`);
		files.set(
			"test/index.test.ts",
			'import { expect, test } from "bun:test";\nimport { NAME } from "../src/index.ts";\n\ntest("exports package name", () => {\n\texpect(NAME.length).toBeGreaterThan(0);\n});\n',
		);
	}

	if (python) {
		const pkg = identOf(name);
		files.set("pyproject.toml", pyprojectToml(name, description));
		files.set("uv.lock", uvLock(name));
		files.set(`src/${pkg}/__init__.py`, `"""${description}"""\n\nNAME = ${JSON.stringify(name)}\n`);
		files.set(`src/${pkg}/py.typed`, "");
		files.set("tests/test_smoke.py", `from ${pkg} import NAME\n\n\ndef test_name() -> None:\n    assert NAME\n`);
	}

	const written = writeFiles(dir, files);
	if (opts.git && !opts.hasGitDir) {
		git(dir, ["init", "-q", "-b", "main"]);
	}
	const installed = init(dir, { configs: true });
	if (opts.git) {
		// Stage generated files so `nix develop` immediately sees `flake.nix` in the Git flake tree.
		git(dir, ["add", "-A"]);
	}
	return [...new Set([...written, ...installed])].sort();
}
