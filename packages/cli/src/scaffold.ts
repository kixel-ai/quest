// `quest new <dir>`: bootstrap a drift-free repository wired directly into
// `quest.lib.mkFlake`, `quest.toml`, `quest init --configs`, `quest check`, and `quest lint`.

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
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

/** Validate a repository / package name (lowercase ASCII slug). */
function slugOf(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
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

function questToml(opts: { rust: boolean; ts: boolean; python: boolean }): string {
	const sections: string[] = [
		`[repo]
cache = ["devShells.default"]

[tests.format]
tier = "gate"
run = "quest fmt --fail-on-change"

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
paths = ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.json", "**/*.jsonc", "biome.jsonc", ".quest/biome.jsonc"]
run = "biome check --error-on-warnings ."

[tests.ts-tsc]
tier = "gate"
paths = ["**/*.ts", "**/*.tsx", "tsconfig.json", ".quest/tsconfig.json", "package.json", "bun.lock"]
run = "bun run tsc --noEmit"

[tests.ts-test]
tier = "gate"
paths = ["**/*.ts", "**/*.tsx", "package.json", "bun.lock"]
run = "bun test"`);
	}

	if (opts.python) {
		sections.push(`[tests.py-check]
tier = "gate"
paths = ["**/*.py", "pyproject.toml", "uv.lock"]
run = """
uv run --no-sync ruff check .
uv run --no-sync pyright
"""

[tests.py-test]
tier = "gate"
paths = ["**/*.py", "pyproject.toml", "uv.lock"]
run = "uv run --no-sync pytest"`);
	}

	return `${sections.join("\n\n")}\n`;
}

function justfile(): string {
	return `set shell := ["bash", "-euo", "pipefail", "-c"]

# List available recipes.
default:
    @just --list

# Run the merge gate (all affected checks and tests).
[positional-arguments]
gate *args:
    quest test --tier gate "$@"

# Alias for the merge gate.
alias ci := gate

# Run formatting, lint, and static checks.
[positional-arguments]
check *args:
    quest test --tier gate "$@"

# Run tests.
[positional-arguments]
test *args:
    quest test --tier gate "$@"

# Apply formatters.
fix:
    quest fmt
`;
}

function gitignore(opts: { rust: boolean; ts: boolean; python: boolean }): string {
	const entries = [".direnv/", ".tmp/", ".worktrees/", ".DS_Store"];
	if (opts.rust) entries.push("target/");
	if (opts.ts) entries.push("node_modules/", "dist/");
	if (opts.python) entries.push(".venv/", "__pycache__/", "*.pyc");
	return `${entries.join("\n")}\n`;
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
      - uses: cachix/install-nix-action@02a151beb49994be789477c644be3c0c98055e14 # v31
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
just gate  # Run all affected checks and tests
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
	"extends": ["./.quest/biome.jsonc"]
}
`;
}

function tsconfigJson(): string {
	return `{
	"extends": "./.quest/tsconfig.json",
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

[dependency-groups]
dev = ["ruff", "pyright", "pytest", "pytest-asyncio", "pytest-timeout"]

[tool.pytest.ini_options]
asyncio_mode = "auto"
timeout = 120
timeout_method = "signal"

[tool.pyright]
reportUnnecessaryTypeIgnoreComment = "error"
pythonVersion = "3.12"
include = ["src"]

[tool.ruff]
line-length = 120
target-version = "py312"

[tool.ruff.lint]
select = ["E", "F", "W", "I", "RUF100"]

[tool.ruff.format]
quote-style = "double"
`;
}

/**
 * Bootstrap a new repository at `directory`, refusing a non-empty directory.
 * Returns every file path written (relative to `directory`).
 */
export function scaffoldRepo(directory: string, options: ScaffoldOptions = {}): string[] {
	const dir = resolve(directory);
	if (existsSync(dir)) {
		if (readdirSync(dir).length > 0) {
			throw new Error(`${dir} is not empty; choose an empty or new directory for \`quest new\``);
		}
	} else {
		mkdirSync(dir, { recursive: true });
	}

	const name = slugOf(options.name ?? basename(dir));
	const description = options.description?.trim() || `${name} repository`;
	const rust = options.rust === true;
	const ts = options.ts === true;
	const python = options.python === true;

	const files = new Map<string, string>([
		["flake.nix", flakeNix(description)],
		["quest.toml", questToml({ rust, ts, python })],
		["justfile", justfile()],
		["AGENTS.md", agentsMd(name, description)],
		["CONTRIBUTING.md", contributingMd()],
		["RISK.md", riskMd(name)],
		[".gitignore", gitignore({ rust, ts, python })],
		[".github/dependabot.yml", dependabotYml({ rust, ts, python })],
		[".github/workflows/nix-cache.yml", nixCacheWorkflow()],
	]);

	if (rust) {
		files.set("Cargo.toml", cargoToml(name, description));
		files.set("rust-toolchain.toml", rustToolchainToml());
		files.set(".config/nextest.toml", nextestToml());
		files.set("deny.toml", denyToml());
		files.set(".taplo.toml", taploToml());
		files.set("src/lib.rs", `//! ${description}\n`);
	}

	if (ts) {
		files.set("package.json", packageJson(name, description));
		files.set("biome.jsonc", biomeJsonc());
		files.set("tsconfig.json", tsconfigJson());
		files.set("src/index.ts", `/** Entrypoint for ${name}. */\nexport const NAME = ${JSON.stringify(name)};\n`);
	}

	if (python) {
		const pkg = identOf(name);
		files.set("pyproject.toml", pyprojectToml(name, description));
		files.set(`src/${pkg}/__init__.py`, `"""${description}"""\n`);
		files.set(`src/${pkg}/py.typed`, "");
	}

	const written = writeFiles(dir, files);
	if (options.git !== false) {
		git(dir, ["init", "-q", "-b", "main"]);
	}
	const installed = init(dir, { configs: true });
	return [...new Set([...written, ...installed])].sort();
}
