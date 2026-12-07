// Auto-detected managed repository configs and repo-owned config invariant checks.
// Pure like the rest of core: reads everything through `Checkout` with no Node APIs.

import { parse as parseToml } from "smol-toml";
import { type Checkout, type InitChange, InitRefused, lines, newline } from "./init";

/** First-line marker identifying files owned by `quest init`, so drift checks and upgrades know they are managed. */
export const MANAGED_MARKER = "Managed by quest init";

/** Normalized LF attribute line managed alongside `quest/** merge=quest`. */
export const LF_ATTRIBUTES_LINE = "* text=auto eol=lf";

/** Capabilities auto-detected from a repository's root manifests. */
export interface DetectedRepo {
	readonly rust: boolean;
	readonly ts: boolean;
	readonly biome: boolean;
	readonly python: boolean;
	readonly nix: boolean;
	readonly github: boolean;
}

/** Detect languages and infrastructure from root manifests alone, matching `quest.lib.mkFlake`. */
export function detectRepo(repo: Checkout): DetectedRepo {
	return {
		rust: repo.stat("Cargo.toml") === "file",
		ts: repo.stat("package.json") === "file" || repo.stat("tsconfig.json") === "file",
		biome: repo.stat("biome.jsonc") === "file" || repo.stat("biome.json") === "file",
		python: repo.stat("pyproject.toml") === "file",
		nix: repo.stat("flake.nix") === "file",
		github: repo.stat(".github/workflows") === "dir" || repo.stat(".github") === "dir",
	};
}

const HASH_HEADER = `# ${MANAGED_MARKER}; edit upstream in kixel-ai/quest.\n`;
const JSONC_HEADER = `// ${MANAGED_MARKER}; edit upstream in kixel-ai/quest.\n`;

/** Canonical `.editorconfig` shared across repositories. */
export const EDITORCONFIG = `${HASH_HEADER}root = true

[*]
charset = utf-8
end_of_line = lf
trim_trailing_whitespace = true
insert_final_newline = true
indent_style = tab
indent_size = 4
max_line_length = 120

[*.{yml,yaml,md,nix}]
indent_style = space
indent_size = 2

[*.{py,toml}]
indent_style = space
indent_size = 4

[{*.sh,.envrc}]
indent_style = space
indent_size = 4
switch_case_indent = true

[{node_modules,target,dist,.venv,.direnv,.worktrees,.tmp}/**]
ignore = true
`;

/** Canonical `.envrc` loading the Nix flake via pinned nix-direnv. */
export const ENVRC = `${HASH_HEADER}# Opt in with \`direnv allow\`, or use \`nix develop\` directly.
if ! has nix_direnv_version || ! nix_direnv_version 3.1.0; then
    source_url "https://raw.githubusercontent.com/nix-community/nix-direnv/3.1.0/direnvrc" "sha256-yMJ2OVMzrFaDPn7q8nCBZFRYpL/f0RcHzhmw/i6btJM="
fi
use flake
`;

/** Canonical `.rustfmt.toml` shared across Rust repositories. */
export const RUSTFMT = `${HASH_HEADER}hard_tabs = true
max_width = 120
`;

/**
 * Canonical `.quest/biome-base.jsonc` base extended by root `biome.jsonc`.
 * Named `biome-base.jsonc` (never `biome.jsonc`) so Biome 2 does not discover it as a nested root config.
 */
export const BIOME_BASE = `${JSONC_HEADER}{
	"vcs": {
		"enabled": true,
		"clientKind": "git",
		"useIgnoreFile": true
	},
	"formatter": {
		"lineWidth": 120,
		"indentStyle": "tab",
		"indentWidth": 4,
		"lineEnding": "lf"
	},
	"files": {
		"includes": ["**", "!!**/target", "!!**/.worktrees", "!!**/.claude/worktrees", "!!**/.direnv"]
	},
	"linter": {
		"rules": {
			"suspicious": {
				"noImportCycles": {
					"level": "error",
					"options": {
						"ignoreTypes": true
					}
				}
			},
			"nursery": {
				"noFloatingPromises": "error",
				"noMisusedPromises": "error",
				"useExhaustiveSwitchCases": "error"
			}
		}
	},
	"css": {
		"parser": {
			"tailwindDirectives": true
		}
	},
	"markdown": {
		"formatter": {
			"enabled": false
		}
	},
	"yaml": {
		"formatter": {
			"enabled": false
		}
	}
}
`;

/** Canonical `.quest/tsconfig.json` base extended by root `tsconfig.json`. */
export const TSCONFIG_BASE = `${JSONC_HEADER}{
	"compilerOptions": {
		"target": "esnext",
		"module": "esnext",
		"moduleResolution": "bundler",
		"rewriteRelativeImportExtensions": true,
		"declaration": true,
		"declarationMap": true,
		"stripInternal": true,
		"isolatedModules": true,
		"sourceMap": true,
		"inlineSources": true,
		"allowUnreachableCode": false,
		"allowUnusedLabels": false,
		"alwaysStrict": true,
		"noFallthroughCasesInSwitch": true,
		"noImplicitAny": true,
		"noImplicitOverride": true,
		"noImplicitReturns": true,
		"noImplicitThis": true,
		"noUnusedLocals": true,
		"noUnusedParameters": true,
		"strict": true,
		"strictBindCallApply": true,
		"strictBuiltinIteratorReturn": true,
		"strictFunctionTypes": true,
		"strictNullChecks": true,
		"strictPropertyInitialization": true,
		"useUnknownInCatchVariables": true,
		"erasableSyntaxOnly": true,
		"skipLibCheck": true
	}
}
`;

/** Every managed config path Quest owns. */
const ALL_MANAGED_PATHS = [
	".editorconfig",
	".envrc",
	".rustfmt.toml",
	".quest/biome-base.jsonc",
	".quest/tsconfig.json",
] as const;

/** The managed config files applicable to `detected`. */
export function managedConfigFiles(detected: DetectedRepo): { path: string; content: string }[] {
	const files: { path: string; content: string }[] = [{ path: ".editorconfig", content: EDITORCONFIG }];
	if (detected.nix) files.push({ path: ".envrc", content: ENVRC });
	if (detected.rust) files.push({ path: ".rustfmt.toml", content: RUSTFMT });
	if (detected.biome) files.push({ path: ".quest/biome-base.jsonc", content: BIOME_BASE });
	if (detected.ts) files.push({ path: ".quest/tsconfig.json", content: TSCONFIG_BASE });
	return files;
}

/** Whether `content` carries Quest's managed-file marker on its first line. */
export function isManagedContent(content: string): boolean {
	const first = lines(content)[0] ?? "";
	return first.includes(MANAGED_MARKER);
}

/** Ensure every parent directory of `path` is either missing or a real directory (never a symlink). */
function checkParents(repo: Checkout, path: string): void {
	const parts = path.split("/");
	for (let i = 1; i < parts.length; i++) {
		const parent = parts.slice(0, i).join("/");
		const kind = repo.lstat(parent);
		if (kind !== null && kind !== "dir") {
			throw new InitRefused(
				parent,
				`${parent} is not a real directory; remove or rename it before running \`quest init\``,
			);
		}
	}
}

/** Whether every parent directory of `path` is a real directory and `path` itself is a regular file (no symlinks). */
function isSafeLocalFile(repo: Checkout, path: string): boolean {
	const parts = path.split("/");
	for (let i = 1; i < parts.length; i++) {
		if (repo.lstat(parts.slice(0, i).join("/")) !== "dir") return false;
	}
	return repo.lstat(path) === "file";
}

/** Whether `repo` has opted into Quest-managed configs via a managed header on at least one managed path. */
export function hasManagedConfigs(repo: Checkout): boolean {
	return ALL_MANAGED_PATHS.some((path) => isSafeLocalFile(repo, path) && isManagedContent(repo.read(path)));
}

/**
 * Compute managed config writes/removals for `repo`, auto-detecting languages from root manifests.
 * Returns `[]` unless `options.enable` is set or the repository already uses managed configs.
 * Refuses to write/remove through any symlinked parent or overwrite an unmanaged file unless `options.force` is set.
 */
export function planManagedConfigs(repo: Checkout, options: { enable?: boolean; force?: boolean } = {}): InitChange[] {
	if (!options.enable && !hasManagedConfigs(repo)) return [];
	const detected = detectRepo(repo);
	const desired = managedConfigFiles(detected);
	const desiredPaths = new Set(desired.map((file) => file.path));
	const changes: InitChange[] = [];
	const unmanaged: string[] = [];

	for (const { path, content } of desired) {
		checkParents(repo, path);
		const kind = repo.lstat(path);
		if (kind !== null && kind !== "file") {
			throw new InitRefused(path, `${path} is not a file; remove or rename it before running \`quest init\``);
		}
		if (kind === "file") {
			const existing = repo.read(path);
			if (existing.replaceAll("\r\n", "\n") === content) continue;
			if (!isManagedContent(existing) && !options.force) {
				unmanaged.push(path);
				continue;
			}
			changes.push({ path, content: content.replaceAll("\n", newline(existing)) });
		} else {
			changes.push({ path, content });
		}
	}

	// Name every file `--force` would replace, so adopting them is one informed choice.
	if (unmanaged.length > 0) {
		throw new InitRefused(
			unmanaged[0]!,
			`${unmanaged.join(", ")} ${unmanaged.length === 1 ? "exists and is" : "exist and are"} not managed by quest; run \`quest init --configs --force\` to replace ${unmanaged.length === 1 ? "it" : "them"}`,
		);
	}

	// Retire any formerly managed file whose preset no longer applies, validating parent directories first.
	for (const path of ALL_MANAGED_PATHS) {
		if (desiredPaths.has(path)) continue;
		if (!isSafeLocalFile(repo, path)) continue;
		if (isManagedContent(repo.read(path))) {
			checkParents(repo, path);
			changes.push({ path, content: null });
		}
	}

	// Prepend `* text=auto eol=lf` before any repository-specific exceptions unless an explicit `* ... eol=` default already exists.
	const attrKind = repo.lstat(".gitattributes");
	if (attrKind === null || attrKind === "file") {
		const existing = attrKind === "file" ? repo.read(".gitattributes") : "";
		const hasStarEol = lines(existing).some((line) => /^\*\s+(?:.*\s)?eol=/.test(line.trim()));
		if (!hasStarEol) {
			const eol = newline(existing);
			const next = existing === "" ? `${LF_ATTRIBUTES_LINE}${eol}` : `${LF_ATTRIBUTES_LINE}${eol}${existing}`;
			changes.push({ path: ".gitattributes", content: next });
		}
	}

	return changes;
}

const FIX_CONFIGS = "run `quest init` and commit the result";

/** Managed config drift findings for `repo` (empty when the repository has not opted into managed configs). */
export function configDriftFindings(repo: Checkout): string[] {
	if (!hasManagedConfigs(repo)) return [];
	let changes: InitChange[];
	try {
		changes = planManagedConfigs(repo);
	} catch (error) {
		if (error instanceof InitRefused) return [error.message];
		throw error;
	}
	return changes.map(({ path, content }) => {
		const why =
			content === null
				? "is a stale managed config"
				: repo.stat(path) !== null
					? "has drifted from quest's managed config"
					: "is missing";
		return `${path}: ${why}; ${FIX_CONFIGS}`;
	});
}

type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Strip line and block comments from JSONC so we can inspect `extends` without a full JSONC parser. */
function stripJsoncComments(text: string): string {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		const next = text[i + 1];
		if (inString) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
		} else if (ch === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			if (i < text.length) out += "\n";
		} else if (ch === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i++;
		} else {
			out += ch;
		}
	}
	return out.replace(/,(\s*[}\]])/g, "$1");
}

function parseJsonc(text: string): unknown {
	return JSON.parse(stripJsoncComments(text));
}

function extendsIncludes(parsed: unknown, target: string): boolean {
	if (!isTable(parsed)) return false;
	const ext = parsed.extends;
	if (typeof ext === "string") return ext === target || ext === target.replace(/^\.\//, "");
	if (Array.isArray(ext))
		return ext.some(
			(item) => typeof item === "string" && (item === target || item === target.replace(/^\.\//, "")),
		);
	return false;
}

/** Parse Dependabot's `updates:` list structurally (by indentation) to check per-update cooldown and nix ignore. */
function checkDependabot(text: string, followsQuestNixpkgs: boolean): string[] {
	const problems: string[] = [];
	const rawLines = text.split(/\r?\n/);
	const updatesIdx = rawLines.findIndex((line) => /^updates\s*:/.test(line));
	if (updatesIdx < 0) return problems;

	interface UpdateBlock {
		ecosystem: string;
		lines: string[];
	}
	const blocks: UpdateBlock[] = [];
	let itemIndent: number | null = null;
	for (let i = updatesIdx + 1; i < rawLines.length; i++) {
		const line = rawLines[i]!;
		const stripped = line.replace(/#.*$/, "");
		if (stripped.trim() === "") continue;
		const indent = stripped.length - stripped.trimStart().length;
		if (indent === 0) break;
		const itemMatch = /^(\s*)-\s+(.*)$/.exec(stripped);
		if (itemMatch && (itemIndent === null || indent === itemIndent)) {
			itemIndent = indent;
			blocks.push({ ecosystem: "", lines: [`${" ".repeat(indent + 2)}${itemMatch[2]}`] });
		} else if (blocks.length > 0) {
			blocks[blocks.length - 1]!.lines.push(stripped);
		}
	}

	const keyIndentOf = (blockLines: string[]) =>
		blockLines.reduce((min, l) => {
			const trimmed = l.trimStart();
			return trimmed === "" ? min : Math.min(min, l.length - trimmed.length);
		}, Infinity);

	for (const block of blocks) {
		const baseIndent = keyIndentOf(block.lines);
		let section: string | null = null;
		let cooldownDays: number | null = null;
		let ignoresNixpkgs = false;
		for (const line of block.lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const indent = line.length - line.trimStart().length;
			if (indent === baseIndent) {
				const field = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
				if (field) {
					const [, key, value] = field;
					section = key!;
					if (key === "package-ecosystem") block.ecosystem = value!.trim().replace(/^["']|["']$/g, "");
				}
				continue;
			}
			if (section === "cooldown") {
				const days = /^default-days\s*:\s*(\d+)/.exec(trimmed);
				if (days) cooldownDays = Number(days[1]);
			} else if (section === "ignore") {
				if (/^(?:-\s+)?dependency-name\s*:\s*["']?nixpkgs["']?$/.test(trimmed)) ignoresNixpkgs = true;
			}
		}
		const label = block.ecosystem || "unknown";
		if (cooldownDays === null || cooldownDays < 1) {
			problems.push(
				`.github/dependabot.yml: update \`${label}\` must configure a positive \`cooldown.default-days\` (for example 7)`,
			);
		}
		if (followsQuestNixpkgs && block.ecosystem === "nix" && !ignoresNixpkgs) {
			problems.push(
				".github/dependabot.yml: ignore `nixpkgs` under the `nix` update because flake.nix follows `quest/nixpkgs`",
			);
		}
	}

	return problems;
}

/**
 * Check invariants on repo-owned configs (files that cannot be purely overwritten because repos customize them).
 * Auto-detects applicable checks from root manifests.
 */
export function configInvariantFindings(repo: Checkout): string[] {
	const detected = detectRepo(repo);
	const problems: string[] = [];

	if (detected.rust) {
		if (repo.stat("rustfmt.toml") === "file") {
			problems.push(
				repo.stat(".rustfmt.toml") === "file"
					? "rustfmt.toml: duplicates .rustfmt.toml; remove rustfmt.toml"
					: "rustfmt.toml: rename to .rustfmt.toml so Rust formatting config is consistent across repositories",
			);
		}
		try {
			const cargo = parseToml(repo.read("Cargo.toml")) as Table;
			const isWorkspace = isTable(cargo.workspace);
			const lints = isWorkspace ? (cargo.workspace as Table).lints : cargo.lints;
			const clippy = isTable(lints) ? lints.clippy : undefined;
			if (!isTable(clippy) || !("allow_attributes_without_reason" in clippy)) {
				const table = isWorkspace ? "[workspace.lints.clippy]" : "[lints.clippy]";
				problems.push(`Cargo.toml: set \`allow_attributes_without_reason = "warn"\` under ${table}`);
			}
			const profile = isTable(cargo.profile) ? cargo.profile : undefined;
			const dev = isTable(profile?.dev) ? (profile.dev as Table) : undefined;
			if (dev?.debug !== "line-tables-only") {
				problems.push(
					'Cargo.toml: set `debug = "line-tables-only"` under [profile.dev] to keep debug builds compact',
				);
			}
		} catch (error) {
			problems.push(`Cargo.toml: cannot parse TOML: ${error instanceof Error ? error.message : String(error)}`);
		}

		if (repo.stat(".config/nextest.toml") === "file") {
			try {
				const nextest = parseToml(repo.read(".config/nextest.toml")) as Table;
				const def =
					isTable(nextest.profile) && isTable((nextest.profile as Table).default)
						? ((nextest.profile as Table).default as Table)
						: undefined;
				if (!def || def.retries !== 0) {
					problems.push(
						".config/nextest.toml: set `retries = 0` under [profile.default] so flaky tests fail loudly",
					);
				}
				const slow = def?.["slow-timeout"];
				if (!isTable(slow) || typeof slow["terminate-after"] !== "number") {
					problems.push(
						'.config/nextest.toml: set `slow-timeout = { period = "30s", terminate-after = 2 }` under [profile.default] so hung tests terminate',
					);
				}
			} catch (error) {
				problems.push(
					`.config/nextest.toml: cannot parse TOML: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		} else if (hasManagedConfigs(repo)) {
			problems.push(
				".config/nextest.toml: missing nextest configuration (set retries = 0 and slow-timeout with terminate-after)",
			);
		}

		if (repo.stat("deny.toml") === "file") {
			try {
				const deny = parseToml(repo.read("deny.toml")) as Table;
				const advisories = isTable(deny.advisories) ? deny.advisories : undefined;
				const bans = isTable(deny.bans) ? deny.bans : undefined;
				const sources = isTable(deny.sources) ? deny.sources : undefined;
				if (advisories?.yanked !== "deny") problems.push('deny.toml: set `yanked = "deny"` under [advisories]');
				if (bans?.wildcards !== "deny") problems.push('deny.toml: set `wildcards = "deny"` under [bans]');
				if (sources?.["unknown-registry"] !== "deny")
					problems.push('deny.toml: set `unknown-registry = "deny"` under [sources]');
				if (sources?.["unknown-git"] !== "deny")
					problems.push('deny.toml: set `unknown-git = "deny"` under [sources]');
			} catch (error) {
				problems.push(
					`deny.toml: cannot parse TOML: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}

	if (detected.biome && repo.stat(".quest/biome-base.jsonc") === "file") {
		const path = repo.stat("biome.jsonc") === "file" ? "biome.jsonc" : "biome.json";
		try {
			if (!extendsIncludes(parseJsonc(repo.read(path)), "./.quest/biome-base.jsonc")) {
				problems.push(`${path}: extend \`./.quest/biome-base.jsonc\` so Biome rules stay in sync with quest`);
			}
		} catch (error) {
			problems.push(`${path}: cannot parse JSONC: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	if (detected.ts && repo.stat("tsconfig.json") === "file" && repo.stat(".quest/tsconfig.json") === "file") {
		try {
			if (!extendsIncludes(parseJsonc(repo.read("tsconfig.json")), "./.quest/tsconfig.json")) {
				problems.push(
					"tsconfig.json: extend `./.quest/tsconfig.json` so TypeScript compiler flags stay in sync with quest",
				);
			}
		} catch (error) {
			problems.push(
				`tsconfig.json: cannot parse JSONC: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	if (detected.github && repo.stat(".github/dependabot.yml") === "file") {
		const followsQuestNixpkgs =
			detected.nix && /nixpkgs\.follows\s*=\s*"quest\/nixpkgs"/.test(repo.read("flake.nix"));
		problems.push(...checkDependabot(repo.read(".github/dependabot.yml"), followsQuestNixpkgs));
	}

	return problems;
}
